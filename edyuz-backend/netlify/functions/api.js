// Butun backend (NestJS) bitta Netlify funksiyasida: https://<sayt>/api/v1/...
// Nest bir marta ishga tushadi va keyingi so'rovlarda qayta ishlatiladi. So'rov funksiya ichidagi mahalliy
// serverga uzatiladi, shuning uchun webhook imzolari (rawBody) va barcha middleware odatdagidek ishlaydi.
// Fayl ataylab .js: .mjs bo'lsa Netlify node_modules paketlarini funksiyaga qo'shmay qoldiradi.
import http from 'node:http';
import { createApp } from '../../dist/src/app.factory';
import { settleBackground } from '../../dist/src/common/runtime';

let portPromise;

function start(context) {
  portPromise ??= (async () => {
    process.env.EDUYUZ_NETLIFY_CONTEXT = context.deploy?.context || 'production';
    process.env.EDUYUZ_NETLIFY_URL = process.env.URL || context.site?.url || '';
    const app = await createApp();
    await app.listen(0, '127.0.0.1');
    return app.getHttpServer().address().port;
  })().catch((err) => {
    portPromise = undefined; // keyingi so'rovda qayta urinib ko'radi
    throw err;
  });
  return portPromise;
}

const HOP_BY_HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length', 'expect'];

export default async (req, context) => {
  let port;
  try {
    port = await start(context);
  } catch (err) {
    console.error('Server ishga tushmadi:', err?.message);
    return Response.json({ success: false, statusCode: 503, error: 'Server sozlanmagan yoki ishga tushmadi' }, { status: 503 });
  }
  const url = new URL(req.url);
  // Yangi bazada birinchi kirish: superadmin hisobi fonda yaratilayotgan bo'lsa, tugashini kutamiz (aks holda "parol xato" chiqadi)
  if (url.pathname.endsWith('/auth/login')) await settleBackground();
  const body = req.body ? Buffer.from(await req.arrayBuffer()) : null;
  const headers = Object.fromEntries([...req.headers].filter(([k]) => !HOP_BY_HOP.includes(k)));
  // Mijoz IP si Netlify'dan olinadi: so'rov chegarasi (throttler) shu bo'yicha ishlaydi, uni sarlavha bilan soxtalashtirib bo'lmaydi
  headers['x-forwarded-for'] = context.ip || '0.0.0.0';
  if (body) headers['content-length'] = String(body.length);

  const res = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: req.method, path: url.pathname + url.search, headers }, (m) => {
      const chunks = [];
      m.on('data', (c) => chunks.push(c));
      m.on('end', () => resolve({ status: m.statusCode, headers: m.headers, body: Buffer.concat(chunks) }));
      m.on('error', reject);
    });
    r.on('error', reject);
    r.end(body);
  });

  context.waitUntil?.(settleBackground());
  const out = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (!HOP_BY_HOP.includes(k)) for (const x of [v].flat()) out.append(k, x);
  }
  const empty = req.method === 'HEAD' || [204, 205, 304].includes(res.status);
  return new Response(empty ? null : res.body, { status: res.status, headers: out });
};

export const config = { path: ['/api/v1', '/api/v1/*'] };
