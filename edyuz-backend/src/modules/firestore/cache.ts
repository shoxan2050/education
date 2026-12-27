import { randomUUID } from 'crypto';
import { DocumentSnapshot, Firestore, WriteBatch, Transaction } from '@google-cloud/firestore';

const VERSIONS = '_versions';
/** Bitta nusxa xotirasida saqlanadigan hujjatlar soni (oshsa, kesh tozalanadi) */
const MAX_DOCS = 20_000;
/** Firebase konsolida qo'lda qilingan o'zgarish versiyani yangilamaydi, shuning uchun kesh ko'pi bilan shuncha yashaydi */
const MAX_AGE = 5 * 60_000;

/** Bitta kolleksiyaning ma'lum versiyadagi o'qilgan natijalari */
export class Bucket {
  readonly queries = new Map<string, Promise<DocumentSnapshot[]>>();
  readonly docs = new Map<string, DocumentSnapshot>();
  readonly bornAt = Date.now();
  constructor(readonly version: string | null) {}

  /** Bir xil so'rov bir marta yuboriladi; xato bo'lsa natija saqlanmaydi */
  query(key: string, load: () => Promise<DocumentSnapshot[]>): Promise<DocumentSnapshot[]> {
    let hit = this.queries.get(key);
    if (!hit) {
      hit = load();
      this.queries.set(key, hit);
      hit.then(
        (docs) => docs.forEach((d) => this.docs.set(d.id, d)),
        () => this.queries.delete(key),
      );
    }
    return hit;
  }
}

/**
 * Firestore har o'qilgan hujjat uchun hisoblaydi (bepul tarifda kuniga 50 000 ta), sahifalar esa butun ro'yxatni so'raydi.
 * Shuning uchun natijalar xotirada saqlanadi, lekin eskirgan ma'lumot berilmaydi: har yozuv shu kolleksiyaning
 * versiyasini o'sha tranzaksiyada almashtiradi, har o'qish esa avval versiyani (1 ta o'qish) tekshiradi.
 * Versiya so'rovdan OLDIN o'qiladi: oradagi yozuv keyingi o'qishda versiya farqi bo'lib ko'rinadi.
 */
export class ReadCache {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly db: Firestore) {}

  async open(collection: string): Promise<Bucket> {
    const s = await this.db.collection(VERSIONS).doc(collection).get();
    const version: string | null = s.exists ? s.get('v') : null;
    let b = this.buckets.get(collection);
    if (!b || b.version !== version || Date.now() - b.bornAt > MAX_AGE) {
      let docs = 0;
      for (const x of this.buckets.values()) docs += x.docs.size;
      if (docs > MAX_DOCS) this.buckets.clear();
      b = new Bucket(version);
      this.buckets.set(collection, b);
    }
    return b;
  }
}

/** Kolleksiya o'zgarganini boshqa nusxalarga bildiradi (o'zgarish bilan bitta tranzaksiyada) */
export function bumpVersion(db: Firestore, to: Transaction | WriteBatch, collection: string) {
  (to as WriteBatch).set(db.collection(VERSIONS).doc(collection), { v: randomUUID() });
}
