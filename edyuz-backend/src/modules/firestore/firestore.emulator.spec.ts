import { randomUUID } from 'crypto';
import { FirestoreClient } from './client';
import { openFirestore } from './firebase';
import { Prisma } from '@prisma/client';
import { Query } from '@google-cloud/firestore';
import { isEncrypted } from '../../common/crypto/field-crypto';
import { copyToFirestore } from '../../scripts/copy-to-firestore';
import { decodeRow } from './codec';
import { MODELS } from './schema';

// Haqiqiy Firestore emulyatori bilan tekshiruv. Ishga tushirish:
//   npx firebase-tools emulators:exec --only firestore --project demo-eduyuz "npm test"
// Emulyator bo'lmasa bu fayl o'tkazib yuboriladi.
const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;

suite('FirestoreClient (emulyator)', () => {
  let db: any;
  let center: any;
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = 'test-uchun-kalit-kamida-32-belgi-bolsin';
    db = new FirestoreClient(openFirestore());
  });
  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    center = await db.center.create({ data: { name: 'M', phone: '1' } });
  });

  const student = (data = {}) => db.student.create({ data: { centerId: center.id, fullName: 'Ali', parentPhone: '1', ...data } });
  const user = (phone: string = randomUUID().slice(0, 20)) =>
    db.user.create({ data: { centerId: center.id, fullName: 'U', phone, passwordHash: 'x' } });
  const group = async () => {
    const course = await db.course.create({ data: { centerId: center.id, title: 'IT' } });
    const teacher = await user();
    return db.group.create({
      data: { centerId: center.id, courseId: course.id, teacherId: teacher.id, name: 'G', days: ['Dush'], startTime: '09:00', endTime: '10:00' },
    });
  };

  it("bir vaqtda kelgan to'lovlar balansni to'g'ri oshiradi", async () => {
    const s = await student();
    await Promise.all(
      Array.from({ length: 8 }, () =>
        db.$transaction(async (tx: any) => {
          await tx.payment.create({ data: { studentId: s.id, amount: 1000.5, paymentMethod: 'cash' } });
          await tx.student.update({ where: { id: s.id }, data: { balance: { increment: 1000.5 } } });
        }),
      ),
    );
    expect(Number((await db.student.findUnique({ where: { id: s.id } })).balance)).toBe(8004);
    expect(await db.payment.count({ where: { studentId: s.id } })).toBe(8);
    // Bitta o'quvchiga 8 ta to'lov bir lahzada: kutubxona to'qnashuvda 1+ soniya tasodifiy kutib qayta urinadi (o'lchangan: 3–7 s)
  }, 30_000);

  it('tranzaksiya xato bilan tugasa hech narsa yozilmaydi', async () => {
    const s = await student();
    const pay = db.payment.create({ data: { studentId: s.id, amount: 1, paymentMethod: 'cash' } });
    await expect(db.$transaction([pay, db.student.delete({ where: { id: 'yoq' } })])).rejects.toMatchObject({ code: 'P2025' });
    expect(await db.payment.count({ where: { studentId: s.id } })).toBe(0);
  });

  it("bir xil telefon bilan bir vaqtda faqat bitta hisob ochiladi, o'chirilgach raqam bo'shaydi", async () => {
    const phone = randomUUID().slice(0, 20);
    const res = await Promise.allSettled([user(phone), user(phone), user(phone)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((res.find((r) => r.status === 'rejected') as any).reason.code).toBe('P2002');
    await db.user.delete({ where: { phone } });
    await expect(user(phone)).resolves.toMatchObject({ phone });
  });

  it("bog'langan yozuvlar: Restrict to'sadi, Cascade birga o'chiradi", async () => {
    const g = await group();
    const s = await student();
    await db.groupStudent.create({ data: { groupId: g.id, studentId: s.id } });
    await db.payment.create({ data: { studentId: s.id, amount: 1, paymentMethod: 'cash' } });
    await expect(db.course.delete({ where: { id: g.courseId } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(db.student.delete({ where: { id: s.id } })).rejects.toMatchObject({ code: 'P2003' });
    await db.payment.deleteMany({ where: { studentId: s.id } });
    await db.student.delete({ where: { id: s.id } });
    expect(await db.groupStudent.findMany({ where: { groupId: g.id } })).toEqual([]);
    await expect(db.payment.create({ data: { studentId: s.id, amount: 1, paymentMethod: 'cash' } })).rejects.toMatchObject({ code: 'P2003' });
  });

  it("birinchi kelgan kun davomat o'zgarganda, o'chirilganda ham to'g'ri qoladi", async () => {
    const g = await group();
    const s = await student();
    const key = (d: string) => ({ groupId: g.id, studentId: s.id, date: new Date(d) });
    const mark = (d: string, status: string) =>
      db.attendance.upsert({ where: { groupId_studentId_date: key(d) }, update: { status }, create: { ...key(d), status } });
    const first = async () => {
      const [r] = await db.attendance.groupBy({
        by: ['groupId', 'studentId'],
        where: { groupId: { in: [g.id] }, status: { not: 'absent' } },
        _min: { date: true },
      });
      return r?._min.date.toISOString().slice(0, 10);
    };
    await mark('2026-12-10', 'present');
    await mark('2026-12-05', 'late');
    expect(await first()).toBe('2026-12-05');
    await mark('2026-12-05', 'absent');
    expect(await first()).toBe('2026-12-10');
    await mark('2026-12-01', 'absent');
    expect(await first()).toBe('2026-12-10');
    await db.attendance.deleteMany({ where: { groupId: g.id, studentId: s.id, date: { gte: new Date('2026-12-06') } } });
    expect(await first()).toBeUndefined();
    expect(await db.attendance.count({ where: { studentId: s.id } })).toBe(2);
  });

  it('maxfiy maydonlar Firestore ichida shifrlangan, ilovada ochiq', async () => {
    const s = await student({ passport: 'AA1234567' });
    await db.studentBackup.upsert({
      where: { studentId: s.id },
      create: { studentId: s.id, centerId: center.id, data: { passport: 'AA1234567' } },
      update: {},
    });
    const raw = (await db.firestore.doc(`students/${s.id}`).get()).data();
    const backup = (await db.firestore.doc(`student_backups/${s.id}`).get()).data();
    expect(raw.passport).toMatch(/^enc:v1:/);
    expect(backup.data).not.toContain('AA1234567');
    expect((await db.student.findUnique({ where: { id: s.id } })).passport).toBe('AA1234567');
    expect((await db.studentBackup.findMany({ where: { centerId: center.id } }))[0].data.passport).toBe('AA1234567');
  });

  it("30 tadan ko'p ID bo'yicha qidirish va shartli sahifalash", async () => {
    const all = await Promise.all(Array.from({ length: 45 }, (_, i) => student({ fullName: `S${i}`, coins: i })));
    const got = await db.student.findMany({ where: { id: { in: all.map((s) => s.id) } }, orderBy: { coins: 'desc' }, take: 3 });
    expect(got.map((s: any) => s.coins)).toEqual([44, 43, 42]);
    const page = await db.student.findMany({ where: { coins: { gte: 40 }, phone: null }, orderBy: { createdAt: 'desc' }, take: 5 });
    expect(page).toHaveLength(5);
    expect(page.every((s: any) => s.coins >= 40)).toBe(true);
  });

  it("takroriy o'qish keshdan olinadi, boshqa nusxadagi yozuv esa darhol ko'rinadi", async () => {
    const other: any = new FirestoreClient(openFirestore());
    const s = await student({ fullName: 'Eski' });
    const list = () => db.student.findMany({ where: { centerId: center.id } });
    expect(await list()).toHaveLength(1);
    const spy = jest.spyOn(Query.prototype, 'get');
    (await list())[0].fullName = "chaqiruvchi o'zgartirdi";
    expect((await list())[0].fullName).toBe('Eski');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    await other.student.update({ where: { id: s.id }, data: { fullName: 'Yangi' } });
    expect((await list())[0].fullName).toBe('Yangi');
    expect((await db.student.findUnique({ where: { id: s.id } })).fullName).toBe('Yangi');
    await other.student.delete({ where: { id: s.id } });
    expect(await list()).toEqual([]);
  });

  describe("PostgreSQL'dan ko'chirish", () => {
    const wipe = () =>
      fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-eduyuz/databases/(default)/documents`, { method: 'DELETE' });
    beforeEach(wipe);

    /** Bitta markazli eski baza (PrismaClient o'rnida) */
    const oldDb = async () => {
      const source: any = new FirestoreClient(openFirestore());
      center = await source.center.create({ data: { name: 'M', phone: '1' } });
      const s = await student({ passport: 'AA1' });
      const g = await group();
      await source.attendance.create({ data: { groupId: g.id, studentId: s.id, date: new Date('2026-02-02'), status: 'absent' } });
      await source.attendance.create({ data: { groupId: g.id, studentId: s.id, date: new Date('2026-02-04'), status: 'present' } });
      const tables: Record<string, any[]> = {};
      for (const m of MODELS.values()) {
        const docs = (await source.firestore.collection(m.collection).get()).docs;
        const name = m.name[0].toLowerCase() + m.name.slice(1);
        const rows = docs.map((d: any) => decodeRow(m, d.data()));
        tables[name] = name === 'attendance' ? rows.map((r: any) => ({ ...r, id: randomUUID() })) : rows;
      }
      await wipe();
      const pg: any = Object.fromEntries(Object.entries(tables).map(([k, rows]) => [k, { findMany: async () => rows.map((r) => ({ ...r })) }]));
      const columns = Prisma.dmmf.datamodel.models.flatMap((m) => m.fields.map((f) => ({ t: m.dbName, c: f.dbName || f.name })));
      pg.$queryRaw = async () => columns.filter((x) => x.c !== 'logo_url');
      return { pg, s, g };
    };

    it("hamma yozuv, yagona telefonlar va birinchi kelgan kun ko'chadi; qayta ishga tushirish xavfsiz", async () => {
      const { pg, s, g } = await oldDb();
      const store = openFirestore();
      const r = await copyToFirestore(pg, store, () => {});
      expect(r.written).toBe(r.total);
      expect((await copyToFirestore(pg, store, () => {})).written).toBe(0);
      const fresh: any = new FirestoreClient(openFirestore());
      expect(isEncrypted((await store.doc(`students/${s.id}`).get()).get('passport'))).toBe(true);
      expect((await fresh.student.findUnique({ where: { id: s.id } })).passport).toBe('AA1');
      const first = await fresh.attendance.groupBy({
        by: ['groupId', 'studentId'],
        where: { groupId: { in: [g.id] }, status: { not: 'absent' } },
        _min: { date: true },
      });
      expect(first[0]._min.date).toEqual(new Date('2026-02-04'));
      const phone = (await fresh.user.findFirst({})).phone;
      await expect(user(phone)).rejects.toMatchObject({ code: 'P2002' });
    });

    it("yangi baza allaqachon ishlatilgan bo'lsa, hech narsa yozmay to'xtaydi", async () => {
      const { pg } = await oldDb();
      const store = openFirestore();
      await store.doc('centers/begona').set({ name: 'X' });
      await expect(copyToFirestore(pg, store, () => {})).rejects.toThrow("bo'sh emas");
      expect((await store.collection('users').get()).size).toBe(0);
    });
  });
});
