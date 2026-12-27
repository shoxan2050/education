import { Prisma, PrismaClient } from '@prisma/client';
import { CollectionReference, DocumentReference, Firestore } from '@google-cloud/firestore';
import { bumpVersion } from '../modules/firestore/cache';
import { encodeRow, Row } from '../modules/firestore/codec';
import { isFirebaseConfigured, openFirestore } from '../modules/firestore/firebase';
import { docIdOf, ModelInfo, MODELS, SEQ_KEY } from '../modules/firestore/schema';
import { FIRST_ATTENDANCE, UNIQUE, uniqueKey } from '../modules/firestore/session';

/**
 * Eski PostgreSQL bazasidagi hamma ma'lumotni Firestore'ga ko'chiradi. Eski baza faqat o'qiladi, o'zgarmaydi.
 *   DATABASE_URL=... FIREBASE_SERVICE_ACCOUNT=... npm run copy:firestore
 * Shifrlangan maydonlar shifrlangan holicha ko'chadi: yangi serverda ENCRYPTION_KEY eskisi bilan bir xil bo'lishi shart.
 * Firestore'da allaqachon bor hujjatga tegilmaydi, shuning uchun to'xtab qolsa, qayta ishga tushirsa davom etadi.
 */
const FREE_DAILY_WRITES = 20000;
const MAX_DOCS = 300;
const MAX_BYTES = 4_000_000; // Firestore bitta yozish so'rovida 10 MB gacha qabul qiladi

interface Doc {
  ref: DocumentReference;
  data: Row;
}

export async function copyToFirestore(pg: PrismaClient, db: Firestore, log: (s: string) => void = console.log) {
  const groups: { name: string; docs: Doc[] }[] = [];
  const uniques: Doc[] = [];
  const first = new Map<string, Row>();

  const columns = new Set(
    (await pg.$queryRaw<{ t: string; c: string }[]>`
      SELECT table_name::text AS t, column_name::text AS c FROM information_schema.columns WHERE table_schema = current_schema()`
    ).map((x) => `${x.t}.${x.c}`),
  );

  for (const m of MODELS.values()) {
    const col = db.collection(m.collection);
    // orderBy yo'q: PostgreSQL qaytargan tartib _seq da saqlanadi
    const rows: Row[] = await (pg as any)[m.name[0].toLowerCase() + m.name.slice(1)].findMany({ select: existingFields(m, columns) });
    if (m.fields.has('createdAt')) rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const docs = rows.map((row, i) => {
      const id = docIdOf(m, row);
      if (m.compound && m.hasId) row.id = id;
      for (const f of m.fields.values()) {
        if (f.isUnique && row[f.name] !== null) {
          uniques.push({ ref: db.collection(UNIQUE).doc(uniqueKey(m, f.name, row[f.name])), data: { id } });
        }
      }
      if (m.name === 'Attendance' && row.status !== 'absent') {
        const key = `${row.groupId}_${row.studentId}`;
        const was = first.get(key);
        if (!was || row.date < was.date) first.set(key, { groupId: row.groupId, studentId: row.studentId, date: row.date });
      }
      return { ref: col.doc(id), data: encodeRow(m, { ...row, [SEQ_KEY]: i + 1 }) };
    });
    await assertOnlyOurs(m, col, new Set(docs.map((d) => d.ref.id)));
    groups.push({ name: m.collection, docs });
  }
  groups.push({ name: UNIQUE, docs: uniques });
  groups.push({ name: FIRST_ATTENDANCE, docs: [...first].map(([k, data]) => ({ ref: db.collection(FIRST_ATTENDANCE).doc(k), data })) });

  const total = groups.reduce((s, g) => s + g.docs.length, 0);
  log(`Jami ${total} ta hujjat yoziladi.`);
  if (total > FREE_DAILY_WRITES) {
    log(`Diqqat: bepul tarifda kuniga ${FREE_DAILY_WRITES} ta yozish mumkin. Limit tugasa, ertasiga qayta ishga tushiring: qolgan joyidan davom etadi.`);
  }
  let written = 0;
  for (const g of groups) {
    let n = 0;
    for (let i = 0; i < g.docs.length; i += MAX_DOCS) n += await writeMissing(db, g.docs.slice(i, i + MAX_DOCS));
    written += n;
    if (g.docs.length) log(`  ${g.name}: ${g.docs.length} ta (yangi: ${n})`);
  }

  // Ishlab turgan server bo'lsa, xotirasidagi eski natijalarni tashlab yuborsin
  const versions = db.batch();
  for (const g of groups) bumpVersion(db, versions, g.name);
  await versions.commit();

  // Tekshiruv: har kolleksiyadagi son eski bazadagi son bilan bir xil bo'lishi kerak
  for (const g of groups) {
    const count = (await db.collection(g.name).count().get()).data().count;
    if (count !== g.docs.length) throw new Error(`${g.name}: eski bazada ${g.docs.length} ta, Firestore'da ${count} ta`);
  }
  log(`Tayyor: ${written} ta hujjat yozildi, sonlar eski baza bilan bir xil.`);
  return { total, written };
}

/** Eski bazaga oxirgi migratsiya qo'llanmagan bo'lsa, unda hali yo'q ixtiyoriy ustunlar bo'sh (null) deb ko'chiriladi */
function existingFields(m: ModelInfo, columns: Set<string>): Record<string, true> {
  const select: Record<string, true> = {};
  for (const f of Prisma.dmmf.datamodel.models.find((x) => x.name === m.name).fields) {
    if (f.kind === 'object') continue;
    if (columns.has(`${m.collection}.${f.dbName || f.name}`)) select[f.name] = true;
    else if (f.isRequired) throw new Error(`Eski bazada ${m.collection}.${f.dbName || f.name} ustuni yo'q: avval "npx prisma migrate deploy" ni bajaring`);
  }
  return select;
}

/** Firestore'da eski bazada yo'q markaz yoki foydalanuvchi bo'lsa, ikki xil baza aralashib ketmasligi uchun to'xtaydi */
async function assertOnlyOurs(m: ModelInfo, col: CollectionReference, ids: Set<string>) {
  if (m.name !== 'Center' && m.name !== 'User') return;
  const extra = (await col.select().get()).docs.filter((d) => !ids.has(d.id));
  if (extra.length) {
    throw new Error(
      `Firestore bo'sh emas: "${m.collection}" da eski bazada yo'q ${extra.length} ta yozuv bor. ` +
        `Yangi sayt allaqachon ishlatilgan bo'lsa, ko'chirish ma'lumotlarni aralashtirib yuboradi. Hech narsa yozilmadi.`,
    );
  }
}

async function writeMissing(db: Firestore, docs: Doc[]): Promise<number> {
  const exists = new Set((await db.getAll(...docs.map((d) => d.ref), { fieldMask: [] })).filter((s) => s.exists).map((s) => s.id));
  const todo = docs.filter((d) => !exists.has(d.ref.id));
  let batch = db.batch();
  let bytes = 0;
  for (const d of todo) {
    const size = JSON.stringify(d.data).length;
    if (bytes && bytes + size > MAX_BYTES) {
      await batch.commit();
      batch = db.batch();
      bytes = 0;
    }
    batch.create(d.ref, d.data);
    bytes += size;
  }
  if (bytes) await batch.commit();
  return todo.length;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL (eski PostgreSQL manzili) berilmagan');
  if (!isFirebaseConfigured()) throw new Error('FIREBASE_SERVICE_ACCOUNT berilmagan');
  // PrismaService emas: u shifrlangan maydonlarni ochib yuboradi, bu yerda esa shifr holicha ko'chishi kerak
  const pg = new PrismaClient();
  try {
    await copyToFirestore(pg, openFirestore());
  } finally {
    await pg.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => {
    if (e?.code === 8) console.error("Firestore'ning kunlik bepul limiti tugadi. Ertaga qayta ishga tushiring: qolgan joyidan davom etadi.");
    else if (e instanceof Prisma.PrismaClientInitializationError) console.error("Eski bazaga ulanib bo'lmadi: DATABASE_URL ni tekshiring.");
    else console.error(e?.message || e);
    process.exit(1);
  });
}
