import type { VercelRequest, VercelResponse } from '@vercel/node';
import { adminAuth } from '../../src/lib/firebase-admin';
import { getOrCreateUser, OWNER_ADMIN_EMAIL, OWNER_ADMIN_EMAILS } from '../../src/db/users';
import { isDatabaseConfigured } from '../../src/db/index';
import {
  extractAdminTokenFromHeaders,
  verifySignedAdminToken,
} from './adminToken';

export interface VerifiedOwner {
  uid: string;
  email: string;
  role: string;
}

export async function verifyVercelOwner(
  req: VercelRequest,
  res: VercelResponse
): Promise<VerifiedOwner | null> {
  try {
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const adminSessionToken = extractAdminTokenFromHeaders(headers, req.body);

    if (adminSessionToken && verifySignedAdminToken(adminSessionToken)) {
      if (isDatabaseConfigured()) {
        try {
          const dbUser = await getOrCreateUser('sabbir_ahamed_owner', OWNER_ADMIN_EMAIL);
          return { uid: dbUser.id, email: dbUser.email, role: dbUser.role };
        } catch {
          // Proceed cleanly if database user upsert fails transiently
        }
      }
      return { uid: 'sabbir_ahamed_owner', email: OWNER_ADMIN_EMAIL, role: 'admin' };
    }

    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!token) {
      res.status(401).json({
        success: false,
        error: 'Session required. Please unlock Admin Panel with your password.',
      });
      return null;
    }

    const decoded = await adminAuth.verifyIdToken(token);
    const email = (decoded.email || '').trim().toLowerCase();

    if (!email || !decoded.email_verified) {
      res.status(403).json({
        success: false,
        error: 'Verified Google email is required.',
      });
      return null;
    }

    if (!OWNER_ADMIN_EMAILS.includes(email)) {
      res.status(403).json({
        success: false,
        error: `Unauthorized email (${email}). Owner account required.`,
      });
      return null;
    }

    if (isDatabaseConfigured()) {
      try {
        const dbUser = await getOrCreateUser(decoded.uid, email);
        return { uid: dbUser.id, email: dbUser.email, role: dbUser.role };
      } catch {
        // Fallback to verified decoded owner identity
      }
    }

    return { uid: decoded.uid, email, role: 'admin' };
  } catch (err) {
    console.error('[VERCEL AUTH ERROR]', err);
    res.status(401).json({
      success: false,
      error: 'Session expired. Please unlock Admin Panel with your password again.',
    });
    return null;
  }
}
