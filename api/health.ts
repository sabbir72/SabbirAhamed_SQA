import type { VercelRequest, VercelResponse } from '@vercel/node';
import { isDatabaseConfigured } from '../src/db/index';

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  return res.status(200).json({
    status: 'ok',
    service: 'portfolio-server',
    platform: 'vercel',
    databaseConfigured: isDatabaseConfigured(),
    timestamp: new Date().toISOString(),
  });
}
