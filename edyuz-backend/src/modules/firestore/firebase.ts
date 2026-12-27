import { Firestore } from '@google-cloud/firestore';

interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

/**
 * Firebase kaliti faqat muhit o'zgaruvchilaridan (Netlify → Environment variables) olinadi:
 *   FIREBASE_SERVICE_ACCOUNT: Firebase'dan yuklab olingan JSON faylning butun matni (yoki uning base64 ko'rinishi)
 *   yoki alohida: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
 * Xato xabarlarida kalit qiymati hech qachon ko'rsatilmaydi.
 */
export function readServiceAccount(env: NodeJS.ProcessEnv = process.env): ServiceAccount | null {
  const raw = env.FIREBASE_SERVICE_ACCOUNT?.trim();
  let projectId = env.FIREBASE_PROJECT_ID?.trim();
  let clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim();
  let privateKey = env.FIREBASE_PRIVATE_KEY?.trim().replace(/^"|"$/g, '');
  if (raw) {
    let json: any;
    try {
      json = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    } catch {
      throw new Error("FIREBASE_SERVICE_ACCOUNT noto'g'ri: Firebase'dan yuklangan JSON faylning butun matnini qo'ying");
    }
    projectId = json.project_id;
    clientEmail = json.client_email;
    privateKey = json.private_key;
  }
  if (!projectId && !clientEmail && !privateKey) return null;
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("Firebase kaliti to'liq emas: FIREBASE_SERVICE_ACCOUNT (yoki PROJECT_ID, CLIENT_EMAIL va PRIVATE_KEY) kerak");
  }
  return { projectId, clientEmail, privateKey: privateKey.replace(/\\n/g, '\n') };
}

export function isFirebaseConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(
    env.FIRESTORE_EMULATOR_HOST ||
    env.FIREBASE_SERVICE_ACCOUNT?.trim() ||
    env.FIREBASE_PROJECT_ID?.trim() ||
    env.FIREBASE_PRIVATE_KEY?.trim()
  );
}

export function openFirestore(): Firestore {
  const key = readServiceAccount();
  // Kalitsiz faqat mahalliy emulyator (FIRESTORE_EMULATOR_HOST) bilan ishlaydi
  if (!key) return new Firestore({ projectId: 'demo-eduyuz' });
  return new Firestore({
    projectId: key.projectId,
    credentials: { client_email: key.clientEmail, private_key: key.privateKey },
    // Serverless funksiyada gRPC ulanishini ochmaydi: "sovuq" ishga tushish tezroq bo'ladi
    preferRest: true,
  });
}
