// To'lov kartasi raqami bilan ishlash uchun umumiy yordamchilar

/** Faqat raqamlar, 16 tagacha, 4 tadan ajratib: "0000 1111 2222 3333" */
export function formatCardNumber(value: string): string {
  return value
    .replace(/\D/g, '')
    .slice(0, 16)
    .replace(/(\d{4})(?=\d)/g, '$1 ');
}

/** Bo'sh (karta yo'q) yoki to'liq 16 ta raqam */
export function isCardNumberValid(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return digits.length === 0 || digits.length === 16;
}
