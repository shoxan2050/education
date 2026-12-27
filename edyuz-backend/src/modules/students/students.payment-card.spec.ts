import { StudentsService } from './students.service';

// Portal har bir o'quvchiga faqat o'z markazining to'lov kartasini ko'rsatishi kerak
describe("StudentsService.findOnePublic — markaz to'lov kartasi", () => {
  const centers: any = {
    c1: { id: 'c1', name: 'Birinchi', phone: '1', paymentCardNumber: '0000111122223333', paymentCardHolder: 'Birinchi MCHJ' },
    c2: { id: 'c2', name: 'Ikkinchi', phone: '2', paymentCardNumber: null, paymentCardHolder: null },
  };
  const students: any = {
    s1: { id: 's1', fullName: 'A', centerId: 'c1' },
    s2: { id: 's2', fullName: 'B', centerId: 'c2' },
  };
  // Prisma kabi: center faqat so'ralgan maydonlari bilan qaytadi
  const prisma: any = {
    student: {
      findUnique: async ({ where, include }: any) => {
        const row = students[where.id];
        const select = include?.center?.select;
        if (!select) return { ...row };
        const center = centers[row.centerId];
        return { ...row, center: Object.fromEntries(Object.keys(select).map((k) => [k, center[k]])) };
      },
    },
  };
  const svc = new StudentsService(prisma);

  it("o'quvchining o'z markazi kartasini qaytaradi, markazning boshqa ma'lumotlarisiz", async () => {
    const st = await svc.findOnePublic('s1');
    expect(st.center).toEqual({
      name: 'Birinchi',
      paymentCardNumber: '0000111122223333',
      paymentCardHolder: 'Birinchi MCHJ',
    });
  });

  it("markaz karta kiritmagan bo'lsa bo'sh qaytaradi (boshqa markaznikini emas)", async () => {
    const st = await svc.findOnePublic('s2');
    expect(st.center).toEqual({ name: 'Ikkinchi', paymentCardNumber: null, paymentCardHolder: null });
  });
});
