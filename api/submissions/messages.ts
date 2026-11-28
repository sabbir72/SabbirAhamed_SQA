import type { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import { isDatabaseConfigured } from '../../src/db/index';
import {
  createContactMessageInDb,
  listContactMessagesFromDb,
} from '../../src/db/repository';
import { verifyVercelOwner } from '../_lib/vercelAuth';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'POST') {
    try {
      const { id, name, email, subject, message, createdAtIso } = req.body || {};
      if (!name || !email || !subject || !message) {
        return res.status(400).json({ success: false, error: 'All contact fields are required.' });
      }

      const cleanId =
        typeof id === 'string' && id.trim()
          ? id.trim().slice(0, 120)
          : `msg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const payload = {
        id: cleanId,
        name: String(name).trim().slice(0, 160),
        email: String(email).trim().slice(0, 240),
        subject: String(subject).trim().slice(0, 300),
        message: String(message).trim().slice(0, 5000),
        createdAtIso:
          typeof createdAtIso === 'string' && createdAtIso.trim()
            ? createdAtIso.trim()
            : new Date().toISOString(),
      };

      if (!isDatabaseConfigured()) {
        return res.status(201).json({
          success: true,
          data: { ...payload, status: 'new' },
          storageMode: 'local-only',
        });
      }

      const row = await createContactMessageInDb(payload);
      return res.status(201).json({ success: true, data: row });
    } catch (err) {
      console.error('[VERCEL SUBMISSION MESSAGE CREATE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to store contact message.' });
    }
  }

  if (req.method === 'GET') {
    const owner = await verifyVercelOwner(req, res);
    if (!owner) return;

    if (!isDatabaseConfigured()) {
      return res.status(200).json({ success: true, data: [] });
    }

    try {
      const rows = await listContactMessagesFromDb();
      return res.status(200).json({ success: true, data: rows });
    } catch (err) {
      console.error('[VERCEL SUBMISSION MESSAGES LIST ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to fetch messages.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}
