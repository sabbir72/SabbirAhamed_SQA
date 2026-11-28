/**
 * -----------------------------------------
 * Project     : Sabbir Ahamed SQA Portfolio
 * Module      : PostgreSQL Synchronization Engine
 * Description : Synchronizes Projects, Blogs, Categories, Experiences, Skills,
 *               References, Career Roadmap, Profile, Visiting Card, and Theme
 *               with the PostgreSQL backend API using verified Firebase Auth
 *               for sabbircse72@gmail.com.
 * Author      : Sabbir Ahamed
 * -----------------------------------------
 */

import { onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  browserPopupRedirectResolver,
  createOwnerGoogleProvider,
  firestoreDb,
  getOwnerIdToken,
  getOwnerTokenExpiryMs,
  handleFirestoreError,
  hasFreshOwnerAuthToken,
  isTokenServiceDisabledError,
  isVerifiedFirebaseOwner,
  OperationType,
  PRIMARY_OWNER_EMAIL,
  purgeExpiredRuntimeAuthSession,
  TOKEN_SAFETY_BUFFER_MS,
} from '../firebase';
import type { Project, Experience, Skill, Reference, CareerRoadmapItem } from '../types';
import type { BlogPost } from '../data/blogs';
import {
  clearLocalUnsyncedEdits,
  hasLocalUnsyncedEdits,
  UNSYNCED_EDITS_CHANGED_EVENT,
} from './portfolioStore';
import type { PortfolioData, ProfileData } from './portfolioStore';
import type {
  PrivacySettings,
  TeamMemberCard,
  VisitingCardConfig,
} from './visitingCardStore';
import {
  ADMIN_AUTH_CHANGED_EVENT,
  ADMIN_SESSION_EXPIRED_EVENT,
  clearAdminOAuthGracePeriod,
  getAdminToken,
  hasSignedAdminToken,
  isAdminAuthenticated,
  recordAdminActivity,
  startAdminOAuthGracePeriod,
} from './adminAuth';

export const CLOUD_SYNC_STATUS_EVENT = 'sabbir_cloud_sync_status';
export const CLOUD_AUTO_SCAN_COMPLETED_EVENT = 'sabbir_cloud_auto_scan_completed';

export interface CloudSyncStatus {
  isOwnerConnected: boolean;
  firebaseConnected: boolean;
  ownerEmail: string | null;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  cloudProjectsCount: number;
  cloudBlogsCount: number;
  hasUnsyncedChanges: boolean;
  error: string | null;
}

export interface CloudPortfolioSnapshotPayload {
  meta?: {
    profile?: ProfileData;
    skills?: Skill[];
    references?: Reference[];
    careerRoadmap?: CareerRoadmapItem[];
    blogCategories?: string[];
    deletedProjectIds?: string[];
    deletedExperienceIds?: string[];
    deletedBlogIds?: string[];
    deletedReferenceIds?: string[];
    deletedRoadmapIds?: string[];
    themeId?: string;
    vcardConfig?: Partial<VisitingCardConfig>;
    vcardPrivacy?: Partial<PrivacySettings>;
    vcardTeam?: TeamMemberCard[];
    lastModified?: string;
  };
  projects?: Project[];
  experiences?: Experience[];
  blogs?: BlogPost[];
}

export interface CloudBridgeCallbacks {
  getPortfolioData: () => PortfolioData;
  getBlogs: () => BlogPost[];
  getBlogCategories: () => string[];
  onCloudSnapshot: (snapshot: CloudPortfolioSnapshotPayload) => void;
}

let bridge: CloudBridgeCallbacks | null = null;
let syncInitialized = false;
let isApplyingSnapshot = false;

type FullSyncResult = {
  success: boolean;
  projectsSynced: number;
  blogsSynced: number;
  error?: string;
};

let activeFullSyncPromise: Promise<FullSyncResult> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function enqueueSnapshotWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.catch(() => undefined).then(task);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

let currentStatus: CloudSyncStatus = {
  isOwnerConnected: false,
  firebaseConnected: false,
  ownerEmail: null,
  isSyncing: false,
  lastSyncedAt:
    typeof localStorage !== 'undefined' ? localStorage.getItem('sabbir_cloud_last_synced_at') : null,
  cloudProjectsCount: 0,
  cloudBlogsCount: 0,
  hasUnsyncedChanges: hasLocalUnsyncedEdits(),
  error: null,
};

let latestSnapshot: CloudPortfolioSnapshotPayload | null = null;
let lastServerPullTimestamp = 0;
let activePullPromise: Promise<void> | null = null;

interface FirestoreLiveState {
  metaExists: boolean;
  meta: CloudPortfolioSnapshotPayload['meta'] | null;
  projects: Project[] | null;
  experiences: Experience[] | null;
  blogs: BlogPost[] | null;
}

const firestoreLiveState: FirestoreLiveState = {
  metaExists: false,
  meta: null,
  projects: null,
  experiences: null,
  blogs: null,
};

let unsubMeta: Unsubscribe | null = null;
let unsubProjects: Unsubscribe | null = null;
let unsubExperiences: Unsubscribe | null = null;
let unsubBlogs: Unsubscribe | null = null;
let lastFirestoreOwnerMode: boolean | null = null;

function emitStatus(partial: Partial<CloudSyncStatus>): void {
  const nextFirebase =
    partial.firebaseConnected !== undefined
      ? partial.firebaseConnected
      : currentStatus.firebaseConnected;
  const adminSessionActive = isAdminAuthenticated() && hasSignedAdminToken();
  const nextOwnerConnected =
    partial.isOwnerConnected !== undefined
      ? partial.isOwnerConnected
      : nextFirebase || adminSessionActive;
  const nextOwnerEmail =
    partial.ownerEmail !== undefined
      ? partial.ownerEmail
      : nextOwnerConnected
      ? currentStatus.ownerEmail || PRIMARY_OWNER_EMAIL
      : null;

  currentStatus = {
    ...currentStatus,
    ...partial,
    firebaseConnected: nextFirebase,
    isOwnerConnected: nextOwnerConnected,
    ownerEmail: nextOwnerEmail,
    hasUnsyncedChanges:
      partial.hasUnsyncedChanges !== undefined
        ? partial.hasUnsyncedChanges
        : hasLocalUnsyncedEdits(),
  };

  if (partial.lastSyncedAt) {
    try {
      localStorage.setItem('sabbir_cloud_last_synced_at', partial.lastSyncedAt);
    } catch {
      // ignore
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CLOUD_SYNC_STATUS_EVENT, { detail: currentStatus }));
  }
}

export async function getOwnerRequestHeaders(
  forceRefreshFirebaseToken = false
): Promise<Record<string, string> | null> {
  if (!isAdminAuthenticated()) return null;

  const headers: Record<string, string> = {};
  const adminToken = getAdminToken();
  if (adminToken && adminToken.startsWith('sabbir_sqa_admin_v2_')) {
    headers['x-admin-token'] = adminToken;
  }

  const firebaseToken = await getOwnerIdToken(forceRefreshFirebaseToken);
  if (firebaseToken) {
    headers.Authorization = `Bearer ${firebaseToken}`;
  }

  if (!headers['x-admin-token'] && !headers.Authorization) {
    return null;
  }

  return headers;
}

export function canFirebaseOwnerWrite(): boolean {
  if (!isAdminAuthenticated()) return false;
  if (hasSignedAdminToken()) return true;
  return (
    isVerifiedFirebaseOwner(auth.currentUser) &&
    hasFreshOwnerAuthToken(auth.currentUser)
  );
}

export function canAdminWriteToCloud(): boolean {
  return canFirebaseOwnerWrite();
}

export function getCloudSyncStatus(): CloudSyncStatus {
  return currentStatus;
}

export function isCurrentlyApplyingCloudSnapshot(): boolean {
  return isApplyingSnapshot;
}

export function isMobileBrowserDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /Android|iPhone|iPad|iPod|Mobile|CriOS|FxiOS|SamsungBrowser/i.test(ua) ||
    window.innerWidth <= 768
  );
}

export function isEmbeddedInAppWebView(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /FBAN|FBAV|Instagram|Messenger|WhatsApp|LinkedInApp|Line\/|; wv\)/i.test(ua);
}

export function isTopLevelBrowserWindow(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

function safeStr(val: unknown, maxLen: number, fallback = ''): string {
  const str = typeof val === 'string' ? val : val != null ? String(val) : fallback;
  return str.slice(0, maxLen);
}

function safeNonEmptyStr(val: unknown, maxLen: number, fallback: string): string {
  const trimmed = safeStr(val, maxLen).trim();
  return (trimmed || fallback).slice(0, maxLen);
}

function sanitizeStringArray(arr: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const item of arr) {
    if (out.length >= maxItems) break;
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, maxLen));
    }
  }
  return out;
}

function buildCleanSnapshot(
  portfolio: PortfolioData,
  blogsInput?: BlogPost[],
  categoriesInput?: string[]
): CloudPortfolioSnapshotPayload {
  const blogs = blogsInput ?? portfolio.blogs ?? bridge?.getBlogs() ?? [];
  const categories =
    categoriesInput ?? portfolio.blogCategories ?? bridge?.getBlogCategories() ?? [];

  const deletedProjSet = new Set(portfolio.deletedProjectIds || []);
  const deletedExpSet = new Set(portfolio.deletedExperienceIds || []);
  const deletedBlogSet = new Set(portfolio.deletedBlogIds || []);

  const activeProjects = (portfolio.projects || []).filter((p) => !deletedProjSet.has(p.id));
  const activeExperiences = (portfolio.experiences || []).filter((e) => !deletedExpSet.has(e.id));
  const activeBlogs = blogs.filter((b) => !deletedBlogSet.has(b.id));

  const lastModified = safeNonEmptyStr(portfolio.lastModified, 64, new Date().toISOString());

  return {
    meta: {
      profile: portfolio.profile,
      skills: portfolio.skills,
      references: portfolio.references,
      careerRoadmap: portfolio.careerRoadmap,
      blogCategories: sanitizeStringArray(categories, 100, 120),
      deletedProjectIds: sanitizeStringArray(portfolio.deletedProjectIds, 500, 128),
      deletedExperienceIds: sanitizeStringArray(portfolio.deletedExperienceIds, 500, 128),
      deletedBlogIds: sanitizeStringArray(portfolio.deletedBlogIds, 500, 128),
      deletedReferenceIds: sanitizeStringArray(portfolio.deletedReferenceIds, 500, 128),
      deletedRoadmapIds: sanitizeStringArray(portfolio.deletedRoadmapIds, 500, 128),
      themeId: safeNonEmptyStr(portfolio.themeId, 64, 'cyber-cyan'),
      vcardConfig: portfolio.vcardConfig,
      vcardPrivacy: portfolio.vcardPrivacy,
      vcardTeam: portfolio.vcardTeam,
      lastModified,
    },
    projects: activeProjects,
    experiences: activeExperiences,
    blogs: activeBlogs,
  };
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function toSafeDocId(raw: unknown, fallbackPrefix: string, index: number): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
  return cleaned || `${fallbackPrefix}_${index}`;
}

async function persistSnapshotToFirestore(snapshot: CloudPortfolioSnapshotPayload): Promise<boolean> {
  const ownerUser = auth.currentUser;
  if (!ownerUser || !isVerifiedFirebaseOwner(ownerUser)) {
    return false;
  }

  const ownerId = toSafeDocId(ownerUser.uid, 'owner', 0);
  const meta = snapshot.meta || {};
  const projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
  const experiences = Array.isArray(snapshot.experiences) ? snapshot.experiences : [];
  const blogs = Array.isArray(snapshot.blogs) ? snapshot.blogs : [];

  const metaDocPayload = stripUndefinedDeep({
    profile: (meta.profile && typeof meta.profile === 'object' ? meta.profile : {}) as Record<
      string,
      unknown
    >,
    skills: Array.isArray(meta.skills) ? meta.skills.slice(0, 50) : [],
    references: Array.isArray(meta.references) ? meta.references.slice(0, 30) : [],
    careerRoadmap: Array.isArray(meta.careerRoadmap) ? meta.careerRoadmap.slice(0, 50) : [],
    blogCategories: sanitizeStringArray(meta.blogCategories, 100, 120),
    deletedProjectIds: sanitizeStringArray(meta.deletedProjectIds, 500, 128),
    deletedExperienceIds: sanitizeStringArray(meta.deletedExperienceIds, 500, 128),
    deletedBlogIds: sanitizeStringArray(meta.deletedBlogIds, 500, 128),
    deletedReferenceIds: sanitizeStringArray(meta.deletedReferenceIds, 500, 128),
    deletedRoadmapIds: sanitizeStringArray(meta.deletedRoadmapIds, 500, 128),
    themeId: safeNonEmptyStr(meta.themeId, 64, 'cyber-cyan'),
    vcardConfig: (meta.vcardConfig && typeof meta.vcardConfig === 'object'
      ? meta.vcardConfig
      : {}) as Record<string, unknown>,
    vcardPrivacy: (meta.vcardPrivacy && typeof meta.vcardPrivacy === 'object'
      ? meta.vcardPrivacy
      : {}) as Record<string, unknown>,
    vcardTeam: Array.isArray(meta.vcardTeam) ? meta.vcardTeam.slice(0, 30) : [],
    lastModified: safeNonEmptyStr(meta.lastModified, 64, new Date().toISOString()),
    ownerId,
    updatedAt: serverTimestamp(),
  });

  type BatchOp =
    | { type: 'set'; ref: ReturnType<typeof doc>; data: Record<string, unknown> }
    | { type: 'delete'; ref: ReturnType<typeof doc> };

  const ops: BatchOp[] = [
    {
      type: 'set',
      ref: doc(firestoreDb, 'portfolio_meta', 'main'),
      data: metaDocPayload,
    },
  ];

  let existingProjectSnap;
  let existingExpSnap;
  let existingBlogSnap;
  try {
    [existingProjectSnap, existingExpSnap, existingBlogSnap] = await Promise.all([
      getDocs(collection(firestoreDb, 'portfolio_projects')),
      getDocs(collection(firestoreDb, 'portfolio_experiences')),
      getDocs(collection(firestoreDb, 'portfolio_blogs')),
    ]);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'portfolio_projects');
  }

  const activeProjectIds = new Set<string>();
  projects.forEach((p, idx) => {
    const id = toSafeDocId(p.id, 'proj', idx);
    activeProjectIds.add(id);
    ops.push({
      type: 'set',
      ref: doc(firestoreDb, 'portfolio_projects', id),
      data: stripUndefinedDeep({
        id,
        visibility: 'public',
        orderIndex: idx,
        title: safeNonEmptyStr(p.title, 300, 'Untitled Project'),
        type: safeNonEmptyStr(p.type, 100, 'Automation'),
        description: safeStr(p.description, 5000, ''),
        metrics: Array.isArray(p.metrics) ? p.metrics.slice(0, 30) : [],
        assertions: Array.isArray(p.assertions) ? p.assertions.slice(0, 50) : [],
        logs: Array.isArray(p.logs) ? p.logs.slice(0, 100) : [],
        tags: sanitizeStringArray(p.tags, 40, 80),
        link: safeStr(p.link, 1000, ''),
        image: safeStr(p.image, 600000, ''),
        updatedAtIso: safeStr(p.updatedAt, 64, ''),
        ownerId,
        updatedAt: serverTimestamp(),
      }),
    });
  });

  existingProjectSnap.forEach((docSnap) => {
    if (!activeProjectIds.has(docSnap.id)) {
      ops.push({ type: 'delete', ref: docSnap.ref });
    }
  });

  const activeExpIds = new Set<string>();
  experiences.forEach((e, idx) => {
    const id = toSafeDocId(e.id, 'exp', idx);
    activeExpIds.add(id);
    ops.push({
      type: 'set',
      ref: doc(firestoreDb, 'portfolio_experiences', id),
      data: stripUndefinedDeep({
        id,
        visibility: 'public',
        orderIndex: idx,
        role: safeNonEmptyStr(e.role, 300, 'QA Engineer'),
        company: safeNonEmptyStr(e.company, 300, 'Company'),
        period: safeStr(e.period, 120, ''),
        location: safeStr(e.location, 200, ''),
        highlights: sanitizeStringArray(e.highlights, 50, 1000),
        updatedAtIso: safeStr(e.updatedAt, 64, ''),
        ownerId,
        updatedAt: serverTimestamp(),
      }),
    });
  });

  existingExpSnap.forEach((docSnap) => {
    if (!activeExpIds.has(docSnap.id)) {
      ops.push({ type: 'delete', ref: docSnap.ref });
    }
  });

  const activeBlogIds = new Set<string>();
  blogs.forEach((b, idx) => {
    const id = toSafeDocId(b.id, 'blog', idx);
    activeBlogIds.add(id);
    ops.push({
      type: 'set',
      ref: doc(firestoreDb, 'portfolio_blogs', id),
      data: stripUndefinedDeep({
        id,
        orderIndex: idx,
        title: safeNonEmptyStr(b.title, 400, 'Untitled Post'),
        slug: safeNonEmptyStr(b.slug, 300, id),
        category: safeNonEmptyStr(b.category, 120, 'Software Testing'),
        description: safeStr(b.description, 2000, ''),
        content: safeStr(b.content, 120000, ''),
        coverImage: safeStr(b.coverImage, 600000, ''),
        publishDate: safeStr(b.publishDate, 64, ''),
        readingTime: safeStr(b.readingTime, 64, '5 min read'),
        tags: sanitizeStringArray(b.tags, 40, 80),
        featured: Boolean(b.featured),
        status: b.status === 'Draft' ? 'Draft' : 'Published',
        author: (b.author && typeof b.author === 'object' ? b.author : {}) as Record<
          string,
          unknown
        >,
        updatedAtIso: safeStr(b.updatedAt, 64, ''),
        ownerId,
        updatedAt: serverTimestamp(),
      }),
    });
  });

  existingBlogSnap.forEach((docSnap) => {
    if (!activeBlogIds.has(docSnap.id)) {
      ops.push({ type: 'delete', ref: docSnap.ref });
    }
  });

  try {
    for (let i = 0; i < ops.length; i += 400) {
      const chunk = ops.slice(i, i + 400);
      const batch = writeBatch(firestoreDb);
      for (const op of chunk) {
        if (op.type === 'set') {
          batch.set(op.ref, op.data);
        } else {
          batch.delete(op.ref);
        }
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'portfolio_meta/main');
  }

  return true;
}

async function persistSnapshotToServer(snapshot: CloudPortfolioSnapshotPayload): Promise<boolean> {
  if (typeof window === 'undefined' || isApplyingSnapshot) return false;
  if (!canFirebaseOwnerWrite()) return false;

  const initialHeaders = await getOwnerRequestHeaders(false);
  const canWriteFirestore = isVerifiedFirebaseOwner(auth.currentUser);
  if (!initialHeaders && !canWriteFirestore) return false;

  const sendSaveRequest = async (authHeaders: Record<string, string>) => {
    return fetch('/api/portfolio/snapshot', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({ snapshot }),
    });
  };

  return enqueueSnapshotWrite(async () => {
    let firestoreSaved = false;
    if (canWriteFirestore) {
      firestoreSaved = await persistSnapshotToFirestore(snapshot);
    }

    let serverSaved = false;
    let serverErrorMsg: string | null = null;
    let serverStatus = 0;

    if (initialHeaders) {
      try {
        let res = await sendSaveRequest(initialHeaders);

        if (res.status === 401) {
          const refreshedHeaders = await getOwnerRequestHeaders(true);
          if (refreshedHeaders && refreshedHeaders.Authorization) {
            res = await sendSaveRequest(refreshedHeaders);
          }
        }

        serverStatus = res.status;
        let json: { success?: boolean; error?: string } = {};
        try {
          const text = await res.text();
          if (text) {
            json = JSON.parse(text) as { success?: boolean; error?: string };
          }
        } catch {
          json = {};
        }

        if (res.ok && json.success) {
          serverSaved = true;
        } else if (res.status !== 503) {
          if (res.status === 401) {
            serverErrorMsg =
              json.error ||
              'সেশনের মেয়াদ শেষ হয়েছে (401)। Lock বাটন থেকে আবার Admin Password দিয়ে আনলক করুন।';
          } else if (res.status === 404 && !firestoreSaved) {
            serverErrorMsg =
              json.error ||
              'সার্ভার এন্ডপয়েন্ট (/api/portfolio/snapshot) পাওয়া যায়নি (404)। সার্ভার রিফ্রেশ করে আবার চেষ্টা করুন।';
          } else if (!firestoreSaved) {
            serverErrorMsg = json.error || `Save failed (${res.status}).`;
          }
        } else if (!firestoreSaved) {
          serverErrorMsg =
            'Vercel-এ সরাসরি অটো-সিঙ্ক চালু করতে একবার Google (sabbircse72@gmail.com) কানেক্ট করুন।';
        }
      } catch (err) {
        if (!firestoreSaved) {
          serverErrorMsg = err instanceof Error ? err.message : 'Save failed.';
        }
      }
    }

    if (!firestoreSaved && !serverSaved) {
      throw new Error(serverErrorMsg || `Save failed (${serverStatus || 'network'}).`);
    }

    latestSnapshot = snapshot;
    clearLocalUnsyncedEdits();
    emitStatus({
      isSyncing: false,
      hasUnsyncedChanges: false,
      lastSyncedAt: new Date().toISOString(),
      cloudProjectsCount: snapshot.projects?.length ?? currentStatus.cloudProjectsCount,
      cloudBlogsCount: snapshot.blogs?.length ?? currentStatus.cloudBlogsCount,
      error: null,
    });
    return true;
  });
}

function notifyBridgeSnapshot(): void {
  if (!bridge || !latestSnapshot) return;
  isApplyingSnapshot = true;
  try {
    bridge.onCloudSnapshot(latestSnapshot);
  } finally {
    isApplyingSnapshot = false;
  }
}

function applyFirestoreLiveStateIfReady(): void {
  if (!firestoreLiveState.metaExists || !firestoreLiveState.meta) return;

  const nextSnapshot: CloudPortfolioSnapshotPayload = {
    meta: firestoreLiveState.meta,
    projects:
      firestoreLiveState.projects ??
      latestSnapshot?.projects ??
      bridge?.getPortfolioData().projects ??
      [],
    experiences:
      firestoreLiveState.experiences ??
      latestSnapshot?.experiences ??
      bridge?.getPortfolioData().experiences ??
      [],
    blogs:
      firestoreLiveState.blogs ??
      latestSnapshot?.blogs ??
      bridge?.getBlogs() ??
      [],
  };

  const incomingLm = String(nextSnapshot.meta?.lastModified || '');
  const currentLm = String(latestSnapshot?.meta?.lastModified || '');
  if (currentLm && incomingLm && currentLm > incomingLm) {
    return;
  }

  latestSnapshot = nextSnapshot;
  emitStatus({
    cloudProjectsCount: Array.isArray(nextSnapshot.projects) ? nextSnapshot.projects.length : 0,
    cloudBlogsCount: Array.isArray(nextSnapshot.blogs) ? nextSnapshot.blogs.length : 0,
  });
  notifyBridgeSnapshot();
}

function attachFirestoreRealtimeListeners(ownerMode: boolean): void {
  if (typeof window === 'undefined') return;
  if (lastFirestoreOwnerMode === ownerMode && unsubMeta) return;

  lastFirestoreOwnerMode = ownerMode;

  unsubMeta?.();
  unsubProjects?.();
  unsubExperiences?.();
  unsubBlogs?.();

  unsubMeta = onSnapshot(
    doc(firestoreDb, 'portfolio_meta', 'main'),
    (docSnap) => {
      if (!docSnap.exists()) {
        firestoreLiveState.metaExists = false;
        firestoreLiveState.meta = null;
        return;
      }
      const raw = docSnap.data() as Record<string, unknown>;
      firestoreLiveState.metaExists = true;
      firestoreLiveState.meta = {
        profile: raw.profile as ProfileData | undefined,
        skills: raw.skills as Skill[] | undefined,
        references: raw.references as Reference[] | undefined,
        careerRoadmap: raw.careerRoadmap as CareerRoadmapItem[] | undefined,
        blogCategories: Array.isArray(raw.blogCategories)
          ? (raw.blogCategories as string[])
          : undefined,
        deletedProjectIds: Array.isArray(raw.deletedProjectIds)
          ? (raw.deletedProjectIds as string[])
          : undefined,
        deletedExperienceIds: Array.isArray(raw.deletedExperienceIds)
          ? (raw.deletedExperienceIds as string[])
          : undefined,
        deletedBlogIds: Array.isArray(raw.deletedBlogIds)
          ? (raw.deletedBlogIds as string[])
          : undefined,
        deletedReferenceIds: Array.isArray(raw.deletedReferenceIds)
          ? (raw.deletedReferenceIds as string[])
          : undefined,
        deletedRoadmapIds: Array.isArray(raw.deletedRoadmapIds)
          ? (raw.deletedRoadmapIds as string[])
          : undefined,
        themeId: typeof raw.themeId === 'string' ? raw.themeId : undefined,
        vcardConfig: raw.vcardConfig as Partial<VisitingCardConfig> | undefined,
        vcardPrivacy: raw.vcardPrivacy as Partial<PrivacySettings> | undefined,
        vcardTeam: Array.isArray(raw.vcardTeam)
          ? (raw.vcardTeam as TeamMemberCard[])
          : undefined,
        lastModified: typeof raw.lastModified === 'string' ? raw.lastModified : undefined,
      };
      applyFirestoreLiveStateIfReady();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, 'portfolio_meta/main');
      } catch {
        // Logged via structured FirestoreErrorInfo
      }
    }
  );

  const projectsRef = ownerMode
    ? collection(firestoreDb, 'portfolio_projects')
    : query(collection(firestoreDb, 'portfolio_projects'), where('visibility', '==', 'public'));

  unsubProjects = onSnapshot(
    projectsRef,
    (snap) => {
      const items: Project[] = snap.docs
        .map((d): Record<string, unknown> => ({ ...(d.data() as Record<string, unknown>), id: d.id }))
        .sort((a, b) => Number(a.orderIndex ?? 0) - Number(b.orderIndex ?? 0))
        .map((d) => {
          const rawType = String(d.type || 'Automation');
          const projectType: Project['type'] =
            rawType === 'API' || rawType === 'Performance' || rawType === 'Manual'
              ? rawType
              : 'Automation';
          return {
            id: String(d.id),
            title: String(d.title || ''),
            type: projectType,
            description: String(d.description || ''),
            metrics: Array.isArray(d.metrics) ? (d.metrics as Project['metrics']) : [],
            assertions: Array.isArray(d.assertions) ? (d.assertions as Project['assertions']) : [],
            logs: Array.isArray(d.logs) ? (d.logs as Project['logs']) : [],
            tags: Array.isArray(d.tags) ? (d.tags as string[]) : [],
            link: typeof d.link === 'string' ? d.link : '',
            image: typeof d.image === 'string' ? d.image : '',
            updatedAt: typeof d.updatedAtIso === 'string' ? d.updatedAtIso : undefined,
          };
        });
      firestoreLiveState.projects = items;
      applyFirestoreLiveStateIfReady();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'portfolio_projects');
      } catch {
        // Logged via structured FirestoreErrorInfo
      }
    }
  );

  const experiencesRef = ownerMode
    ? collection(firestoreDb, 'portfolio_experiences')
    : query(collection(firestoreDb, 'portfolio_experiences'), where('visibility', '==', 'public'));

  unsubExperiences = onSnapshot(
    experiencesRef,
    (snap) => {
      const items: Experience[] = snap.docs
        .map((d): Record<string, unknown> => ({ ...(d.data() as Record<string, unknown>), id: d.id }))
        .sort((a, b) => Number(a.orderIndex ?? 0) - Number(b.orderIndex ?? 0))
        .map((d) => ({
          id: String(d.id),
          role: String(d.role || ''),
          company: String(d.company || ''),
          period: String(d.period || ''),
          location: String(d.location || ''),
          highlights: Array.isArray(d.highlights) ? (d.highlights as string[]) : [],
          updatedAt: typeof d.updatedAtIso === 'string' ? d.updatedAtIso : undefined,
        }));
      firestoreLiveState.experiences = items;
      applyFirestoreLiveStateIfReady();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'portfolio_experiences');
      } catch {
        // Logged via structured FirestoreErrorInfo
      }
    }
  );

  const blogsRef = ownerMode
    ? collection(firestoreDb, 'portfolio_blogs')
    : query(collection(firestoreDb, 'portfolio_blogs'), where('status', '==', 'Published'));

  unsubBlogs = onSnapshot(
    blogsRef,
    (snap) => {
      const items: BlogPost[] = snap.docs
        .map((d): Record<string, unknown> => ({ ...(d.data() as Record<string, unknown>), id: d.id }))
        .sort((a, b) => Number(a.orderIndex ?? 0) - Number(b.orderIndex ?? 0))
        .map((d) => ({
          id: String(d.id),
          title: String(d.title || ''),
          slug: String(d.slug || d.id),
          category: String(d.category || 'Software Testing'),
          description: String(d.description || ''),
          content: String(d.content || ''),
          coverImage: typeof d.coverImage === 'string' ? d.coverImage : undefined,
          publishDate: String(d.publishDate || ''),
          readingTime: String(d.readingTime || '5 min read'),
          tags: Array.isArray(d.tags) ? (d.tags as string[]) : [],
          featured: Boolean(d.featured),
          status: (d.status === 'Draft' ? 'Draft' : 'Published') as 'Published' | 'Draft',
          author:
            d.author && typeof d.author === 'object'
              ? (d.author as BlogPost['author'])
              : {
                  name: 'Sabbir Ahamed',
                  role: 'SQA Engineer',
                  avatar: '/sabbir_avatar.jpeg',
                  bio: 'Software Quality Assurance Engineer',
                },
          updatedAt: typeof d.updatedAtIso === 'string' ? d.updatedAtIso : undefined,
        }));
      firestoreLiveState.blogs = items;
      applyFirestoreLiveStateIfReady();
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, 'portfolio_blogs');
      } catch {
        // Logged via structured FirestoreErrorInfo
      }
    }
  );
}

async function pullServerSnapshotOnce(): Promise<void> {
  if (activePullPromise) {
    return activePullPromise;
  }

  activePullPromise = (async () => {
    lastServerPullTimestamp = Date.now();
    try {
      const res = await fetch('/api/portfolio/snapshot', { cache: 'no-store' });
      if (!res.ok) return;

      const json = (await res.json()) as {
        success?: boolean;
        data?: CloudPortfolioSnapshotPayload | null;
      };

      if (json.success && json.data && typeof json.data === 'object') {
        const serverLm = String(json.data.meta?.lastModified || '');
        const currentLm = String(latestSnapshot?.meta?.lastModified || '');
        if (!currentLm || !serverLm || serverLm >= currentLm) {
          latestSnapshot = json.data;
          emitStatus({
            cloudProjectsCount: Array.isArray(json.data.projects) ? json.data.projects.length : 0,
            cloudBlogsCount: Array.isArray(json.data.blogs) ? json.data.blogs.length : 0,
          });
          notifyBridgeSnapshot();
        }
      }
    } catch (err) {
      console.warn('Portfolio snapshot pull warning:', err);
    }
  })().finally(() => {
    activePullPromise = null;
  });

  return activePullPromise;
}

export async function forcePullLatestFromCloud(minIntervalMs = 4000): Promise<void> {
  if (typeof window === 'undefined') return;
  if (Date.now() - lastServerPullTimestamp < minIntervalMs) return;
  await pullServerSnapshotOnce();
}

// ------------------------------------------------------------------------
// Granular Sync Writers Called Automatically by Portfolio & Blog Stores
// ------------------------------------------------------------------------

export async function pushPortfolioMetaToCloud(
  data: PortfolioData,
  blogCategories?: string[]
): Promise<boolean> {
  if (isApplyingSnapshot) return false;
  if (!canFirebaseOwnerWrite()) {
    emitStatus({ hasUnsyncedChanges: hasLocalUnsyncedEdits() });
    return false;
  }
  emitStatus({ isSyncing: true, error: null });
  try {
    const snapshot = buildCleanSnapshot(data, data.blogs, blogCategories);
    return await persistSnapshotToServer(snapshot);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to save portfolio updates.';
    emitStatus({ isSyncing: false, error: message });
    throw new Error(message);
  }
}

export async function pushProjectToCloud(_project: Project, _orderIndex = 0): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  await persistSnapshotToServer(buildCleanSnapshot(bridge.getPortfolioData()));
}

export async function pushAllProjectsToCloud(projects: Project[]): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  const portfolio = { ...bridge.getPortfolioData(), projects };
  await persistSnapshotToServer(buildCleanSnapshot(portfolio));
}

export async function deleteProjectFromCloud(projectId: string): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  const current = bridge.getPortfolioData();
  const deletedProjectIds = Array.from(new Set([...(current.deletedProjectIds || []), projectId]));
  const projects = current.projects.filter((p) => p.id !== projectId);
  await persistSnapshotToServer(buildCleanSnapshot({ ...current, projects, deletedProjectIds }));
}

export async function pushExperienceToCloud(_exp: Experience, _orderIndex = 0): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  await persistSnapshotToServer(buildCleanSnapshot(bridge.getPortfolioData()));
}

export async function pushAllExperiencesToCloud(experiences: Experience[]): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  const portfolio = { ...bridge.getPortfolioData(), experiences };
  await persistSnapshotToServer(buildCleanSnapshot(portfolio));
}

export async function deleteExperienceFromCloud(expId: string): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  const current = bridge.getPortfolioData();
  const deletedExperienceIds = Array.from(
    new Set([...(current.deletedExperienceIds || []), expId])
  );
  const experiences = current.experiences.filter((e) => e.id !== expId);
  await persistSnapshotToServer(
    buildCleanSnapshot({ ...current, experiences, deletedExperienceIds })
  );
}

export async function pushBlogToCloud(_blog: BlogPost, _orderIndex = 0): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  await persistSnapshotToServer(
    buildCleanSnapshot(bridge.getPortfolioData(), bridge.getBlogs(), bridge.getBlogCategories())
  );
}

export async function pushAllBlogsToCloud(blogs: BlogPost[]): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  await persistSnapshotToServer(
    buildCleanSnapshot(bridge.getPortfolioData(), blogs, bridge.getBlogCategories())
  );
}

export async function deleteBlogFromCloud(blogId: string): Promise<void> {
  if (isApplyingSnapshot || !canFirebaseOwnerWrite() || !bridge) return;
  const current = bridge.getPortfolioData();
  const deletedBlogIds = Array.from(new Set([...(current.deletedBlogIds || []), blogId]));
  const blogs = bridge.getBlogs().filter((b) => b.id !== blogId);
  await persistSnapshotToServer(
    buildCleanSnapshot({ ...current, deletedBlogIds }, blogs, bridge.getBlogCategories())
  );
}

// ------------------------------------------------------------------------
// Full Two-Way Sync
// ------------------------------------------------------------------------

export async function syncAllLocalDataToCloud(): Promise<FullSyncResult> {
  if (activeFullSyncPromise) {
    return activeFullSyncPromise;
  }

  if (!isAdminAuthenticated()) {
    return {
      success: false,
      projectsSynced: 0,
      blogsSynced: 0,
      error: 'Admin session is locked. Unlock Admin Panel with your System Password first.',
    };
  }

  if (!bridge) {
    return { success: false, projectsSynced: 0, blogsSynced: 0, error: 'Sync bridge not ready.' };
  }

  if (!canFirebaseOwnerWrite()) {
    if (auth.currentUser && !hasFreshOwnerAuthToken(auth.currentUser)) {
      await purgeExpiredRuntimeAuthSession();
      emitStatus({ firebaseConnected: false, ownerEmail: null });
    }
    return {
      success: false,
      projectsSynced: 0,
      blogsSynced: 0,
      error: `অনুমোদিত Google ইমেইল (${PRIMARY_OWNER_EMAIL}) দিয়ে সাইন-ইন করুন।`,
    };
  }

  activeFullSyncPromise = (async (): Promise<FullSyncResult> => {
    emitStatus({ isSyncing: true, error: null });
    try {
      await pullServerSnapshotOnce();

      const portfolio = bridge.getPortfolioData();
      const blogs = bridge.getBlogs();
      const categories = bridge.getBlogCategories();
      const snapshot = buildCleanSnapshot(portfolio, blogs, categories);

      await persistSnapshotToServer(snapshot);

      return {
        success: true,
        projectsSynced: snapshot.projects?.length ?? 0,
        blogsSynced: snapshot.blogs?.length ?? 0,
      };
    } catch (err) {
      if (isTokenServiceDisabledError(err)) {
        await purgeExpiredRuntimeAuthSession();
        const reconnectMsg = 'Google সেশনের মেয়াদ শেষ হয়েছে। আবার কানেক্ট করুন।';
        emitStatus({
          isSyncing: false,
          firebaseConnected: false,
          ownerEmail: null,
          error: reconnectMsg,
        });
        return { success: false, projectsSynced: 0, blogsSynced: 0, error: reconnectMsg };
      }
      const msg = err instanceof Error ? err.message : 'Synchronization failed.';
      emitStatus({ isSyncing: false, error: msg });
      return { success: false, projectsSynced: 0, blogsSynced: 0, error: msg };
    } finally {
      activeFullSyncPromise = null;
    }
  })();

  return activeFullSyncPromise;
}

// ------------------------------------------------------------------------
// Google Owner Sign-In / Sign-Out (signInWithPopup + In-Memory Token)
// ------------------------------------------------------------------------

export function formatMobileAwareAuthError(err: unknown): {
  code: string;
  message: string;
} {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const rawMsg = err instanceof Error ? err.message : String(err);

  if (isEmbeddedInAppWebView()) {
    return {
      code: code || 'auth/webview-unsupported',
      message:
        'Messenger / WhatsApp ইন-অ্যাপ ব্রাউজারে Google Sign-In বন্ধ থাকে। Chrome বা Safari ব্রাউজারে ওপেন করে কানেক্ট করুন।',
    };
  }

  if (code.includes('unauthorized-domain') || rawMsg.includes('unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    return {
      code: 'auth/unauthorized-domain',
      message: `এই ডোমেইন (${host}) Firebase Authorized Domains-এ যোগ করুন।`,
    };
  }

  if (code.includes('popup-blocked') || rawMsg.includes('popup-blocked')) {
    return {
      code: 'auth/popup-blocked',
      message: 'ব্রাউজারে পপআপ ব্লক হয়েছে। পপআপ অনুমতি দিয়ে আবার চেষ্টা করুন।',
    };
  }

  if (
    code.includes('popup-closed-by-user') ||
    code.includes('cancelled-popup-request') ||
    rawMsg.includes('popup-closed-by-user')
  ) {
    return {
      code: code || 'auth/popup-closed-by-user',
      message: 'Google সাইন-ইন সম্পন্ন হওয়ার আগেই পপআপ বন্ধ হয়ে গেছে। আবার চেষ্টা করুন।',
    };
  }

  return {
    code: code || 'auth/unknown',
    message: `Google সাইন-ইন সম্পন্ন হয়নি${code ? ` (${code})` : ''}। অনুগ্রহ করে আবার চেষ্টা করুন।`,
  };
}

export async function signInOwnerWithGoogle(
  _preferredEmail: string = PRIMARY_OWNER_EMAIL,
  forceAccountSelect = false
): Promise<{
  success: boolean;
  email?: string;
  error?: string;
  errorCode?: string;
}> {
  if (!isAdminAuthenticated()) {
    return {
      success: false,
      error: 'আগে System Password দিয়ে Admin Panel আনলক করুন।',
    };
  }

  startAdminOAuthGracePeriod();
  const provider = createOwnerGoogleProvider(forceAccountSelect);

  try {
    const result = await signInWithPopup(auth, provider, browserPopupRedirectResolver);
    const user = result.user;

    if (!isVerifiedFirebaseOwner(user)) {
      const wrongEmail = user?.email || 'অন্য ইমেইল';
      await signOut(auth);
      clearAdminOAuthGracePeriod();
      return {
        success: false,
        errorCode: 'auth/wrong-owner-email',
        error: `"${wrongEmail}" অনুমোদিত নয়। শুধুমাত্র ${PRIMARY_OWNER_EMAIL} দিয়ে সাইন-ইন করুন।`,
      };
    }

    // Retrieve ID token cleanly in memory to verify readiness (never stored in localStorage)
    await user.getIdToken();
    recordAdminActivity();
    clearAdminOAuthGracePeriod();

    emitStatus({
      firebaseConnected: true,
      ownerEmail: user.email || PRIMARY_OWNER_EMAIL,
      error: null,
    });

    void syncAllLocalDataToCloud();
    return { success: true, email: user.email || PRIMARY_OWNER_EMAIL };
  } catch (err) {
    if (isTokenServiceDisabledError(err)) {
      await purgeExpiredRuntimeAuthSession();
    }
    clearAdminOAuthGracePeriod();
    const formatted = formatMobileAwareAuthError(err);
    return {
      success: false,
      errorCode: formatted.code,
      error: formatted.message,
    };
  }
}

export async function signOutOwnerFromGoogle(): Promise<void> {
  try {
    await purgeExpiredRuntimeAuthSession();
  } finally {
    emitStatus({
      firebaseConnected: false,
      ownerEmail: null,
    });
  }
}

// ------------------------------------------------------------------------
// Initialization & Lifecycle Listeners
// ------------------------------------------------------------------------

let tokenExpiryTimerId: number | null = null;

function clearTokenExpiryTimer(): void {
  if (tokenExpiryTimerId !== null && typeof window !== 'undefined') {
    window.clearTimeout(tokenExpiryTimerId);
    tokenExpiryTimerId = null;
  }
}

export function initializeCloudRealtimeSync(callbacks: CloudBridgeCallbacks): void {
  bridge = callbacks;
  if (typeof window === 'undefined') return;

  if (syncInitialized) return;
  syncInitialized = true;

  void pullServerSnapshotOnce();
  attachFirestoreRealtimeListeners(isVerifiedFirebaseOwner(auth.currentUser));

  const initialAdminActive = isAdminAuthenticated() && hasSignedAdminToken();
  if (initialAdminActive) {
    emitStatus({
      isOwnerConnected: true,
      ownerEmail: PRIMARY_OWNER_EMAIL,
      error: null,
    });
  }

  window.addEventListener(UNSYNCED_EDITS_CHANGED_EVENT, () => {
    emitStatus({ hasUnsyncedChanges: hasLocalUnsyncedEdits() });
  });

  window.addEventListener('online', () => {
    void forcePullLatestFromCloud(2000);
    if (canFirebaseOwnerWrite() && hasLocalUnsyncedEdits()) {
      void syncAllLocalDataToCloud();
    }
  });

  const handleResumeRefresh = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void forcePullLatestFromCloud(4000);
    }
  };
  document.addEventListener('visibilitychange', handleResumeRefresh);
  window.addEventListener('focus', () => {
    void forcePullLatestFromCloud(4000);
  });

  const handleAdminAuthUpdate = () => {
    const adminActive = isAdminAuthenticated() && hasSignedAdminToken();
    const fbConnected =
      isVerifiedFirebaseOwner(auth.currentUser) && hasFreshOwnerAuthToken(auth.currentUser);
    attachFirestoreRealtimeListeners(fbConnected);
    emitStatus({
      firebaseConnected: fbConnected,
      isOwnerConnected: adminActive || fbConnected,
      ownerEmail: adminActive || fbConnected ? PRIMARY_OWNER_EMAIL : null,
      error: null,
    });
    if (canFirebaseOwnerWrite() && hasLocalUnsyncedEdits()) {
      void syncAllLocalDataToCloud();
    }
  };

  window.addEventListener(ADMIN_AUTH_CHANGED_EVENT, handleAdminAuthUpdate);
  window.addEventListener(ADMIN_SESSION_EXPIRED_EVENT, handleAdminAuthUpdate);

  onAuthStateChanged(auth, (user) => {
    clearTokenExpiryTimer();

    if (user && !hasFreshOwnerAuthToken(user)) {
      void purgeExpiredRuntimeAuthSession();
      attachFirestoreRealtimeListeners(false);
      const adminActive = isAdminAuthenticated() && hasSignedAdminToken();
      emitStatus({
        firebaseConnected: false,
        isOwnerConnected: adminActive,
        ownerEmail: adminActive ? PRIMARY_OWNER_EMAIL : null,
      });
      return;
    }

    const fbConnected = isVerifiedFirebaseOwner(user) && hasFreshOwnerAuthToken(user);
    const adminActive = isAdminAuthenticated() && hasSignedAdminToken();
    attachFirestoreRealtimeListeners(fbConnected);
    emitStatus({
      firebaseConnected: fbConnected,
      isOwnerConnected: fbConnected || adminActive,
      ownerEmail: fbConnected && user ? user.email : adminActive ? PRIMARY_OWNER_EMAIL : null,
    });

    if (fbConnected && user) {
      const msUntilSafeCutoff = Math.max(
        5_000,
        getOwnerTokenExpiryMs(user) - Date.now() - TOKEN_SAFETY_BUFFER_MS
      );
      tokenExpiryTimerId = window.setTimeout(() => {
        void purgeExpiredRuntimeAuthSession().then(() => {
          attachFirestoreRealtimeListeners(false);
          const stillAdmin = isAdminAuthenticated() && hasSignedAdminToken();
          emitStatus({
            firebaseConnected: false,
            isOwnerConnected: stillAdmin,
            ownerEmail: stillAdmin ? PRIMARY_OWNER_EMAIL : null,
          });
        });
      }, msUntilSafeCutoff);

      if (isAdminAuthenticated()) {
        void syncAllLocalDataToCloud();
      }
    }
  });
}
