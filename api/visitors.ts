import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isDatabaseConfigured } from '../src/db/index';
import { getVisitorStatsFromDb, recordVisitorHitInDb } from '../src/db/repository';

let visitorCount = 0;
let pageViews = 0;
let todayCount = 0;
let todayDate = new Date().toISOString().split('T')[0];

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (isDatabaseConfigured()) {
    try {
      const stats =
        req.method === 'POST'
          ? await recordVisitorHitInDb(
              req.body?.visitorId,
              req.body?.sessionId,
              Boolean(req.body?.isNewSession)
            )
          : await getVisitorStatsFromDb();
      return res.status(200).json({
        success: true,
        ...stats,
      });
    } catch (err) {
      console.warn('[VERCEL VISITORS DB FALLBACK]', err);
    }
  }

  const currentToday = new Date().toISOString().split('T')[0];
  if (todayDate !== currentToday) {
    todayDate = currentToday;
    todayCount = 0;
  }

  if (req.method === 'POST') {
    pageViews += 1;
    visitorCount += 1;
    todayCount += 1;
    return res.status(200).json({
      success: true,
      totalVisitors: visitorCount,
      totalPageViews: pageViews,
      todayVisitors: todayCount,
      todayDate,
    });
  }

  return res.status(200).json({
    success: true,
    totalVisitors: visitorCount,
    totalPageViews: pageViews,
    todayVisitors: todayCount,
    todayDate,
  });
}
