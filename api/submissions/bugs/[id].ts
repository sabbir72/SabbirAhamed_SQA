import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isDatabaseConfigured } from '../../../src/db/index';
import {
  deleteBugReportFromDbServer,
  updateBugReportStatusInDbServer,
} from '../../../src/db/repository';
import { verifyVercelOwner } from '../../_lib/vercelAuth';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const owner = await verifyVercelOwner(req, res);
  if (!owner) return;

  const rawId = req.query?.id;
  const id = Array.isArray(rawId) ? rawId[0] : rawId;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ success: false, error: 'Bug ID is required.' });
  }

  if (req.method === 'PATCH') {
    try {
      const { status, fallbackBug } = req.body || {};
      if (status !== 'Open' && status !== 'Resolved') {
        return res.status(400).json({ success: false, error: 'Invalid bug status.' });
      }
      if (!isDatabaseConfigured()) {
        return res.status(200).json({ success: true, data: { id, status } });
      }
      const updated = await updateBugReportStatusInDbServer(id, status, fallbackBug);
      if (!updated) {
        return res.status(404).json({ success: false, error: 'Bug report not found.' });
      }
      return res.status(200).json({ success: true, data: updated });
    } catch (err) {
      console.error('[VERCEL SUBMISSION BUG UPDATE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to update bug report.' });
    }
  }

  if (req.method === 'DELETE') {
    try {
      if (isDatabaseConfigured()) {
        await deleteBugReportFromDbServer(id);
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('[VERCEL SUBMISSION BUG DELETE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete bug report.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}
