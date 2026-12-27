import { ValidationPipe } from '@nestjs/common';
import { UpdateCenterDto } from './update-center.dto';

// app.factory.ts dagi sozlamalar bilan bir xil
const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
});
const parse = (body: any) => pipe.transform(body, { type: 'body', metatype: UpdateCenterDto });

// Haqiqiy karta raqami emas
const FAKE_CARD = '0000111122223333';

describe("UpdateCenterDto — markazning to'lov kartasi", () => {
  it("bo'sh joyli raqamni 16 ta raqamga keltiradi", async () => {
    const dto = await parse({ paymentCardNumber: '0000 1111 2222 3333', paymentCardHolder: '  Test Markaz ' });
    expect(dto).toEqual({ paymentCardNumber: FAKE_CARD, paymentCardHolder: 'Test Markaz' });
  });

  it.each(['1234', '00001111222233334', '0000 1111 2222 333a'])("noto'g'ri raqamni rad etadi: %s", async (value) => {
    await expect(parse({ paymentCardNumber: value })).rejects.toMatchObject({ status: 400 });
  });

  it.each([null, '', '   '])("bo'sh qiymat kartani o'chiradi: %p", async (value) => {
    const dto = await parse({ paymentCardNumber: value, paymentCardHolder: value });
    expect(dto).toEqual({ paymentCardNumber: null, paymentCardHolder: null });
  });

  it('karta yuborilmasa unga tegmaydi', async () => {
    const dto = await parse({ name: 'Yangi nom' });
    expect(dto.paymentCardNumber).toBeUndefined();
    expect(dto.paymentCardHolder).toBeUndefined();
  });
});
