import type { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import { isDatabaseConfigured } from '../../src/db/index';
import {
  createBugReportInDb,
  listBugReportsFromDb,
} from '../../src/db/repository';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'GET') {
    if (!isDatabaseConfigured()) {
      return res.status(200).json({ success: true, data: [] });
    }
    try {
      const rows = await listBugReportsFromDb();
      return res.status(200).json({ success: true, data: rows });
    } catch (err) {
      console.error('[VERCEL SUBMISSION BUGS LIST ERROR]', err);
      return res.status(200).json({ success: true, data: [] });
    }
  }

  if (req.method === 'POST') {
    try {
      const body = req.body || {};
      if (!body.title || !body.description) {
        return res
          .status(400)
          .json({ success: false, error: 'Title and description are required.' });
      }

      const cleanId =
        typeof body.id === 'string' && body.id.trim()
          ? body.id.trim().slice(0, 120)
          : `BUG_USER_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const severity: 'Critical' | 'Major' | 'Minor' =
        body.severity === 'Critical' || body.severity === 'Major' || body.severity === 'Minor'
          ? body.severity
          : 'Major';

      const steps = Array.isArray(body.stepsToReproduce)
        ? body.stepsToReproduce
            .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
            .slice(0, 25)
        : ['Navigate to application URL', 'Observe anomalous outcome'];

      const payload = {
        id: cleanId,
        title: String(body.title).trim().slice(0, 300),
        project: String(body.project || 'SaaS E-Commerce Platform').trim().slice(0, 200),
        severity,
        description: String(body.description).trim().slice(0, 5000),
        stepsToReproduce: steps,
        expectedResult: String(
          body.expectedResult || 'System executes operation smoothly without errors.'
        )
          .trim()
          .slice(0, 2000),
        actualResult: String(
          body.actualResult || 'System encounters error or unexpected UI degradation.'
        )
          .trim()
          .slice(0, 2000),
        status: 'Open' as const,
        createdAtIso:
          typeof body.createdAtIso === 'string' && body.createdAtIso.trim()
            ? body.createdAtIso.trim()
            : new Date().toISOString(),
      };

      if (!isDatabaseConfigured()) {
        return res.status(201).json({ success: true, data: payload, storageMode: 'local-only' });
      }

      const row = await createBugReportInDb(payload);
      return res.status(201).json({ success: true, data: row });
    } catch (err) {
      console.error('[VERCEL SUBMISSION BUG CREATE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to submit defect report.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}
