import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { Firestore } from '@google-cloud/firestore';
import { decryptDeep, encryptArgs } from '../../common/crypto/field-crypto';
import { ReadCache } from './cache';
import { FirestoreValidationError, nextSeq, normalize, Row, truncDay } from './codec';
import { compoundDocId, docIdOf, FieldInfo, modelInfo, ModelInfo, MODELS, SEQ_KEY } from './schema';
import { clone, dbError, Session } from './session';

/** Prisma'dagi kabi "dangasa" amal: await qilinganda yoki $transaction ichida bir marta bajariladi */
class Operation<T> implements PromiseLike<T> {
  private promise?: Promise<T>;
  constructor(
    private readonly standalone: (work: (s: Session) => Promise<T>) => Promise<T>,
    readonly work: (s: Session) => Promise<T>,
  ) {}
  private start() {
    return (this.promise ??= this.standalone(this.work));
  }
  then<A = T, B = never>(ok?: ((v: T) => A | PromiseLike<A>) | null, fail?: ((e: any) => B | PromiseLike<B>) | null) {
    return this.start().then(ok, fail);
  }
  catch<B = never>(fail?: ((e: any) => B | PromiseLike<B>) | null) {
    return this.start().catch(fail);
  }
  finally(fn?: (() => void) | null) {
    return this.start().finally(fn);
  }
}

const notFound = (m: ModelInfo) => dbError('P2025', `${m.name}: yozuv topilmadi`);

// ---------- Ma'lumotni tayyorlash ----------

function defaultFor(m: ModelInfo, f: FieldInfo): any {
  const d: any = f.default;
  if (f.isUpdatedAt) return new Date();
  if (d === undefined) return null;
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    if (String(d.name).startsWith('uuid')) return randomUUID();
    if (d.name === 'now') return f.dateOnly ? truncDay(new Date()) : new Date();
    throw new Error(`Firestore: ${m.name}.${f.name} uchun "${d.name}()" qo'llab-quvvatlanmaydi`);
  }
  return normalize(m, f, d);
}

function newRow(m: ModelInfo, data: any): { row: Row; nested: { model: ModelInfo; fk: string; rows: any[] }[] } {
  const row: Row = {};
  const nested: { model: ModelInfo; fk: string; rows: any[] }[] = [];
  for (const f of m.fields.values()) {
    const v = data[f.name];
    row[f.name] = v === undefined ? defaultFor(m, f) : normalize(m, f, v);
    // Tarkibiy kalitli modellarda id kalitdan hosil qilinadi (Session.insert)
    if (f.required && row[f.name] === null) throw new FirestoreValidationError(`${m.name}.${f.name} majburiy`);
  }
  for (const [key, v] of Object.entries<any>(data)) {
    if (v === undefined || m.fields.has(key)) continue;
    const r = m.relations.get(key);
    if (!r || r.owning || !v?.create || Object.keys(v).length !== 1) {
      throw new FirestoreValidationError(`Firestore: ${m.name}.create da "${key}" qo'llab-quvvatlanmaydi`);
    }
    nested.push({ model: modelInfo(r.model), fk: r.fk, rows: Array.isArray(v.create) ? v.create : [v.create] });
  }
  Object.defineProperty(row, SEQ_KEY, { value: nextSeq(), enumerable: false, configurable: true });
  return { row, nested };
}

async function insert(s: Session, m: ModelInfo, data: any): Promise<Row> {
  const { row, nested } = newRow(m, data);
  await s.insert(m, row);
  for (const n of nested) for (const r of n.rows) await insert(s, n.model, { ...r, [n.fk]: row.id });
  return row;
}

function applyUpdate(m: ModelInfo, before: Row, data: any): Row {
  const after = clone(before);
  for (const [key, v] of Object.entries<any>(data || {})) {
    if (v === undefined) continue;
    const f = m.fields.get(key);
    if (!f) throw new FirestoreValidationError(`Firestore: ${m.name}.update da "${key}" qo'llab-quvvatlanmaydi`);
    const numeric = f.type === 'Int' || f.type === 'Decimal';
    if (numeric && v !== null && typeof v === 'object' && ('increment' in v || 'decrement' in v)) {
      // SQL kabi: NULL + n = NULL
      if (before[key] === null) continue;
      const delta = new Prisma.Decimal(v.increment ?? 0).minus(v.decrement ?? 0);
      const sum = new Prisma.Decimal(before[key]).plus(delta);
      after[key] = normalize(m, f, f.type === 'Int' ? sum.toNumber() : sum);
    } else {
      const value = f.type !== 'Json' && v !== null && typeof v === 'object' && 'set' in v ? v.set : v;
      after[key] = normalize(m, f, value);
    }
    if (f.required && after[key] === null) throw new FirestoreValidationError(`${m.name}.${key} majburiy`);
  }
  for (const f of m.fields.values()) if (f.isUpdatedAt && data?.[f.name] === undefined) after[f.name] = new Date();
  return after;
}

async function findByUnique(s: Session, m: ModelInfo, where: any): Promise<Row | null> {
  const compoundKey = m.compound?.join('_');
  const { [compoundKey ?? '']: part, ...flat } = where || {};
  const keys = Object.keys(flat).filter((k) => flat[k] !== undefined && flat[k] !== null);
  let used: string | undefined;
  let row: Row | undefined;
  if (part) {
    const values: Row = {};
    for (const f of m.compound) {
      values[f] = normalize(m, m.fields.get(f), part[f]);
      if (values[f] === null) throw new FirestoreValidationError(`${m.name}.${compoundKey}: ${f} berilmagan`);
    }
    const id = compoundDocId(m, values);
    row = (await s.getMany(m, [id])).get(id);
  } else {
    used = keys.find((k) => m.fields.get(k)?.isId) || keys.find((k) => m.fields.get(k)?.isUnique);
    if (!used) throw new FirestoreValidationError(`${m.name}: yagona kalit berilmagan`);
    const f = m.fields.get(used);
    const v = normalize(m, f, flat[used]);
    // Hujjat ID sida "/" bo'lmaydi: noto'g'ri manzildan kelgan qiymat shunchaki "topilmadi"
    if (f.isId) row = v === '' || v.includes('/') ? undefined : (await s.getMany(m, [v])).get(v);
    else [row] = await s.find(m, { [used]: v });
  }
  if (!row || keys.every((k) => k === used)) return row || null;
  // Kalitdan tashqari qo'shimcha shartlar ham bajarilishi kerak
  return (await s.accepts(m, row, flat)) ? row : null;
}

// ---------- select / include ----------

async function shape(s: Session, m: ModelInfo, rows: Row[], args: any): Promise<any[]> {
  const spec = args?.select || args?.include || {};
  const out = rows.map((row) => {
    const o: Row = {};
    for (const f of m.fields.values()) {
      if (args?.select && !args.select[f.name]) continue;
      // JSON nusxalanadi: natija keyin joyida deshifrlanadi, bazaga ketayotgan qator esa shifrlangan qolishi kerak
      o[f.name] = f.type === 'Json' ? structuredClone(row[f.name]) : row[f.name];
    }
    return o;
  });
  if (!rows.length) return out;
  // Bog'lanishlar parallel yuklanadi, lekin natijadagi maydonlar tartibi so'rovdagidek qoladi
  for (const [key, sub] of Object.entries(spec)) if (sub && !m.fields.has(key)) out.forEach((o) => (o[key] = undefined));
  await Promise.all(
    Object.entries<any>(spec).map(async ([key, sub]) => {
      if (!sub || m.fields.has(key)) return;
      if (key === '_count') {
        await Promise.all(
          Object.entries<any>(sub.select || {}).map(async ([name, c]) => {
            if (!c) return;
            const r = m.relations.get(name);
            out.forEach((o) => (o._count = { ...(o._count || {}), [name]: 0 }));
            const counts = await Promise.all(
              rows.map((row) => s.count(modelInfo(r.model), { ...(c.where || {}), [r.fk]: docIdOf(m, row) })),
            );
            out.forEach((o, i) => (o._count = { ...(o._count || {}), [name]: counts[i] }));
          }),
        );
        return;
      }
      const r = m.relations.get(key);
      if (!r) throw new FirestoreValidationError(`Firestore: ${m.name} da "${key}" yo'q`);
      const target = modelInfo(r.model);
      const opts = sub === true ? {} : sub;
      if (r.owning) {
        const parents = await s.getMany(target, rows.map((x) => x[r.fk]));
        const ids = [...parents.keys()];
        const shaped = await shape(s, target, [...parents.values()], opts);
        const byId = new Map(ids.map((id, i) => [id, shaped[i]]));
        rows.forEach((row, i) => {
          const p = byId.get(row[r.fk]);
          out[i][key] = p ? { ...p } : null;
        });
        return;
      }
      const ids = rows.map((x) => docIdOf(m, x));
      const all = await s.find(target, { AND: [{ [r.fk]: { in: ids } }, opts.where || {}] }, { orderBy: opts.orderBy });
      const groups = new Map<string, Row[]>(ids.map((id) => [id, []]));
      for (const c of all) groups.get(c[r.fk])?.push(c);
      const from = opts.skip || 0;
      const kept = ids.map((id) => groups.get(id).slice(from, opts.take === undefined ? undefined : from + opts.take));
      const shaped = await shape(s, target, kept.flat(), opts);
      let at = 0;
      kept.forEach((list, i) => {
        const part = shaped.slice(at, (at += list.length));
        out[i][key] = r.isList ? part : part[0] || null;
      });
    }),
  );
  return out;
}

// ---------- groupBy / aggregate ----------

function summarize(m: ModelInfo, rows: Row[], args: any): Row {
  const out: Row = {};
  const fieldsOf = (spec: any) => Object.keys(spec || {}).filter((k) => spec[k]);
  if (args._count) {
    if (args._count === true) out._count = rows.length;
    else out._count = Object.fromEntries(fieldsOf(args._count).map((k) => [k, k === '_all' ? rows.length : rows.filter((r) => r[k] !== null).length]));
  }
  for (const op of ['_sum', '_avg', '_min', '_max'] as const) {
    if (!args[op]) continue;
    out[op] = {};
    for (const k of fieldsOf(args[op])) {
      const vals = rows.map((r) => r[k]).filter((v) => v !== null);
      if (!vals.length) out[op][k] = null;
      else if (op === '_min' || op === '_max') {
        out[op][k] = vals.reduce((a, b) => ((op === '_min' ? b < a : b > a) ? b : a));
      } else {
        const sum = vals.reduce((a, b) => a.plus(b), new Prisma.Decimal(0));
        const v = op === '_avg' ? sum.div(vals.length) : sum;
        out[op][k] = m.fields.get(k).type === 'Decimal' ? v : v.toNumber();
      }
    }
  }
  return out;
}

/** attendance.groupBy(_min: date, status != absent): tayyor hisoblangan sanalardan olinadi (Session.firstAttendance) */
function isFirstAttendanceQuery(m: ModelInfo, args: any) {
  if (m.name !== 'Attendance' || args._count || args._sum || args._max || args._avg) return false;
  const { status, ...rest } = args.where || {};
  return (
    Object.keys(args._min || {}).join() === 'date' &&
    status && typeof status === 'object' && Object.keys(status).join() === 'not' && status.not === 'absent' &&
    [...Object.keys(rest), ...args.by].every((k) => k === 'groupId' || k === 'studentId')
  );
}

async function groupBy(s: Session, m: ModelInfo, args: any) {
  if (args.having || args.orderBy || args.take || args.skip) throw new Error("Firestore: groupBy'da having/orderBy/take/skip qo'llab-quvvatlanmaydi");
  let rows: Row[];
  if (isFirstAttendanceQuery(m, args)) {
    const { status: _status, ...where } = args.where;
    rows = await s.firstAttendance(where);
  } else rows = await s.find(m, args.where);
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = args.by.map((k: string) => `${r[k]}`).join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.values()].map((g) => ({
    ...Object.fromEntries(args.by.map((k: string) => [k, g[0][k]])),
    ...summarize(m, g, args),
  }));
}

// ---------- Amallar ----------

type Handler = (s: Session, m: ModelInfo, args: any) => Promise<any>;
const one = async (s: Session, m: ModelInfo, row: Row, args: any) => (await shape(s, m, [row], args))[0];

const READS: Record<string, Handler> = {
  findUnique: async (s, m, a) => {
    const row = await findByUnique(s, m, a.where);
    return row ? one(s, m, row, a) : null;
  },
  findFirst: async (s, m, a) => {
    const [row] = await s.find(m, a.where, { orderBy: a.orderBy, skip: a.skip, take: 1 });
    return row ? one(s, m, row, a) : null;
  },
  findMany: async (s, m, a) => shape(s, m, await s.find(m, a.where, a), a),
  count: (s, m, a) => s.count(m, a.where),
  aggregate: async (s, m, a) => summarize(m, await s.find(m, a.where), a),
  groupBy,
};

const WRITES: Record<string, Handler> = {
  create: async (s, m, a) => one(s, m, await insert(s, m, a.data), a),
  createMany: async (s, m, a) => {
    const list = Array.isArray(a.data) ? a.data : [a.data];
    for (const d of list) await insert(s, m, d);
    return { count: list.length };
  },
  update: async (s, m, a) => {
    const before = await findByUnique(s, m, a.where);
    if (!before) throw notFound(m);
    return one(s, m, await s.change(m, before, applyUpdate(m, before, a.data)), a);
  },
  updateMany: async (s, m, a) => {
    const rows = await s.find(m, a.where);
    for (const r of rows) await s.change(m, r, applyUpdate(m, r, a.data));
    return { count: rows.length };
  },
  upsert: async (s, m, a) => {
    const before = await findByUnique(s, m, a.where);
    return one(s, m, before ? await s.change(m, before, applyUpdate(m, before, a.update)) : await insert(s, m, a.create), a);
  },
  delete: async (s, m, a) => {
    const row = await findByUnique(s, m, a.where);
    if (!row) throw notFound(m);
    const result = await one(s, m, row, a);
    await s.remove(m, [row]);
    return result;
  },
  deleteMany: async (s, m, a) => {
    const rows = await s.find(m, a.where);
    await s.remove(m, rows);
    return { count: rows.length };
  },
};

const delegateName = (model: string) => model[0].toLowerCase() + model.slice(1);

/**
 * PrismaService bilan bir xil ko'rinishdagi mijoz, lekin ma'lumot Google Firestore'da turadi.
 * Servislar o'zgarmaydi: this.prisma.student.findMany(...) ikkala bazada ham bir xil ishlaydi.
 * Loyihada ishlatilmaydigan Prisma imkoniyatlari jim o'tkazib yuborilmaydi, aniq xato beradi.
 */
export class FirestoreClient {
  [delegate: string]: any;

  private readonly cache: ReadCache;

  constructor(readonly firestore: Firestore) {
    this.cache = new ReadCache(firestore);
    Object.assign(this, this.delegates());
  }

  private inTransaction<T>(work: (s: Session) => Promise<T>): Promise<T> {
    return this.firestore.runTransaction(
      async (tx) => {
        const s = new Session(this.firestore, tx);
        const result = await work(s);
        await s.flush();
        return result;
      },
      { maxAttempts: 10 },
    );
  }

  private delegates(bound?: Session): Record<string, any> {
    const out: Record<string, any> = {};
    for (const model of MODELS.keys()) {
      const m = modelInfo(model);
      const delegate: Record<string, any> = {};
      const add = (action: string, handler: Handler, write: boolean) => {
        delegate[action] = (args: any = {}) => {
          const work = async (s: Session) => {
            if (write) encryptArgs(model, action, args);
            return decryptDeep(await handler(s, m, args));
          };
          const standalone = bound
            ? (w: typeof work) => w(bound)
            : write
              ? (w: typeof work) => this.inTransaction(w)
              : (w: typeof work) => w(new Session(this.firestore, undefined, this.cache));
          return new Operation(standalone, work);
        };
      };
      for (const [k, h] of Object.entries(READS)) add(k, h, false);
      for (const [k, h] of Object.entries(WRITES)) add(k, h, true);
      out[delegateName(model)] = delegate;
    }
    return out;
  }

  async $transaction(arg: any): Promise<any> {
    return this.inTransaction(async (s) => {
      if (typeof arg === 'function') return arg(this.delegates(s));
      const results: any[] = [];
      for (const op of arg as Operation<any>[]) results.push(await op.work(s));
      return results;
    });
  }

  /** Holat tekshiruvi: bitta hujjat o'qiladi */
  async ping(): Promise<void> {
    await this.firestore.doc('_meta/ping').get();
  }

  async $connect() {}

  async $disconnect() {
    await this.firestore.terminate();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
