import type { VercelRequest, VercelResponse } from '@vercel/node';
import fs from 'fs';
import path from 'path';
import { isDatabaseConfigured } from '../../src/db/index';
import {
  getPortfolioSnapshotFromDb,
  savePortfolioSnapshotToDb,
  type DbPortfolioSnapshotPayload,
} from '../../src/db/repository';
import { verifyVercelOwner } from '../_lib/vercelAuth';

const SEED_PORTFOLIO_FILE = path.join(process.cwd(), 'portfolio_custom_data.json');

function readSeedPortfolio(): DbPortfolioSnapshotPayload | null {
  try {
    if (fs.existsSync(SEED_PORTFOLIO_FILE)) {
      const raw = fs.readFileSync(SEED_PORTFOLIO_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as DbPortfolioSnapshotPayload) : null;
    }
  } catch {
    // ignore seed read failure
  }
  return null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'GET') {
    if (!isDatabaseConfigured()) {
      return res.status(200).json({
        success: true,
        data: readSeedPortfolio(),
        storageMode: 'seed-fallback',
      });
    }

    try {
      const data = await getPortfolioSnapshotFromDb();
      return res.status(200).json({
        success: true,
        data: data ?? readSeedPortfolio(),
      });
    } catch (err) {
      console.error('[VERCEL PORTFOLIO SNAPSHOT GET ERROR]', err);
      return res.status(200).json({
        success: true,
        data: readSeedPortfolio(),
        storageMode: 'seed-fallback',
      });
    }
  }

  if (req.method === 'POST' || req.method === 'PUT') {
    const owner = await verifyVercelOwner(req, res);
    if (!owner) return;

    const body = (req.body || {}) as Record<string, unknown>;
    const snapshot = (
      body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : body
    ) as DbPortfolioSnapshotPayload;

    if (!snapshot || typeof snapshot !== 'object') {
      return res.status(400).json({ success: false, error: 'Invalid portfolio payload.' });
    }

    if (!isDatabaseConfigured()) {
      return res.status(503).json({
        success: false,
        error:
          'Database is not configured on Vercel yet. Add DATABASE_URL (or POSTGRES_URL) in Vercel Environment Variables to persist cloud changes.',
      });
    }

    try {
      const saved = await savePortfolioSnapshotToDb(snapshot, owner.uid);
      return res.status(200).json({
        success: true,
        ...saved,
        savedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[VERCEL PORTFOLIO SNAPSHOT SAVE ERROR]', err);
      return res.status(500).json({
        success: false,
        error: 'Failed to save portfolio data to database.',
      });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}
