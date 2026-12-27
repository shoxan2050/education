import { readFileSync } from 'fs';
import { join } from 'path';
import { encodeRow, decodeRow } from './codec';
import { isFirebaseConfigured, readServiceAccount } from './firebase';
import { compoundDocId, DATE_ONLY_FIELDS, modelInfo } from './schema';
import { matches, pushdown } from './where';

const noRel = () => false;

describe('Firestore: sxema', () => {
  it("@db.Date ustunlari ro'yxati schema.prisma bilan mos", () => {
    const found: string[] = [];
    let model = '';
    for (const line of readFileSync(join(__dirname, '../../../prisma/schema.prisma'), 'utf8').split('\n')) {
      model = /^model (\w+)/.exec(line)?.[1] ?? model;
      if (/@db\.Date\b/.test(line)) found.push(`${model}.${line.trim().split(/\s+/)[0]}`);
    }
    expect(found.sort()).toEqual([...DATE_ONLY_FIELDS].sort());
  });

  it("tarkibiy kalitdan doim bir xil hujjat ID si chiqadi (kun ichidagi soat ta'sir qilmaydi)", () => {
    const m = modelInfo('Attendance');
    const key = { groupId: 'g', studentId: 's' };
    const a = compoundDocId(m, { ...key, date: new Date('2026-12-27T00:00:00Z') });
    expect(compoundDocId(m, { ...key, date: new Date('2026-12-27T09:30:00Z') })).toBe(a);
    expect(compoundDocId(m, { ...key, date: new Date('2026-12-28T00:00:00Z') })).not.toBe(a);
  });

  it("yozib-o'qilganda turlar saqlanadi (Decimal, BigInt, Json)", () => {
    const m = modelInfo('Student');
    const row: any = Object.fromEntries([...m.fields.keys()].map((k) => [k, null]));
    Object.assign(row, { id: 's', balance: '100.25', parentChatId: 123456789012n, createdAt: new Date(1000) });
    const back = decodeRow(m, encodeRow(m, row));
    expect(back.balance.toString()).toBe('100.25');
    expect(back.parentChatId).toBe(123456789012n);
    expect(back.createdAt).toEqual(new Date(1000));
  });
});

describe('Firestore: shartlar SQL kabi ishlaydi', () => {
  const m = modelInfo('Student');
  const row: any = { fullName: 'Ali Valiyev', phone: null, status: 'active', balance: -5 };
  const ok = (where: any) => matches(m, row, where, noRel);

  it('NULL faqat equals: null ga mos keladi', () => {
    expect(ok({ phone: null })).toBe(true);
    expect(ok({ phone: { not: '1' } })).toBe(false);
    expect(ok({ phone: { contains: '9' } })).toBe(false);
    expect(ok({ phone: { not: null } })).toBe(false);
  });

  it('OR, NOT, katta-kichik harf va son taqqoslash', () => {
    expect(ok({ OR: [{ phone: { contains: '1' } }, { fullName: { contains: 'VALI', mode: 'insensitive' } }] })).toBe(true);
    expect(ok({ NOT: { status: 'active' } })).toBe(false);
    expect(ok({ balance: { lt: 0 } })).toBe(true);
    expect(ok({ phone: undefined })).toBe(true);
  });

  it("noma'lum maydon va operator jim o'tkazib yuborilmaydi", () => {
    expect(() => ok({ yoq: 1 })).toThrow();
    expect(() => ok({ fullName: { search: 'x' } })).toThrow();
  });

  it("sana oralig'i kunlar ro'yxatiga, to'lov sanasi oylarga aylanadi", () => {
    const [group, days] = pushdown(modelInfo('Attendance'), {
      groupId: 'g',
      date: { gte: new Date('2026-12-01'), lt: new Date('2027-01-01') },
    });
    expect(group.values).toEqual(['g']);
    expect(days.values).toHaveLength(31);
    const [months] = pushdown(modelInfo('Payment'), { paidAt: { gte: new Date('2026-11-20'), lt: new Date('2027-01-05') } });
    expect(months.values).toEqual(['2026-11', '2026-12', '2027-01']);
  });
});

describe('Firebase kaliti', () => {
  const json = JSON.stringify({ project_id: 'p', client_email: 'e@p', private_key: 'A\\nB' });
  const want = { projectId: 'p', clientEmail: 'e@p', privateKey: 'A\nB' };

  it("JSON, base64 va alohida o'zgaruvchilar qabul qilinadi", () => {
    expect(readServiceAccount({ FIREBASE_SERVICE_ACCOUNT: json })).toEqual(want);
    expect(readServiceAccount({ FIREBASE_SERVICE_ACCOUNT: Buffer.from(json).toString('base64') })).toEqual(want);
    expect(
      readServiceAccount({ FIREBASE_PROJECT_ID: 'p', FIREBASE_CLIENT_EMAIL: 'e@p', FIREBASE_PRIVATE_KEY: '"A\\nB"' }),
    ).toEqual(want);
  });

  it("noto'g'ri kalit aniq xato beradi va qiymatni oshkor qilmaydi", () => {
    expect(() => readServiceAccount({ FIREBASE_SERVICE_ACCOUNT: '{maxfiy' })).toThrow(/FIREBASE_SERVICE_ACCOUNT/);
    try {
      readServiceAccount({ FIREBASE_SERVICE_ACCOUNT: '{maxfiy' });
    } catch (e: any) {
      expect(e.message).not.toContain('maxfiy');
    }
    expect(() => readServiceAccount({ FIREBASE_PROJECT_ID: 'p' })).toThrow(/to'liq emas/);
    expect(isFirebaseConfigured({ DATABASE_URL: 'x' })).toBe(false);
  });
});
