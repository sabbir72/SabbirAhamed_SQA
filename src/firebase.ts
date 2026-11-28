/**
 * -----------------------------------------
 * Project     : Sabbir Ahamed SQA Portfolio
 * Module      : Firebase Google Authentication Client
 * Description : Initializes Firebase Auth exclusively for verified owner Google Sign-In
 *               (sabbircse72@gmail.com) to authorize PostgreSQL database writes.
 * Author      : Sabbir Ahamed
 * -----------------------------------------
 */

import { initializeApp } from 'firebase/app';
import {
  Auth,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  initializeAuth,
  inMemoryPersistence,
  signOut,
  User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

export const TOKEN_SAFETY_BUFFER_MS = 6 * 60 * 1000;

export const PRIMARY_OWNER_EMAIL = 'sabbircse72@gmail.com';
export const PROJECT_OWNER_EMAIL = 'sabbir.altersense@gmail.com';
export const OWNER_ADMIN_EMAILS: readonly string[] = [
  'sabbircse72@gmail.com',
  'sabbir.altersense@gmail.com',
];

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

interface InternalStsUser {
  stsTokenManager?: {
    accessToken?: string;
    expirationTime?: number;
  };
}

function cleanStorageBucket(storage: Storage, now: number, forceClearAll: boolean): void {
  const keysToDelete: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith('firebase:')) continue;

    if (forceClearAll) {
      keysToDelete.push(key);
      continue;
    }

    if (key.startsWith('firebase:authUser:')) {
      const raw = storage.getItem(key);
      if (!raw) {
        keysToDelete.push(key);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as InternalStsUser;
        const exp = Number(parsed?.stsTokenManager?.expirationTime || 0);
        const token = parsed?.stsTokenManager?.accessToken;
        if (!token || !exp || exp - now <= TOKEN_SAFETY_BUFFER_MS) {
          keysToDelete.push(key);
        }
      } catch {
        keysToDelete.push(key);
      }
    }
  }
  for (const key of keysToDelete) {
    storage.removeItem(key);
  }
}

export function purgeStaleFirebaseAuthStorage(forceClearAll = false): void {
  if (typeof window === 'undefined') return;
  const now = Date.now();
  try {
    cleanStorageBucket(window.localStorage, now, forceClearAll);
  } catch {
    // ignore
  }
  try {
    cleanStorageBucket(window.sessionStorage, now, forceClearAll);
  } catch {
    // ignore
  }
  if (forceClearAll) {
    try {
      if (typeof window.indexedDB !== 'undefined') {
        window.indexedDB.deleteDatabase('firebaseLocalStorageDb');
      }
    } catch {
      // ignore
    }
  }
}

purgeStaleFirebaseAuthStorage(false);

const app = initializeApp(firebaseConfig);

export const firestoreDb: Firestore = getFirestore(
  app,
  firebaseConfig.firestoreDatabaseId
);

function createMobileReadyAuth(): Auth {
  if (typeof window === 'undefined') {
    return getAuth(app);
  }
  try {
    return initializeAuth(app, {
      persistence: [browserLocalPersistence, browserSessionPersistence, inMemoryPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    return getAuth(app);
  }
}

export const auth = createMobileReadyAuth();
export { browserPopupRedirectResolver };

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  if (typeof window === 'undefined') return;
  try {
    await getDocFromServer(doc(firestoreDb, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export function getPreferredOwnerEmail(): string {
  return PRIMARY_OWNER_EMAIL;
}

export function setPreferredOwnerEmail(): string {
  return PRIMARY_OWNER_EMAIL;
}

export function createOwnerGoogleProvider(_forceAccountSelect = false): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({
    prompt: 'select_account',
  });
  return provider;
}

export const googleProvider = createOwnerGoogleProvider();

export function getOwnerTokenExpiryMs(user: User | null | undefined): number {
  if (!user) return 0;
  const internal = user as unknown as InternalStsUser;
  const exp = Number(internal?.stsTokenManager?.expirationTime || 0);
  return Number.isFinite(exp) ? exp : 0;
}

export function hasFreshOwnerAuthToken(user: User | null | undefined): boolean {
  if (!user) return false;
  const internal = user as unknown as InternalStsUser;
  if (!internal?.stsTokenManager?.accessToken) return false;
  const exp = getOwnerTokenExpiryMs(user);
  return exp > Date.now() + TOKEN_SAFETY_BUFFER_MS;
}

export function isVerifiedFirebaseOwner(user: User | null | undefined): boolean {
  if (!user || !user.email || !user.emailVerified) return false;
  return OWNER_ADMIN_EMAILS.includes(user.email.trim().toLowerCase());
}

export async function getOwnerIdToken(forceRefresh = false): Promise<string | null> {
  const user = auth.currentUser;
  if (!user || !isVerifiedFirebaseOwner(user)) {
    return null;
  }
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

export function isTokenServiceDisabledError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const combined = `${code} ${msg}`.toLowerCase();
  return (
    combined.includes('token-service-api') ||
    combined.includes('securetoken.googleapis.com') ||
    combined.includes('fetching auth token failed')
  );
}

export async function purgeExpiredRuntimeAuthSession(): Promise<void> {
  purgeStaleFirebaseAuthStorage(true);
  try {
    await signOut(auth);
  } catch {
    // ignore
  }
}
