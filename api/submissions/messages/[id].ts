import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isDatabaseConfigured } from '../../../src/db/index';
import {
  deleteContactMessageFromDbServer,
  updateContactMessageStatusInDbServer,
} from '../../../src/db/repository';
import { verifyVercelOwner } from '../../_lib/vercelAuth';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const owner = await verifyVercelOwner(req, res);
  if (!owner) return;

  const rawId = req.query?.id;
  const id = Array.isArray(rawId) ? rawId[0] : rawId;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ success: false, error: 'Message ID is required.' });
  }

  if (req.method === 'PATCH') {
    try {
      const { status } = req.body || {};
      if (!['new', 'read', 'resolved'].includes(status)) {
        return res.status(400).json({ success: false, error: 'Invalid status value.' });
      }
      if (!isDatabaseConfigured()) {
        return res.status(200).json({ success: true, data: { id, status } });
      }
      const updated = await updateContactMessageStatusInDbServer(id, status);
      if (!updated) {
        return res.status(404).json({ success: false, error: 'Message not found.' });
      }
      return res.status(200).json({ success: true, data: updated });
    } catch (err) {
      console.error('[VERCEL SUBMISSION MESSAGE UPDATE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to update message status.' });
    }
  }

  if (req.method === 'DELETE') {
    try {
      if (isDatabaseConfigured()) {
        await deleteContactMessageFromDbServer(id);
      }
      return res.status(200).json({ success: true });
    } catch (err) {
      console.error('[VERCEL SUBMISSION MESSAGE DELETE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete message.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}
