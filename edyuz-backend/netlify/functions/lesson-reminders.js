// Avtomatik eslatmalar (avval Supabase cron chaqirardi): Toshkent 09:00 va 12:00 da "Bugun dars bor",
// 10:00 da to'lov muddati. Takroriy chaqiruv xavfsiz: har xabar bir marta ketadi. Jadval UTC da (Toshkent = UTC+5).
export default async () => {
  const res = await fetch(`${process.env.URL}/api/v1/groups/cron/lesson-start`, { method: 'POST' });
  console.log(`Eslatmalar: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
};

export const config = { schedule: '0,5,10 4,5,7 * * *' };
