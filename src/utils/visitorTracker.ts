/**
 * -----------------------------------------
 * Project     : Sabbir Ahamed SQA Portfolio
 * Module      : Visitor Analytics & Counter Utility
 * Description : Tracks total site visitors, unique sessions, and pageviews via
 *               backend API with seamless offline/client-side fallback.
 * Author      : Sabbir Ahamed
 * Last Updated: 2026-08-12
 * -----------------------------------------
 */

import { doc, getDoc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { firestoreDb } from '../firebase';

export interface VisitorMetrics {
  totalVisitors: number;
  totalPageViews: number;
  todayVisitors: number;
  isLoading: boolean;
}

const VISITOR_STATS_EVENT = 'visitor_stats_updated';
const VISITOR_ID_KEY = 'sabbir_sqa_visitor_id';
const SESSION_KEY = 'sabbir_sqa_session';
const LOCAL_STORAGE_STATS_KEY = 'sabbir_sqa_visitor_stats';

/**
 * Get or create unique persistent visitor identifier (unique per browser/device)
 */
function getOrCreateVisitorId(): string {
  try {
    let visitorId = localStorage.getItem(VISITOR_ID_KEY);
    if (!visitorId) {
      visitorId = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
      localStorage.setItem(VISITOR_ID_KEY, visitorId);
    }
    return visitorId;
  } catch (err) {
    return `usr_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }
}

/**
 * Get or create unique session identifier
 */
function getOrCreateSession(): { sessionId: string; isNewSession: boolean } {
  try {
    let sessionId = sessionStorage.getItem(SESSION_KEY);
    let isNewSession = false;

    if (!sessionId) {
      sessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      sessionStorage.setItem(SESSION_KEY, sessionId);
      isNewSession = true;
    }

    return { sessionId, isNewSession };
  } catch (err) {
    return {
      sessionId: `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
      isNewSession: true,
    };
  }
}

let currentStats: VisitorMetrics = getLocalStats();

async function recordVisitorHitInFirestore(isNewSession: boolean): Promise<VisitorMetrics | null> {
  try {
    const ref = doc(firestoreDb, 'site_analytics', 'visitors');
    const todayDate = new Date().toISOString().split('T')[0];

    const updated = await runTransaction(firestoreDb, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        const initial = {
          totalVisitors: 1,
          totalPageViews: 1,
          todayDate,
          todayVisitors: 1,
          updatedAt: serverTimestamp(),
        };
        tx.set(ref, initial);
        return { totalVisitors: 1, totalPageViews: 1, todayVisitors: 1, isLoading: false };
      }

      const data = snap.data() as Record<string, unknown>;
      const prevTotalVisitors = Math.max(0, Number(data.totalVisitors) || 0);
      const prevTotalViews = Math.max(0, Number(data.totalPageViews) || 0);
      const prevDate = typeof data.todayDate === 'string' ? data.todayDate : todayDate;
      const prevTodayVisitors =
        prevDate === todayDate ? Math.max(0, Number(data.todayVisitors) || 0) : 0;

      const nextTotalVisitors = prevTotalVisitors + (isNewSession ? 1 : 0);
      const nextTotalViews = prevTotalViews + 1;
      const nextTodayVisitors = prevTodayVisitors + (isNewSession ? 1 : 0);

      tx.update(ref, {
        totalVisitors: nextTotalVisitors,
        totalPageViews: nextTotalViews,
        todayDate,
        todayVisitors: nextTodayVisitors,
        updatedAt: serverTimestamp(),
      });

      return {
        totalVisitors: nextTotalVisitors,
        totalPageViews: nextTotalViews,
        todayVisitors: nextTodayVisitors,
        isLoading: false,
      };
    });

    return updated;
  } catch {
    return null;
  }
}

async function fetchVisitorStatsFromFirestore(): Promise<VisitorMetrics | null> {
  try {
    const snap = await getDoc(doc(firestoreDb, 'site_analytics', 'visitors'));
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, unknown>;
    const todayDate = new Date().toISOString().split('T')[0];
    return {
      totalVisitors: Math.max(0, Number(data.totalVisitors) || 0),
      totalPageViews: Math.max(0, Number(data.totalPageViews) || 0),
      todayVisitors:
        data.todayDate === todayDate ? Math.max(0, Number(data.todayVisitors) || 0) : 0,
      isLoading: false,
    };
  } catch {
    return null;
  }
}

/**
 * Register visitor hit and update stats
 */
export async function trackVisitorHit(): Promise<VisitorMetrics> {
  const visitorId = getOrCreateVisitorId();
  const { sessionId, isNewSession } = getOrCreateSession();

  const [fsStats, apiStats] = await Promise.all([
    recordVisitorHitInFirestore(isNewSession),
    fetch('/api/visitors/hit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ visitorId, sessionId, isNewSession }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null),
  ]);

  if (fsStats) {
    currentStats = fsStats;
    saveLocalStats(currentStats);
    emitStatsUpdated();
    return currentStats;
  }

  if (apiStats && apiStats.success) {
    currentStats = {
      totalVisitors:
        typeof apiStats.totalVisitors === 'number'
          ? apiStats.totalVisitors
          : currentStats.totalVisitors,
      totalPageViews:
        typeof apiStats.totalPageViews === 'number'
          ? apiStats.totalPageViews
          : currentStats.totalPageViews,
      todayVisitors:
        typeof apiStats.todayVisitors === 'number'
          ? apiStats.todayVisitors
          : currentStats.todayVisitors,
      isLoading: false,
    };
    saveLocalStats(currentStats);
    emitStatsUpdated();
    return currentStats;
  }

  // Fallback if backend API endpoint unavailable
  const local = getLocalStats();
  local.totalPageViews += 1;
  if (isNewSession) {
    local.totalVisitors += 1;
    local.todayVisitors += 1;
  }
  local.isLoading = false;
  currentStats = local;
  saveLocalStats(currentStats);
  emitStatsUpdated();
  return currentStats;
}

/**
 * Fetch current visitor metrics
 */
export async function fetchVisitorStats(): Promise<VisitorMetrics> {
  const fsStats = await fetchVisitorStatsFromFirestore();
  if (fsStats) {
    currentStats = fsStats;
    saveLocalStats(currentStats);
    emitStatsUpdated();
    return currentStats;
  }

  try {
    const response = await fetch('/api/visitors');
    if (response.ok) {
      const data = await response.json();
      if (data.success) {
        currentStats = {
          totalVisitors:
            typeof data.totalVisitors === 'number'
              ? data.totalVisitors
              : currentStats.totalVisitors,
          totalPageViews:
            typeof data.totalPageViews === 'number'
              ? data.totalPageViews
              : currentStats.totalPageViews,
          todayVisitors:
            typeof data.todayVisitors === 'number'
              ? data.todayVisitors
              : currentStats.todayVisitors,
          isLoading: false,
        };
        saveLocalStats(currentStats);
        emitStatsUpdated();
        return currentStats;
      }
    }
  } catch (err) {
    // Fallback
  }

  const local = getLocalStats();
  local.isLoading = false;
  currentStats = local;
  emitStatsUpdated();
  return currentStats;
}

function getLocalStats(): VisitorMetrics {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_STATS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Automatically purge legacy 1422 mock baseline numbers
      if (Number(parsed.totalVisitors) >= 1000) {
        localStorage.removeItem(LOCAL_STORAGE_STATS_KEY);
      } else {
        return {
          totalVisitors: Math.max(0, Number(parsed.totalVisitors) || 0),
          totalPageViews: Math.max(0, Number(parsed.totalPageViews) || 0),
          todayVisitors: Math.max(0, Number(parsed.todayVisitors) || 0),
          isLoading: false,
        };
      }
    }
  } catch (e) {
    // ignore
  }

  return {
    totalVisitors: 0,
    totalPageViews: 0,
    todayVisitors: 0,
    isLoading: false,
  };
}

function saveLocalStats(stats: VisitorMetrics) {
  try {
    localStorage.setItem(LOCAL_STORAGE_STATS_KEY, JSON.stringify({
      totalVisitors: stats.totalVisitors,
      totalPageViews: stats.totalPageViews,
      todayVisitors: stats.todayVisitors,
    }));
  } catch (e) {
    // ignore
  }
}

function emitStatsUpdated() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(VISITOR_STATS_EVENT, { detail: currentStats }));
  }
}

export function getCurrentVisitorMetrics(): VisitorMetrics {
  return currentStats;
}

export function subscribeVisitorStats(callback: (stats: VisitorMetrics) => void): () => void {
  const handler = (event: Event) => {
    const customEvent = event as CustomEvent<VisitorMetrics>;
    if (customEvent.detail) {
      callback(customEvent.detail);
    } else {
      callback(currentStats);
    }
  };

  window.addEventListener(VISITOR_STATS_EVENT, handler);
  return () => {
    window.removeEventListener(VISITOR_STATS_EVENT, handler);
  };
}
