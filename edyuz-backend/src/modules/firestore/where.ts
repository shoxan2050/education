import { FieldInfo, ModelInfo, MONTH_BUCKETS, MONTH_KEY } from './schema';
import { encodeValue, FirestoreValidationError, monthKey, normalize, Row, truncDay } from './codec';

const isPlain = (v: any) =>
  v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
export const asList = (v: any): any[] => (Array.isArray(v) ? v : [v]);

const comparable = (v: any): any => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'object') return Number(v); // Decimal
  return v;
};
export const compare = (a: any, b: any): number => {
  const x = comparable(a);
  const y = comparable(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Bitta maydon sharti. SQL kabi: NULL qiymat `equals: null` dan boshqa hech bir shartga to'g'ri kelmaydi. */
function matchScalar(m: ModelInfo, f: FieldInfo, value: any, cond: any): boolean {
  if (cond === undefined) return true;
  if (!isPlain(cond)) return equals(m, f, value, cond, false);
  const ci = cond.mode === 'insensitive';
  const text = (v: any) => (ci ? String(v).toLowerCase() : String(v));
  const norm = (v: any) => normalize(m, f, v);
  for (const [op, arg] of Object.entries<any>(cond)) {
    if (arg === undefined || op === 'mode') continue;
    let ok: boolean;
    if (op === 'equals') ok = equals(m, f, value, arg, ci);
    else if (op === 'not') {
      if (arg === null) ok = value !== null;
      else ok = value !== null && !matchScalar(m, f, value, isPlain(arg) ? { ...arg, mode: cond.mode } : { equals: arg, mode: cond.mode });
    } else if (value === null) ok = false;
    else if (op === 'in') ok = asList(arg).some((a) => a !== null && equals(m, f, value, a, ci));
    else if (op === 'notIn') ok = !asList(arg).some((a) => equals(m, f, value, a, ci));
    else if (op === 'lt') ok = compare(value, norm(arg)) < 0;
    else if (op === 'lte') ok = compare(value, norm(arg)) <= 0;
    else if (op === 'gt') ok = compare(value, norm(arg)) > 0;
    else if (op === 'gte') ok = compare(value, norm(arg)) >= 0;
    else if (op === 'contains') ok = text(value).includes(text(arg));
    else if (op === 'startsWith') ok = text(value).startsWith(text(arg));
    else if (op === 'endsWith') ok = text(value).endsWith(text(arg));
    else throw new FirestoreValidationError(`Firestore: ${m.name}.${f.name} uchun "${op}" sharti qo'llab-quvvatlanmaydi`);
    if (!ok) return false;
  }
  return true;
}

function equals(m: ModelInfo, f: FieldInfo, value: any, arg: any, ci: boolean): boolean {
  if (arg === null) return value === null;
  if (value === null) return false;
  if (ci) return String(value).toLowerCase() === String(arg).toLowerCase();
  return compare(value, normalize(m, f, arg)) === 0;
}

/** Bog'langan yozuv sharti: `related(relation, row)` oldindan yuklangan ota yozuvni beradi */
export type RelationMatcher = (relation: string, row: Row, cond: any) => boolean;

export function matches(m: ModelInfo, row: Row, where: any, rel: RelationMatcher): boolean {
  for (const [key, cond] of Object.entries<any>(where || {})) {
    if (cond === undefined) continue;
    if (key === 'AND') {
      if (!asList(cond).every((w) => matches(m, row, w, rel))) return false;
    } else if (key === 'OR') {
      if (!asList(cond).some((w) => matches(m, row, w, rel))) return false;
    } else if (key === 'NOT') {
      if (asList(cond).some((w) => matches(m, row, w, rel))) return false;
    } else if (m.fields.has(key)) {
      if (!matchScalar(m, m.fields.get(key), row[key], cond)) return false;
    } else if (m.relations.has(key)) {
      if (!rel(key, row, cond)) return false;
    } else throw new FirestoreValidationError(`Firestore: ${m.name} da "${key}" maydoni yo'q`);
  }
  return true;
}

/** Shartda ishlatilgan barcha bog'lanishlar (AND/OR/NOT ichidagilar ham) */
export function relationsIn(m: ModelInfo, where: any, out = new Map<string, any[]>()): Map<string, any[]> {
  for (const [key, cond] of Object.entries<any>(where || {})) {
    if (cond === undefined) continue;
    if (key === 'AND' || key === 'OR' || key === 'NOT') asList(cond).forEach((w) => relationsIn(m, w, out));
    else if (m.relations.has(key)) out.set(key, [...(out.get(key) || []), cond]);
  }
  return out;
}

export interface Clause {
  field: string;
  values: any[]; // Firestore qiymatlari; bitta bo'lsa "==", ko'p bo'lsa "in"
}

const DAY = 86_400_000;

/**
 * Firestore'ga yuboriladigan shartlar. Faqat "==" va "in": bunday so'rovlar har bir maydonning o'z indeksi
 * bilan ishlaydi va Firebase'da qo'lda (composite) indeks yaratish kerak bo'lmaydi.
 * Qolgan hamma shart natija ustida xotirada tekshiriladi (`matches`). Sana oralig'i kunlar/oylar ro'yxatiga aylantiriladi.
 */
export function pushdown(m: ModelInfo, where: any): Clause[] {
  const clauses = new Map<string, Clause>();
  const add = (c: Clause) => {
    const old = clauses.get(c.field);
    if (!old || c.values.length < old.values.length) clauses.set(c.field, c);
  };
  const visit = (w: any) => {
    for (const [key, cond] of Object.entries<any>(w || {})) {
      if (cond === undefined || cond === null) continue;
      if (key === 'AND') {
        asList(cond).forEach(visit);
        continue;
      }
      const f = m.fields.get(key);
      if (!f || f.type === 'Json') continue;
      const enc = (v: any) => encodeValue(f, normalize(m, f, v));
      if (!isPlain(cond)) {
        add({ field: key, values: [enc(cond)] });
        continue;
      }
      if (cond.mode !== 'insensitive') {
        if (cond.equals !== undefined && cond.equals !== null) add({ field: key, values: [enc(cond.equals)] });
        if (cond.in !== undefined) add({ field: key, values: [...new Set(asList(cond.in).filter((v) => v != null))].map(enc) });
      }
      if (f.type !== 'DateTime' || (cond.gte ?? cond.gt) === undefined) continue;
      const from: Date = normalize(m, f, cond.gte ?? cond.gt);
      const end = cond.lte ?? cond.lt;
      const to: Date | null = end != null ? normalize(m, f, end) : null;
      if (f.dateOnly && to && to.getTime() - from.getTime() <= 62 * DAY) {
        const values: any[] = [];
        for (let t = truncDay(from).getTime(); t <= to.getTime(); t += DAY) {
          if (!(cond.lt !== undefined && t === to.getTime())) values.push(encodeValue(f, new Date(t)));
        }
        add({ field: key, values });
      } else if (MONTH_BUCKETS[m.name] === key) {
        // Yuqori chegara berilmasa: bu ustunlar "hozir" bilan to'ldiriladi, bir kun zaxira yetarli
        const until = to || new Date(Date.now() + DAY);
        const values: string[] = [];
        for (const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)); d <= until; d.setUTCMonth(d.getUTCMonth() + 1)) {
          values.push(monthKey(d));
          if (values.length > 12) break;
        }
        if (values.length <= 12) add({ field: MONTH_KEY, values });
      }
    }
  };
  visit(where);
  return [...clauses.values()];
}
