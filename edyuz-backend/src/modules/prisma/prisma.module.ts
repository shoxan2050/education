import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { FirestoreClient } from '../firestore/client';
import { isFirebaseConfigured, openFirestore } from '../firestore/firebase';
import { AccessService } from '../../common/access/access.service';
import { PortalAccessService } from '../../common/portal/portal-access.service';

// Firebase kaliti berilgan bo'lsa ma'lumot Firestore'da, aks holda avvalgidek PostgreSQL'da (DATABASE_URL) turadi.
// Ikkalasi bir xil ko'rinishda ishlaydi, shuning uchun servislar qaysi baza ekanini bilishi shart emas.
export function createDatabase(): PrismaService {
  if (isFirebaseConfigured()) return new FirestoreClient(openFirestore()) as unknown as PrismaService;
  if (!process.env.DATABASE_URL) {
    throw new Error("Baza sozlanmagan: FIREBASE_SERVICE_ACCOUNT (Firebase) yoki DATABASE_URL (PostgreSQL) ni bering");
  }
  return new PrismaService();
}

@Global()
@Module({
  providers: [{ provide: PrismaService, useFactory: createDatabase }, AccessService, PortalAccessService],
  exports: [PrismaService, AccessService, PortalAccessService],
})
export class PrismaModule {}
