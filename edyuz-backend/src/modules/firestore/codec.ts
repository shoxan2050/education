import { Prisma } from '@prisma/client';
import { Timestamp } from '@google-cloud/firestore';
import { ENUMS, FieldInfo, ModelInfo, MONTH_BUCKETS, MONTH_KEY, SEQ_KEY } from './schema';

export type Row = Record<string, any>;

export class FirestoreValidationError extends Error {}
const bad = (m: ModelInfo, f: FieldInfo, v: unknown) =>
  new FirestoreValidationError(`${m.name}.${f.name}: noto'g'ri qiymat turi (${v === null ? 'null' : typeof v}), kutilgan ${f.type}`);

export const truncDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Kiruvchi qiymatni tekshiradi va Prisma qaytaradigan turga keltiradi (Decimal, BigInt, Date ...) */
export function normalize(m: ModelInfo, f: FieldInfo, v: any): any {
  if (v === null || v === undefined) return null;
  if (f.kind === 'enum') {
    if (!ENUMS.get(f.type)?.has(v)) throw bad(m, f, v);
    return v;
  }
  switch (f.type) {
    case 'String':
      if (typeof v !== 'string') throw bad(m, f, v);
      return v;
    case 'Boolean':
      if (typeof v !== 'boolean') throw bad(m, f, v);
      return v;
    case 'Int':
      if (typeof v !== 'number' || !Number.isInteger(v)) throw bad(m, f, v);
      return v;
    case 'BigInt':
      if (typeof v !== 'bigint' && !Number.isInteger(v)) throw bad(m, f, v);
      return BigInt(v);
    case 'Decimal':
      try {
        return new Prisma.Decimal(v).toDecimalPlaces(2);
      } catch {
        throw bad(m, f, v);
      }
    case 'DateTime': {
      const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
      if (!d || Number.isNaN(d.getTime())) throw bad(m, f, v);
      return f.dateOnly ? truncDay(d) : new Date(d.getTime());
    }
    case 'Json':
      return JSON.parse(JSON.stringify(v));
    default:
      return v;
  }
}

/** Normallashgan qiymat → Firestore'da saqlanadigan qiymat */
export function encodeValue(f: FieldInfo, v: any): any {
  if (v === null || v === undefined) return null;
  switch (f.kind === 'enum' ? 'enum' : f.type) {
    case 'Decimal':
      return Number(v);
    case 'BigInt':
      return v.toString();
    case 'DateTime':
      return Timestamp.fromDate(v);
    case 'Json':
      // Firestore ichma-ich massivni qabul qilmaydi, shuning uchun JSON matn ko'rinishida saqlanadi
      return JSON.stringify(v);
    default:
      return v;
  }
}

function decodeValue(f: FieldInfo, v: any): any {
  if (v === undefined) return f.default !== undefined && typeof f.default !== 'object' ? decodeValue(f, f.default) : null;
  if (v === null) return null;
  switch (f.kind === 'enum' ? 'enum' : f.type) {
    case 'Decimal':
      return new Prisma.Decimal(v);
    case 'BigInt':
      return BigInt(v);
    case 'DateTime':
      return typeof v.toDate === 'function' ? v.toDate() : new Date(v);
    case 'Json':
      return typeof v === 'string' ? JSON.parse(v) : v;
    default:
      return v;
  }
}

export const monthKey = (d: Date) => d.toISOString().slice(0, 7);

let lastSeq = 0;
/** Qo'shilish tartibi: orderBy berilmagan so'rovlar yozuvlarni kiritilgan tartibda qaytaradi */
export const nextSeq = () => (lastSeq = Math.max(lastSeq + 1, Date.now() * 1000));

export function encodeRow(m: ModelInfo, row: Row): Row {
  const out: Row = {};
  for (const f of m.fields.values()) out[f.name] = encodeValue(f, row[f.name]);
  out[SEQ_KEY] = row[SEQ_KEY] ?? nextSeq();
  const bucket = MONTH_BUCKETS[m.name];
  if (bucket) out[MONTH_KEY] = monthKey(row[bucket]);
  return out;
}

export function decodeRow(m: ModelInfo, data: Row): Row {
  const row: Row = {};
  for (const f of m.fields.values()) row[f.name] = decodeValue(f, data[f.name]);
  // Yashirin: natijaga (JSON) chiqmaydi
  Object.defineProperty(row, SEQ_KEY, { value: data[SEQ_KEY] ?? 0, enumerable: false, configurable: true });
  return row;
}
