import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';

/**
 * Firestore qatlami jadval tuzilishini schema.prisma dan (Prisma DMMF) oladi: yangi model yoki ustun
 * qo'shilsa, bu yerda hech narsa yozish shart emas. Kolleksiya nomi = @@map nomi (students, payments ...).
 */
export interface FieldInfo {
  name: string;
  kind: 'scalar' | 'enum';
  type: string;
  required: boolean;
  isId: boolean;
  isUnique: boolean;
  isUpdatedAt: boolean;
  default?: unknown;
  dateOnly: boolean;
}

export interface RelationInfo {
  name: string;
  model: string;
  isList: boolean;
  /** true: tashqi kalit shu modelda; false: tashqi kalit qarshi modelda */
  owning: boolean;
  /** Tashqi kalit maydoni (owning bo'lsa shu modelda, aks holda qarshi modelda) */
  fk: string;
  onDelete: 'Cascade' | 'Restrict' | 'SetNull';
}

export interface ModelInfo {
  name: string;
  collection: string;
  fields: Map<string, FieldInfo>;
  relations: Map<string, RelationInfo>;
  /** @@id([..]) yoki @@unique([..]): hujjat ID si shu maydonlardan hosil qilinadi, shuning uchun takror bo'lmaydi */
  compound: string[] | null;
  hasId: boolean;
}

// DMMF @db.Date ni bermaydi. firestore.spec.ts bu ro'yxat schema.prisma bilan mosligini tekshiradi.
export const DATE_ONLY_FIELDS = new Set(['Student.birthDate', 'GroupStudent.joinedAt', 'Attendance.date']);

/** Oy bo'yicha qidirish uchun yashirin "YYYY-MM" maydoni yoziladigan ustunlar (qiymati kelajakda bo'lmaydi). */
export const MONTH_BUCKETS: Record<string, string> = { Payment: 'paidAt', NotificationLog: 'createdAt' };
export const MONTH_KEY = '_month';
export const SEQ_KEY = '_seq';

const dm = Prisma.dmmf.datamodel;
export const ENUMS = new Map(dm.enums.map((e) => [e.name, new Set(e.values.map((v) => v.name))]));
export const MODELS = new Map<string, ModelInfo>();

for (const m of dm.models) {
  const fields = new Map<string, FieldInfo>();
  const relations = new Map<string, RelationInfo>();
  for (const f of m.fields as any[]) {
    if (f.kind === 'object') {
      const owning = f.relationFromFields?.length > 0;
      const back: any = owning
        ? f
        : dm.models.find((x) => x.name === f.type).fields.find((x) => x.relationName === f.relationName && x.relationFromFields?.length);
      const fkField = owning ? f : back;
      const fkOwner = owning ? m : dm.models.find((x) => x.name === f.type);
      const fkName: string = fkField.relationFromFields[0];
      const fkRequired = fkOwner.fields.find((x) => x.name === fkName).isRequired;
      relations.set(f.name, {
        name: f.name,
        model: f.type,
        isList: f.isList,
        owning,
        fk: fkName,
        onDelete: fkField.relationOnDelete || (fkRequired ? 'Restrict' : 'SetNull'),
      });
    } else {
      fields.set(f.name, {
        name: f.name,
        kind: f.kind,
        type: f.type,
        required: f.isRequired,
        isId: f.isId,
        isUnique: f.isUnique,
        isUpdatedAt: !!f.isUpdatedAt,
        default: f.default,
        dateOnly: DATE_ONLY_FIELDS.has(`${m.name}.${f.name}`),
      });
    }
  }
  const compound = (m.primaryKey?.fields || m.uniqueFields[0] || null) as string[] | null;
  MODELS.set(m.name, {
    name: m.name,
    collection: m.dbName || m.name,
    fields,
    relations,
    compound: compound ? [...compound] : null,
    hasId: fields.has('id'),
  });
}

export function modelInfo(name: string): ModelInfo {
  const m = MODELS.get(name);
  if (!m) throw new Error(`Firestore: noma'lum model ${name}`);
  return m;
}

const keyPart = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

/** Tarkibiy kalitdan doim bir xil chiqadigan, UUID ko'rinishidagi hujjat ID si */
export function compoundDocId(m: ModelInfo, values: Record<string, unknown>): string {
  const h = createHash('sha256').update(m.compound.map((f) => keyPart(values[f])).join('|')).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Hujjat ID si */
export function docIdOf(m: ModelInfo, row: Record<string, any>): string {
  if (m.compound) return compoundDocId(m, row);
  const idField = [...m.fields.values()].find((f) => f.isId);
  return String(row[idField.name]);
}
