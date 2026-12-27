import { Prisma } from '@prisma/client';
import { DocumentSnapshot, FieldPath, Firestore, Query, Transaction } from '@google-cloud/firestore';
import { Bucket, bumpVersion, ReadCache } from './cache';
import { decodeRow, encodeRow, Row } from './codec';
import { docIdOf, modelInfo, ModelInfo, MODELS, SEQ_KEY } from './schema';
import { asList, Clause, compare, matches, pushdown, relationsIn } from './where';

export const dbError = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'firestore' });

/** Firestore bitta so'rovda "in" uchun ko'pi bilan 30 ta qiymat qabul qiladi */
const MAX_IN = 30;
export const UNIQUE = '_unique';
export const FIRST_ATTENDANCE = '_first_attendance';

/** Yagona maydon (telefon, sertifikat raqami ...) egasi yoziladigan hujjat ID si */
export const uniqueKey = (m: ModelInfo, field: string, value: any) => encodeURIComponent(`${m.name}.${field}:${value}`);

const chunk = <T>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

export interface FetchOptions {
  orderBy?: any;
  skip?: number;
  take?: number;
}

interface Lookup {
  q: Query;
  /** Kesh kaliti: kolleksiya nomi bilan boshlanadi */
  key: string;
}

interface Write {
  model: ModelInfo;
  before: Row | null;
  after: Row | null;
}

/**
 * Bitta amal (yoki tranzaksiya) davomidagi o'qish va yozishlar.
 * Tranzaksiyada yozuvlar xotirada yig'iladi va oxirida birdaniga yuboriladi: Firestore barcha o'qishlar
 * yozishlardan oldin bo'lishini talab qiladi. Keyingi o'qishlar yig'ilgan o'zgarishlarni ham ko'radi.
 */
export class Session {
  private cache = new Map<string, Row | null>();
  private writes = new Map<string, Write>();
  private uniques = new Map<string, string | null>();

  constructor(
    readonly db: Firestore,
    private readonly tx?: Transaction,
    /** Faqat tranzaksiyadan tashqari o'qishlarda ishlatiladi */
    private readonly shared?: ReadCache,
  ) {}

  private buckets = new Map<string, Promise<Bucket>>();
  private bucket(collection: string): Promise<Bucket> {
    if (!this.buckets.has(collection)) this.buckets.set(collection, this.shared.open(collection));
    return this.buckets.get(collection);
  }

  /** So'rov natijasi: tranzaksiyada to'g'ridan-to'g'ri, aks holda umumiy kesh orqali */
  private async fetch({ q, key }: Lookup): Promise<DocumentSnapshot[]> {
    if (this.tx) return (await this.tx.get(q)).docs;
    if (!this.shared) return (await q.get()).docs;
    return (await this.bucket(key.split('|', 1)[0])).query(key, async () => (await q.get()).docs);
  }

  private async fetchDocs(collection: string, ids: string[]): Promise<DocumentSnapshot[]> {
    const refs = (list: string[]) => list.map((id) => this.db.collection(collection).doc(id));
    if (this.tx) return this.tx.getAll(...refs(ids));
    if (!this.shared) return this.db.getAll(...refs(ids));
    const b = await this.bucket(collection);
    const missing = ids.filter((id) => !b.docs.has(id));
    if (missing.length) for (const s of await this.db.getAll(...refs(missing))) b.docs.set(s.id, s);
    return ids.map((id) => b.docs.get(id));
  }

  private path(m: ModelInfo, id: string) {
    return `${m.collection}/${id}`;
  }

  // ---------- O'qish ----------

  async getMany(m: ModelInfo, ids: string[]): Promise<Map<string, Row>> {
    const wanted = [...new Set(ids)].filter(Boolean);
    const missing = wanted.filter((id) => !this.writes.has(this.path(m, id)) && !this.cache.has(this.path(m, id)));
    await Promise.all(
      chunk(missing, 300).map(async (part) => {
        for (const s of await this.fetchDocs(m.collection, part)) this.cache.set(this.path(m, s.id), s.exists ? decodeRow(m, s.data()) : null);
      }),
    );
    const out = new Map<string, Row>();
    for (const id of wanted) {
      const p = this.path(m, id);
      const row = this.writes.has(p) ? this.writes.get(p).after : this.cache.get(p);
      if (row) out.set(id, row);
    }
    return out;
  }

  private async run(m: ModelInfo, lookup: Lookup): Promise<Map<string, Row>> {
    const out = new Map<string, Row>();
    for (const d of await this.fetch(lookup)) {
      const row = decodeRow(m, d.data());
      out.set(d.id, row);
      this.cache.set(this.path(m, d.id), row);
    }
    return out;
  }

  /** "==" va ko'pi bilan bitta katta "in" ro'yxatidan iborat so'rovlar */
  private queries(m: ModelInfo, clauses: Clause[]): Lookup[] {
    let base: Lookup = { q: this.db.collection(m.collection), key: m.collection };
    const add = (l: Lookup, field: string, values: any[]): Lookup => ({
      q: values.length === 1 ? l.q.where(field, '==', values[0]) : l.q.where(field, 'in', values),
      key: `${l.key}|${field}:${JSON.stringify(values)}`,
    });
    for (const c of clauses) if (c.values.length === 1) base = add(base, c.field, c.values);
    const lists = clauses.filter((c) => c.values.length > 1).sort((a, b) => a.values.length - b.values.length);
    if (!lists.length) return [base];
    const [small, big] = lists;
    // Ikki ro'yxat ko'paytmasi 30 dan oshmasligi kerak; kichigi ham katta bo'lsa u xotirada tekshiriladi
    if (big && small.values.length <= 6) {
      return chunk(big.values, Math.floor(MAX_IN / small.values.length)).map((v) => add(add(base, small.field, small.values), big.field, v));
    }
    return chunk(small.values, MAX_IN).map((v) => add(base, small.field, v));
  }

  async find(m: ModelInfo, where: any, opts: FetchOptions = {}): Promise<Row[]> {
    const order = asList(opts.orderBy ?? [])
      .flatMap((o) => Object.entries<any>(o || {}))
      .filter(([, dir]) => dir !== undefined)
      .map(([field, dir]) => {
        if (!m.fields.has(field) || (dir !== 'asc' && dir !== 'desc')) throw new Error(`Firestore: ${m.name} da bunday saralash yo'q: ${field}`);
        return { field, desc: dir === 'desc' };
      });
    let clauses = pushdown(m, where);
    if (clauses.some((c) => c.values.length === 0)) return [];

    const relations = relationsIn(m, where);
    const skip = opts.skip || 0;
    const limit = opts.take === undefined ? Infinity : skip + opts.take;
    if (limit <= 0) return [];

    if (!clauses.length && !relations.size && limit !== Infinity && !this.writes.size) {
      const by = order[0];
      if (order.length <= 1 && (!by || m.fields.get(by.field).required)) {
        return (await this.scanOrdered(m, where, by?.field ?? SEQ_KEY, !!by?.desc, limit)).slice(skip);
      }
    }

    // O'z maydoni bo'yicha shart yo'q, faqat ota yozuv sharti bor (masalan: student: { centerId }):
    // avval ota yozuvlar topiladi, keyin ular bo'yicha qidiriladi.
    if (!clauses.length) {
      const direct = Object.entries<any>(where || {}).filter(([k, v]) => v !== undefined && m.relations.get(k)?.owning);
      const best = direct.find(([k, v]) => pushdown(modelInfo(m.relations.get(k).model), v?.is ?? v).length) || direct[0];
      if (best) {
        const r = m.relations.get(best[0]);
        const parent = modelInfo(r.model);
        const parents = await this.find(parent, best[1]?.is ?? best[1]);
        if (!parents.length) return [];
        clauses = [{ field: r.fk, values: parents.map((p) => docIdOf(parent, p)) }];
      }
    }

    const parts = await Promise.all(this.queries(m, clauses).map((q) => this.run(m, q)));
    const rows = new Map<string, Row>();
    for (const p of parts) for (const [id, row] of p) rows.set(id, row);
    for (const [p, w] of this.writes) {
      if (w.model !== m) continue;
      const id = p.slice(m.collection.length + 1);
      rows.delete(id);
      if (w.after) rows.set(id, w.after);
    }

    const list = await this.filter(m, [...rows.values()], where, relations);
    list.sort((a, b) => {
      for (const o of order) {
        const x = a[o.field];
        const y = b[o.field];
        // PostgreSQL kabi: NULL o'sishda oxirida, kamayishda boshida
        const c = x === null || y === null ? Number(x === null) - Number(y === null) : compare(x, y);
        if (c) return o.desc ? -c : c;
      }
      return a[SEQ_KEY] - b[SEQ_KEY];
    });
    return limit === Infinity ? list.slice(skip) : list.slice(skip, limit);
  }

  async accepts(m: ModelInfo, row: Row, where: any): Promise<boolean> {
    return (await this.filter(m, [row], where, relationsIn(m, where))).length > 0;
  }

  private async filter(m: ModelInfo, rows: Row[], where: any, relations: Map<string, any[]>): Promise<Row[]> {
    if (!rows.length) return rows;
    const accepted = new Map<any, Set<string>>();
    for (const [name, conds] of relations) {
      const r = m.relations.get(name);
      if (!r.owning) throw new Error(`Firestore: ${m.name}.${name} (ro'yxat) bo'yicha shart qo'llab-quvvatlanmaydi`);
      const parent = modelInfo(r.model);
      const parents = await this.getMany(parent, rows.map((x) => x[r.fk]));
      for (const cond of conds) {
        if (cond === null) continue;
        const w = cond?.is ?? cond;
        const ok = await this.filter(parent, [...parents.values()], w, relationsIn(parent, w));
        accepted.set(cond, new Set(ok.map((p) => docIdOf(parent, p))));
      }
    }
    return rows.filter((row) =>
      matches(m, row, where, (name, x, cond) => {
        const fk = x[m.relations.get(name).fk];
        return cond === null ? fk === null : fk !== null && accepted.get(cond).has(fk);
      }),
    );
  }

  /** Bitta maydon bo'yicha tartiblab, kerakli son to'lguncha sahifalab o'qiydi (butun kolleksiya o'qilmaydi) */
  private async scanOrdered(m: ModelInfo, where: any, field: string, desc: boolean, limit: number): Promise<Row[]> {
    const filtered = Object.values(where || {}).some((v) => v !== undefined);
    const size = filtered ? Math.min(300, Math.max(limit * 2, 20)) : limit;
    const out: Row[] = [];
    let q = this.db
      .collection(m.collection)
      .orderBy(field, desc ? 'desc' : 'asc')
      .orderBy(FieldPath.documentId(), desc ? 'desc' : 'asc')
      .limit(size);
    for (;;) {
      const snap = this.tx ? await this.tx.get(q) : await q.get();
      for (const d of snap.docs) {
        const row = decodeRow(m, d.data());
        if (matches(m, row, where, () => false)) out.push(row);
      }
      if (out.length >= limit || snap.size < size) return out.slice(0, limit);
      q = q.startAfter(snap.docs[snap.docs.length - 1]);
    }
  }

  async count(m: ModelInfo, where: any): Promise<number> {
    const clauses = pushdown(m, where);
    const keys = Object.entries(where || {}).filter(([, v]) => v !== undefined);
    // Barcha shartlar Firestore'da bajarilsa, hujjatlar o'qilmaydi (har 1000 ta yozuvga 1 ta o'qish hisoblanadi)
    const exact = !this.tx && keys.every(([k, v]) => m.fields.has(k) && v !== null && (typeof v !== 'object' || v instanceof Date));
    if (!exact) return (await this.find(m, where)).length;
    const parts = await Promise.all(this.queries(m, clauses).map(async ({ q }) => (await q.count().get()).data().count));
    return parts.reduce((a, b) => a + b, 0);
  }

  // ---------- Yozish (faqat tranzaksiyada) ----------

  private put(m: ModelInfo, id: string, before: Row | null, after: Row | null) {
    const p = this.path(m, id);
    const old = this.writes.get(p);
    this.writes.set(p, { model: m, before: old ? old.before : before, after });
  }

  private async claimUniques(m: ModelInfo, id: string, before: Row | null, after: Row | null) {
    for (const f of m.fields.values()) {
      if (!f.isUnique) continue;
      const old = before?.[f.name] ?? null;
      const next = after?.[f.name] ?? null;
      if (old === next) continue;
      if (next !== null) {
        const key = uniqueKey(m, f.name, next);
        let owner = this.uniques.get(key);
        if (!this.uniques.has(key)) {
          const s = await this.tx.get(this.db.collection(UNIQUE).doc(key));
          owner = s.exists ? s.get('id') : null;
        }
        if (owner && owner !== id) throw dbError('P2002', `Unique constraint failed on ${m.name}.${f.name}`);
        this.uniques.set(key, id);
      }
      if (old !== null) this.uniques.set(uniqueKey(m, f.name, old), null);
    }
  }

  private async assertParents(m: ModelInfo, row: Row, before?: Row) {
    for (const r of m.relations.values()) {
      if (!r.owning || row[r.fk] === null || (before && before[r.fk] === row[r.fk])) continue;
      const parent = await this.getMany(modelInfo(r.model), [row[r.fk]]);
      if (!parent.size) throw dbError('P2003', `Foreign key constraint failed on ${m.name}.${r.fk}`);
    }
  }

  async insert(m: ModelInfo, row: Row): Promise<Row> {
    const id = docIdOf(m, row);
    if (m.compound && m.hasId) row.id = id;
    if ((await this.getMany(m, [id])).size) throw dbError('P2002', `Unique constraint failed on ${m.name}`);
    await this.assertParents(m, row);
    await this.claimUniques(m, id, null, row);
    this.put(m, id, null, row);
    return row;
  }

  async change(m: ModelInfo, before: Row, after: Row): Promise<Row> {
    const id = docIdOf(m, before);
    if (docIdOf(m, after) !== id) throw new Error(`Firestore: ${m.name} kalitini o'zgartirib bo'lmaydi`);
    Object.defineProperty(after, SEQ_KEY, { value: before[SEQ_KEY], enumerable: false, configurable: true });
    await this.assertParents(m, after, before);
    await this.claimUniques(m, id, before, after);
    this.put(m, id, before, after);
    return after;
  }

  /** O'chirish: schema.prisma dagi onDelete qoidalari (Cascade / Restrict / SetNull) shu yerda bajariladi */
  async remove(m: ModelInfo, rows: Row[]): Promise<void> {
    if (!rows.length) return;
    const ids = rows.map((r) => docIdOf(m, r));
    for (const child of MODELS.values()) {
      for (const r of child.relations.values()) {
        if (!r.owning || r.model !== m.name) continue;
        const kids = await this.find(child, { [r.fk]: { in: ids } });
        if (!kids.length) continue;
        if (r.onDelete === 'Restrict') throw dbError('P2003', `Foreign key constraint failed: ${child.name}.${r.fk}`);
        if (r.onDelete === 'Cascade') await this.remove(child, kids);
        else for (const k of kids) await this.change(child, k, Object.assign(clone(k), { [r.fk]: null }));
      }
    }
    for (const row of rows) {
      const id = docIdOf(m, row);
      await this.claimUniques(m, id, row, null);
      this.put(m, id, row, null);
    }
  }

  // ---------- "Birinchi kelgan kun" ----------
  // O'quvchining to'lov oyi guruhga birinchi kelgan kunidan boshlanadi. Buni har safar butun davomatdan
  // hisoblash minglab o'qish demak, shuning uchun sana alohida hujjatda saqlanadi va davomat bilan birga yangilanadi.

  async firstAttendance(where: any): Promise<Row[]> {
    const m = modelInfo('GroupStudent');
    const clauses = pushdown(m, where);
    if (clauses.some((c) => !c.values.length)) return [];
    const parts = await Promise.all(
      this.queries({ ...m, collection: FIRST_ATTENDANCE }, clauses).map((l) => this.fetch(l)),
    );
    return parts
      .flatMap((docs) => docs.map((d) => ({ groupId: d.get('groupId'), studentId: d.get('studentId'), date: d.get('date').toDate() })))
      .filter((r) => matches(m, r, where, () => false));
  }

  private async firstAttendanceWrites() {
    const attended = (r: Row | null): number | null => (r && r.status !== 'absent' ? r.date.getTime() : null);
    const pairs = new Map<string, { groupId: string; studentId: string; added: number[]; removed: number[] }>();
    for (const w of this.writes.values()) {
      if (w.model.name !== 'Attendance') continue;
      const { groupId, studentId } = w.before || w.after;
      const before = attended(w.before);
      const after = attended(w.after);
      if (before === after) continue;
      const key = `${groupId}_${studentId}`;
      const p = pairs.get(key) || { groupId, studentId, added: [], removed: [] };
      if (after !== null) p.added.push(after);
      if (before !== null) p.removed.push(before);
      pairs.set(key, p);
    }
    if (!pairs.size) return [];
    const gone = (model: string, id: string) => {
      const w = this.writes.get(this.path(modelInfo(model), id));
      return !!w && !w.after;
    };
    const refs = [...pairs.keys()].map((k) => this.db.collection(FIRST_ATTENDANCE).doc(k));
    const current = new Map<string, number>();
    for (const part of chunk(refs, 300)) {
      for (const s of await this.tx.getAll(...part)) if (s.exists) current.set(s.id, s.get('date').toMillis());
    }
    const out: { ref: FirebaseFirestore.DocumentReference; data: Row | null }[] = [];
    for (const [key, p] of pairs) {
      const ref = this.db.collection(FIRST_ATTENDANCE).doc(key);
      if (gone('Group', p.groupId) || gone('Student', p.studentId)) {
        out.push({ ref, data: null });
        continue;
      }
      const was = current.get(key);
      let first = Math.min(was ?? Infinity, ...p.added);
      if (was !== undefined && first === was && p.removed.includes(was) && !p.added.includes(was)) {
        const rows = await this.find(modelInfo('Attendance'), { groupId: p.groupId, studentId: p.studentId });
        first = Math.min(Infinity, ...rows.map(attended).filter((d) => d !== null));
      }
      if (first === was) continue;
      out.push({ ref, data: first === Infinity ? null : { groupId: p.groupId, studentId: p.studentId, date: new Date(first) } });
    }
    return out;
  }

  /** Yig'ilgan barcha o'zgarishlarni tranzaksiyaga yozadi */
  async flush() {
    const first = await this.firstAttendanceWrites();
    for (const [p, w] of this.writes) {
      const ref = this.db.doc(p);
      if (!w.after) {
        if (w.before) this.tx.delete(ref);
      } else if (w.before) this.tx.set(ref, encodeRow(w.model, w.after), { merge: true });
      else this.tx.set(ref, encodeRow(w.model, w.after));
    }
    for (const [key, id] of this.uniques) {
      const ref = this.db.collection(UNIQUE).doc(key);
      if (id) this.tx.set(ref, { id });
      else this.tx.delete(ref);
    }
    for (const f of first) {
      if (f.data) this.tx.set(f.ref, f.data);
      else this.tx.delete(f.ref);
    }
    const touched = new Set([...this.writes.values()].filter((w) => w.before || w.after).map((w) => w.model.collection));
    if (first.length) touched.add(FIRST_ATTENDANCE);
    for (const c of touched) bumpVersion(this.db, this.tx, c);
  }
}

export function clone(row: Row): Row {
  const copy = { ...row };
  Object.defineProperty(copy, SEQ_KEY, { value: row[SEQ_KEY], enumerable: false, configurable: true });
  return copy;
}
