/**
 * Server qayerda ishlayotgani: doimiy (Render, Docker, kompyuter) yoki serverless (Vercel, Netlify).
 * Serverless'da jarayon so'rovlar orasida to'xtatiladi: polling ishlamaydi, fon ishi esa javobdan keyin uzilib qolishi mumkin.
 * EDUYUZ_NETLIFY_* qiymatlarini netlify/functions/api.js har ishga tushishda o'zi qo'yadi (qo'lda kiritilmaydi).
 */
export const isServerless = () => !!(process.env.VERCEL || process.env.EDUYUZ_NETLIFY_CONTEXT);

/** Sinov (preview) nusxalari Telegram botni asosiy saytdan tortib olmasligi kerak */
export const isPreviewDeploy = () =>
  process.env.EDUYUZ_NETLIFY_CONTEXT
    ? process.env.EDUYUZ_NETLIFY_CONTEXT !== 'production'
    : !!process.env.VERCEL && process.env.VERCEL_ENV !== 'production';

/** Netlify'da sayt va server bitta manzilda turadi; boshqa joyda null */
export const netlifySiteUrl = (): string | null => process.env.EDUYUZ_NETLIFY_URL?.trim().replace(/\/+$/, '') || null;

/** Serverning tashqi manzili (Telegram webhook uchun) */
export function serverUrl(): string | null {
  const render = process.env.RENDER_EXTERNAL_URL?.trim().replace(/\/+$/, '');
  if (render) return render;
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return vercel ? `https://${vercel}` : netlifySiteUrl();
}

const pending = new Set<Promise<unknown>>();

/** Javobni kutdirmaydigan fon ishi. Netlify funksiyasi uni tugaguncha tirik ushlab turadi (settleBackground). */
export function runInBackground(job: Promise<unknown>): void {
  const p = job.catch(() => {}).finally(() => pending.delete(p));
  pending.add(p);
}

export const settleBackground = () => Promise.all([...pending]);
