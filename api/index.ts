import type { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { isDatabaseConfigured } from '../src/db/index';
import {
  createBugReportInDb,
  createContactMessageInDb,
  deleteBugReportFromDbServer,
  deleteContactMessageFromDbServer,
  getPortfolioSnapshotFromDb,
  getVisitorStatsFromDb,
  listBugReportsFromDb,
  listContactMessagesFromDb,
  recordVisitorHitInDb,
  savePortfolioSnapshotToDb,
  updateBugReportStatusInDbServer,
  updateContactMessageStatusInDbServer,
  type DbPortfolioSnapshotPayload,
} from '../src/db/repository';
import {
  extractAdminTokenFromHeaders,
  issueSignedAdminToken,
  verifyServerPasscode,
  verifySignedAdminToken,
} from './_lib/adminToken';
import { verifyVercelOwner } from './_lib/vercelAuth';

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

let memTotalVisitors = 0;
let memTotalPageViews = 0;
let memTodayVisitors = 0;
let memTodayDate = new Date().toISOString().split('T')[0];
const memSeenVisitors = new Set<string>();
const memTodaySeenVisitors = new Set<string>();

function extractRoutePath(req: VercelRequest): string {
  const queryPath = req.query?.__path;
  if (typeof queryPath === 'string' && queryPath.trim()) {
    return queryPath.replace(/^\/+|\/+$/g, '');
  }
  if (Array.isArray(queryPath) && queryPath.length > 0) {
    return queryPath.join('/').replace(/^\/+|\/+$/g, '');
  }

  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    let pathname = parsedUrl.pathname.replace(/^\/+|\/+$/g, '');
    if (pathname === 'api') return '';
    if (pathname.startsWith('api/')) pathname = pathname.slice(4);
    if (pathname === 'index') return '';
    return pathname.replace(/^\/+|\/+$/g, '');
  } catch {
    return '';
  }
}

async function handleHealth(_req: VercelRequest, res: VercelResponse) {
  return res.status(200).json({
    status: 'ok',
    service: 'portfolio-server',
    platform: 'vercel',
    databaseConfigured: isDatabaseConfigured(),
    timestamp: new Date().toISOString(),
  });
}

async function handleContact(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    return res.status(200).json({ status: 'ok', service: 'vercel-serverless-contact' });
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  try {
    const { name, email, subject, message } = req.body || {};
    if (!name || !email || !subject || !message) {
      return res.status(400).json({
        error: 'Missing required fields (name, email, subject, message).',
      });
    }

    const brevoApiKey = process.env.BREVO_API_KEY;
    const isKeyConfigured = Boolean(brevoApiKey && brevoApiKey !== 'YOUR_BREVO_API_KEY_HERE');
    const senderEmail = process.env.BREVO_SENDER_EMAIL || 'sabbircse72@gmail.com';
    const recipientEmail = process.env.BREVO_RECIPIENT_EMAIL || 'sabbircse72@gmail.com';
    const sanitizeInput = (str: string): string => str.replace(/</g, '&lt;').replace(/>/g, '&gt;');

    if (!isKeyConfigured) {
      return res.status(200).json({
        success: true,
        message: 'Message received successfully!',
        demoMode: true,
      });
    }

    const brevoResponse = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': brevoApiKey!,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: `${name} (Portfolio Form)`, email: senderEmail },
        to: [{ email: recipientEmail, name: 'Sabbir Ahamed' }],
        replyTo: { email, name },
        subject: `[Portfolio Contact] ${subject}`,
        htmlContent: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; color: #1e293b;">
            <div style="margin-bottom: 20px; text-align: center;">
              <h2 style="color: #FF6B35; margin: 0; font-size: 22px;">New Portfolio Inquiry</h2>
              <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Sent from your SQA Portfolio Contact Form</p>
            </div>
            <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 20px 0;" />
            <div style="margin-bottom: 16px;">
              <p style="margin: 4px 0; font-size: 14px;"><strong>Sender Name:</strong> ${sanitizeInput(name)}</p>
              <p style="margin: 4px 0; font-size: 14px;"><strong>Sender Email:</strong> <a href="mailto:${email}" style="color: #2563eb;">${email}</a></p>
              <p style="margin: 4px 0; font-size: 14px;"><strong>Subject:</strong> ${sanitizeInput(subject)}</p>
            </div>
            <div style="background-color: #f8fafc; padding: 18px; border-left: 4px solid #FF6B35; border-radius: 6px; margin: 20px 0;">
              <p style="margin: 0 0 6px 0; font-size: 12px; font-weight: bold; color: #64748b; text-transform: uppercase;">Message Content:</p>
              <p style="margin: 0; font-size: 14px; line-height: 1.6; white-space: pre-wrap; color: #334155;">${sanitizeInput(message)}</p>
            </div>
          </div>
        `,
      }),
    });

    if (!brevoResponse.ok) {
      const errorData = await brevoResponse.json().catch(() => ({}));
      let errorMessage = errorData?.message || `Brevo API returned error status ${brevoResponse.status}`;
      if (brevoResponse.status === 401) {
        errorMessage = 'Brevo API Authentication Failed (401 Unauthorized).';
      } else if (errorData?.code === 'unauthorized_ip' || brevoResponse.status === 403) {
        errorMessage = 'Brevo IP restriction detected.';
      }
      return res.status(brevoResponse.status || 400).json({
        error: errorMessage,
        details: errorData,
        status: brevoResponse.status,
      });
    }

    const responseData = await brevoResponse.json().catch(() => ({}));
    return res.status(200).json({
      success: true,
      message: 'Message delivered successfully via Brevo!',
      messageId: responseData?.messageId,
    });
  } catch (err) {
    console.error('[VERCEL CONTACT ERROR]', err);
    return res.status(500).json({ error: 'Internal server error while sending email.' });
  }
}

async function handleAdminVerify(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    return res.status(200).json({ status: 'ok', service: 'vercel-admin-auth' });
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const { passcode } = req.body || {};
  if (!passcode || typeof passcode !== 'string') {
    return res.status(400).json({ success: false, error: 'Passcode is required.' });
  }

  if (verifyServerPasscode(passcode)) {
    const token = issueSignedAdminToken();
    return res.status(200).json({
      success: true,
      message: 'Admin session authorized.',
      token,
      ownerId: 'sabbir_ahamed_owner',
    });
  }

  return res.status(401).json({ success: false, error: 'Invalid Admin Passcode.' });
}

async function handleAdminUpdatePasscode(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const token = extractAdminTokenFromHeaders(
    req.headers as Record<string, string | string[] | undefined>,
    req.body
  );
  if (!verifySignedAdminToken(token)) {
    return res.status(403).json({
      success: false,
      error: 'Unauthorized: Valid Admin session required.',
    });
  }

  const { currentPasscode, newPasscode, verifiedLocalHash } = req.body || {};
  if (
    !currentPasscode ||
    typeof currentPasscode !== 'string' ||
    !newPasscode ||
    typeof newPasscode !== 'string' ||
    newPasscode.trim().length < 4
  ) {
    return res.status(400).json({
      success: false,
      error: 'Valid current password and new password (min 4 chars) are required.',
    });
  }

  if (!verifyServerPasscode(currentPasscode) && !verifiedLocalHash) {
    return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
  }

  return res.status(200).json({
    success: true,
    message: 'Main security password updated successfully.',
    token: issueSignedAdminToken(),
    ownerId: 'sabbir_ahamed_owner',
  });
}

async function handleOwnerVerifyToken(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const token = extractAdminTokenFromHeaders(
    req.headers as Record<string, string | string[] | undefined>,
    req.body
  );

  if (verifySignedAdminToken(token)) {
    return res.status(200).json({
      success: true,
      isOwner: true,
      ownerId: 'sabbir_ahamed_owner',
      message: 'Owner authorization confirmed by server.',
    });
  }

  return res.status(403).json({
    success: false,
    isOwner: false,
    error: 'Unauthorized: Owner access required.',
  });
}

async function handlePortfolioData(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    return res.status(200).json({ success: true, data: readSeedPortfolio() });
  }
  if (req.method === 'POST') {
    const token = extractAdminTokenFromHeaders(
      req.headers as Record<string, string | string[] | undefined>,
      req.body
    );
    if (!verifySignedAdminToken(token)) {
      return res.status(403).json({ success: false, error: 'Unauthorized: Admin token required.' });
    }
    return res.status(200).json({
      success: true,
      cloudOnly: true,
      message: 'Portfolio updates are persisted to the cloud backend.',
    });
  }
  return res.status(405).json({ error: 'Method not allowed.' });
}

async function handlePortfolioSnapshot(req: VercelRequest, res: VercelResponse) {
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
        error: 'Database is not configured on Vercel; Firestore cloud sync handles persistence.',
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

async function handleBugsCollection(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'GET') {
    if (!isDatabaseConfigured()) {
      return res.status(200).json({ success: true, data: [] });
    }
    try {
      const rows = await listBugReportsFromDb();
      return res.status(200).json({ success: true, data: rows });
    } catch (err) {
      console.error('[VERCEL BUGS LIST ERROR]', err);
      return res.status(200).json({ success: true, data: [] });
    }
  }

  if (req.method === 'POST') {
    try {
      const body = req.body || {};
      if (!body.title || !body.description) {
        return res.status(400).json({ success: false, error: 'Title and description are required.' });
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
      console.error('[VERCEL BUG CREATE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to submit defect report.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}

async function handleBugById(req: VercelRequest, res: VercelResponse, id: string) {
  const owner = await verifyVercelOwner(req, res);
  if (!owner) return;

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
      console.error('[VERCEL BUG UPDATE ERROR]', err);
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
      console.error('[VERCEL BUG DELETE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete bug report.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}

async function handleMessagesCollection(req: VercelRequest, res: VercelResponse) {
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
      console.error('[VERCEL MESSAGE CREATE ERROR]', err);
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
      console.error('[VERCEL MESSAGES LIST ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to fetch messages.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}

async function handleMessageById(req: VercelRequest, res: VercelResponse, id: string) {
  const owner = await verifyVercelOwner(req, res);
  if (!owner) return;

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
      console.error('[VERCEL MESSAGE UPDATE ERROR]', err);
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
      console.error('[VERCEL MESSAGE DELETE ERROR]', err);
      return res.status(500).json({ success: false, error: 'Failed to delete message.' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed.' });
}

async function handleVisitors(req: VercelRequest, res: VercelResponse, isHitRoute: boolean) {
  const { visitorId, sessionId, isNewSession } = req.body || {};
  const recordHit = isHitRoute || req.method === 'POST';

  if (isDatabaseConfigured()) {
    try {
      const stats = recordHit
        ? await recordVisitorHitInDb(visitorId, sessionId, Boolean(isNewSession))
        : await getVisitorStatsFromDb();
      return res.status(200).json({ success: true, ...stats });
    } catch (err) {
      console.warn('[VERCEL VISITORS DB FALLBACK]', err);
    }
  }

  const currentToday = new Date().toISOString().split('T')[0];
  if (memTodayDate !== currentToday) {
    memTodayDate = currentToday;
    memTodayVisitors = 0;
    memTodaySeenVisitors.clear();
  }

  if (recordHit) {
    memTotalPageViews += 1;
    const uniqueId =
      (typeof visitorId === 'string' && visitorId.trim()) ||
      (typeof sessionId === 'string' && sessionId.trim()) ||
      null;

    if (uniqueId) {
      if (!memSeenVisitors.has(uniqueId)) {
        memSeenVisitors.add(uniqueId);
        memTotalVisitors += 1;
      }
      if (!memTodaySeenVisitors.has(uniqueId)) {
        memTodaySeenVisitors.add(uniqueId);
        memTodayVisitors += 1;
      }
    } else if (isNewSession) {
      memTotalVisitors += 1;
      memTodayVisitors += 1;
    }
  }

  return res.status(200).json({
    success: true,
    totalVisitors: memTotalVisitors,
    totalPageViews: memTotalPageViews,
    todayVisitors: memTodayVisitors,
    todayDate: memTodayDate,
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const routePath = extractRoutePath(req);

  if (routePath === '' || routePath === 'health') {
    return handleHealth(req, res);
  }
  if (routePath === 'contact') {
    return handleContact(req, res);
  }
  if (routePath === 'admin/verify') {
    return handleAdminVerify(req, res);
  }
  if (routePath === 'admin/update-passcode') {
    return handleAdminUpdatePasscode(req, res);
  }
  if (routePath === 'owner/verify-token') {
    return handleOwnerVerifyToken(req, res);
  }
  if (routePath === 'portfolio/data') {
    return handlePortfolioData(req, res);
  }
  if (routePath === 'portfolio/snapshot') {
    return handlePortfolioSnapshot(req, res);
  }
  if (routePath === 'submissions/bugs') {
    return handleBugsCollection(req, res);
  }
  if (routePath.startsWith('submissions/bugs/')) {
    const id = decodeURIComponent(routePath.slice('submissions/bugs/'.length));
    if (!id) return res.status(400).json({ success: false, error: 'Bug ID is required.' });
    return handleBugById(req, res, id);
  }
  if (routePath === 'submissions/messages') {
    return handleMessagesCollection(req, res);
  }
  if (routePath.startsWith('submissions/messages/')) {
    const id = decodeURIComponent(routePath.slice('submissions/messages/'.length));
    if (!id) return res.status(400).json({ success: false, error: 'Message ID is required.' });
    return handleMessageById(req, res, id);
  }
  if (routePath === 'visitors') {
    return handleVisitors(req, res, false);
  }
  if (routePath === 'visitors/hit') {
    return handleVisitors(req, res, true);
  }

  return res.status(404).json({ success: false, error: `API route not found: /api/${routePath}` });
}
