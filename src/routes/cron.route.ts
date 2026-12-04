// ============================================================
// src/routes/cron.route.ts — with WABA re-subscribe endpoint
// ============================================================

import { Router, Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import {
  cleanupExpiredQuestions,
  generateDailyPackage,
  saveDailyReading,
  saveQuestions,
} from '../services/questionGenerator';
import { getTodayIST, getTomorrowIST } from '../utils/date';

const router = Router();

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

function validateCronSecret(req: Request, res: Response, next: NextFunction): void {
  const secret = req.headers['x-cron-secret'];
  if (!secret || secret !== process.env.CRON_SECRET) {
    res.status(401).json({ error: 'Unauthorized: invalid cron secret' });
    return;
  }
  next();
}

router.use(validateCronSecret);

// ── GET /api/cron/gemini-diag ────────────────────────────────
// Tests GEMINI_API_KEY and model availability
router.get('/gemini-diag', async (_req: Request, res: Response) => {
  const apiKey = process.env.GEMINI_API_KEY;
  const modelName = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

  if (!apiKey) {
    return res.json({ ok: false, error: 'GEMINI_API_KEY is not set in Vercel env vars' });
  }

  const keyHint = `${apiKey.slice(0, 6)}...${apiKey.slice(-4)} (len=${apiKey.length})`;

  try {
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: modelName });
    const result = await model.generateContent('Say "OK" in one word.');
    const text = result.response.text().trim();
    return res.json({ ok: true, keyHint, modelName, response: text });
  } catch (err: any) {
    return res.json({ ok: false, keyHint, modelName, error: err.message, stack: err.stack?.split('\n').slice(0, 3) });
  }
});

// ── GET /api/cron/whatsapp-diag ──────────────────────────────
router.get('/whatsapp-diag', async (_req: Request, res: Response) => {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken   = process.env.WHATSAPP_ACCESS_TOKEN;
  const wabaIdEnv     = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const BUSINESS_ID   = '1428659239273883'; // from app-review URL

  if (!phoneNumberId || !accessToken) {
    return res.json({ error: 'WhatsApp env vars missing' });
  }

  const hdr = { Authorization: `Bearer ${accessToken}` };
  const gql = async (url: string) => {
    try { const r = await fetch(url, { headers: hdr }); return await r.json(); }
    catch (e: any) { return { fetchError: e.message }; }
  };

  // 1. Phone number details + nested WABA
  const phoneData = await gql(
    `https://graph.facebook.com/v19.0/${phoneNumberId}?fields=id,verified_name,display_phone_number,quality_rating,code_verification_status,platform_type,name_status,whatsapp_business_account{id,name}`
  ) as any;

  // 2. Token debug
  const tokenDebug = await gql(
    `https://graph.facebook.com/debug_token?input_token=${accessToken}&access_token=${accessToken}`
  ) as any;

  // 3. Try /me/businesses (works for some token types)
  const meBusinesses = await gql(
    `https://graph.facebook.com/v19.0/me/businesses?fields=id,name,whatsapp_business_accounts{id,name}`
  ) as any;

  // 4. Query WABAs via known business_id
  const bizWabas = await gql(
    `https://graph.facebook.com/v19.0/${BUSINESS_ID}/whatsapp_business_accounts?fields=id,name`
  ) as any;

  // Discover real WABA ID: phone node → business WABAs → me/businesses → env
  let realWabaId = phoneData?.whatsapp_business_account?.id;
  if (!realWabaId || realWabaId === '987654321098765') {
    realWabaId = bizWabas?.data?.[0]?.id;
  }
  if (!realWabaId || realWabaId === '987654321098765') {
    for (const biz of (meBusinesses?.data || [])) {
      for (const waba of (biz.whatsapp_business_accounts?.data || [])) {
        if (waba.id) { realWabaId = waba.id; break; }
      }
      if (realWabaId) break;
    }
  }
  if (!realWabaId) realWabaId = wabaIdEnv;

  // 4. App subscriptions (shows what fields the app is subscribed to)
  const appId = tokenDebug?.data?.app_id || tokenDebug?.app_id;
  const appSubs = appId ? await gql(
    `https://graph.facebook.com/v19.0/${appId}/subscriptions`
  ) : null;

  // 5. WABA data (if ID found)
  let wabaData: any = null;
  let wabaSubsData: any = null;
  if (realWabaId && realWabaId !== '987654321098765') {
    [wabaData, wabaSubsData] = await Promise.all([
      gql(`https://graph.facebook.com/v19.0/${realWabaId}?fields=id,name,currency,timezone_id,message_template_namespace`),
      gql(`https://graph.facebook.com/v19.0/${realWabaId}/subscribed_apps`),
    ]);
  }

  return res.json({
    phoneNumberId,
    configuredWabaId: wabaIdEnv,
    discoveredWabaId: realWabaId,
    phoneDetails: phoneData,
    bizWabas,
    tokenDebug: tokenDebug?.data || tokenDebug,
    appSubscriptions: appSubs,
    wabaData,
    wabaSubscribedApps: wabaSubsData,
  });
});

// ── POST /api/cron/waba-subscribe ──────────────────────────────
// Re-subscribes the WABA to this App to restore webhook delivery
// Usage: POST /api/cron/waba-subscribe  body: { wabaId: "optional-override" }
router.post('/waba-subscribe', async (req: Request, res: Response) => {
  const accessToken   = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const wabaIdEnv     = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const BUSINESS_ID   = '1428659239273883';

  if (!accessToken) return res.json({ error: 'WHATSAPP_ACCESS_TOKEN not set' });

  const hdr = { Authorization: `Bearer ${accessToken}` };
  const results: Record<string, any> = {};

  // Discover WABA ID
  let wabaId = req.body?.wabaId || wabaIdEnv;

  if (!wabaId || wabaId === '987654321098765') {
    // Try to discover from phone number node
    try {
      const phoneRes = await fetch(
        `https://graph.facebook.com/v19.0/${phoneNumberId}?fields=whatsapp_business_account{id}`,
        { headers: hdr }
      );
      const phoneData = await phoneRes.json() as any;
      if (phoneData?.whatsapp_business_account?.id) {
        wabaId = phoneData.whatsapp_business_account.id;
      }
    } catch (_) {}
  }

  // Path 2: business_id → whatsapp_business_accounts
  if (!wabaId || wabaId === '987654321098765') {
    try {
      const bizRes = await fetch(
        `https://graph.facebook.com/v19.0/${BUSINESS_ID}/whatsapp_business_accounts?fields=id,name`,
        { headers: hdr }
      );
      const bizData = await bizRes.json() as any;
      results.fromBusiness = bizData;
      if (bizData?.data?.[0]?.id) wabaId = bizData.data[0].id;
    } catch (e: any) { results.bizError = e.message; }
  }

  if (!wabaId || wabaId === '987654321098765') {
    return res.json({
      error: 'Cannot discover WABA ID automatically. Please provide it in the request body: { wabaId: "your-waba-id" }',
      hint: 'Find WABA ID in: Meta Business Manager → Settings → WhatsApp Accounts, or in the WhatsApp Manager URL',
      discoveryResults: results,
    });
  }

  // Subscribe this app to the WABA
  try {
    const subRes = await fetch(
      `https://graph.facebook.com/v19.0/${wabaId}/subscribed_apps`,
      {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
      }
    );
    const subData = await subRes.json();

    // Also check current subscriptions
    const checkRes = await fetch(
      `https://graph.facebook.com/v19.0/${wabaId}/subscribed_apps`,
      { headers: hdr }
    );
    const checkData = await checkRes.json();

    return res.json({
      wabaId,
      subscribeStatus: subRes.status,
      subscribeResult: subData,
      currentSubscribedApps: checkData,
      discoveryResults: results,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /api/cron/test-send ─────────────────────────────────
router.post('/test-send', async (req: Request, res: Response) => {
  const phone        = req.body?.phone || '919993612014';
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken   = process.env.WHATSAPP_ACCESS_TOKEN;
  const templateName  = req.body?.template || process.env.WHATSAPP_TEMPLATE_NAME || 'bible_quiz_with_readings';
  const langCode      = req.body?.language || (templateName === 'hello_world' ? 'en_US' : 'en');

  // Generate a real JWT flow token (same as sendQuizMessage) so the flow backend can verify it
  let flowToken = 'test-token-debug';
  if (process.env.JWT_SECRET) {
    const jwt = await import('jsonwebtoken');
    flowToken = jwt.default.sign({ phone }, process.env.JWT_SECRET, { expiresIn: '24h' });
  }

  if (!phoneNumberId || !accessToken) {
    return res.json({ error: 'WhatsApp env vars missing' });
  }

  const url = `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`;
  let body: any;

  if (templateName === 'hello_world') {
    body = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: { name: 'hello_world', language: { code: langCode } },
    };
  } else {
    body = {
      messaging_product: 'whatsapp',
      to: phone,
      type: 'template',
      template: {
        name: templateName,
        language: { code: langCode },
        components: [
          { type: 'header', parameters: [{ type: 'text', text: '📖 Bible Quiz Daily — 12 Jul 2026' }] },
          { type: 'body', parameters: [
            { type: 'text', text: 'Ordinary Time, Week 14' },
            { type: 'text', text: 'Genesis 49:29-32 — Jacob charged his sons...' },
            { type: 'text', text: 'Matthew 10:24-33 — A disciple is not above his teacher...' },
            { type: 'text', text: 'Jesus teaches disciples not to fear persecution.' },
            { type: 'text', text: 'Friend' },
          ]},
          ...(req.body?.withFlow === false ? [] : [
            { type: 'button', sub_type: 'flow', index: '0', parameters: [
              { type: 'action', action: { flow_token: flowToken } },
            ]},
          ]),
        ],
      },
    };
  }

  const metaRes = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const metaBody = await metaRes.json();

  return res.json({
    phone, phoneNumberId, templateName, language: langCode,
    metaStatus: metaRes.status, metaOk: metaRes.ok,
    metaResponse: metaBody,
    sentBody: body,
  });
});

// ── POST /api/cron/cleanup-questions ─────────────────────────
// Removes all previous-day questions (whether pending, approved, or rejected)
router.post('/cleanup-questions', async (_req: Request, res: Response) => {
  try {
    const today = getTodayIST();
    const deleted = await cleanupExpiredQuestions(today);
    return res.json({
      success: true,
      today,
      deleted,
      message: `Removed ${deleted} previous-day question(s) before ${today}`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/cron/generate-questions ────────────────────────
router.post('/generate-questions', async (_req: Request, res: Response) => {
  try {
    const today = getTodayIST();
    const deletedOld = await cleanupExpiredQuestions(today);
    const quizDate = getTomorrowIST();
    const { data: existing } = await supabase.from('questions').select('id').eq('quiz_date', quizDate).limit(1);
    if (existing && existing.length > 0) {
      return res.json({
        success: true,
        message: `Questions already exist for ${quizDate} — skipped`,
        quizDate,
        deletedOld,
      });
    }
    const pkg = await generateDailyPackage(quizDate);
    await saveQuestions(pkg.questions, quizDate, pkg.reading);
    return res.json({
      success: true,
      message: `✅ Generated ${pkg.questions.length} question(s) + Gospel reflection for ${quizDate}`,
      quizDate,
      count: pkg.questions.length,
      deletedOld,
      gospelRef: pkg.reading.gospel_ref,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/cron/generate-today ────────────────────────────
// Generates questions + daily Gospel reading/reflections for TODAY (or custom quizDate).
router.post('/generate-today', async (req: Request, res: Response) => {
  try {
    const today = getTodayIST();
    await cleanupExpiredQuestions(today);
    const quizDate = typeof req.body?.quizDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.quizDate)
      ? req.body.quizDate
      : today;

    if (req.body?.force) {
      await supabase.from('questions').delete().eq('quiz_date', quizDate);
    }

    const { data: existing } = await supabase
      .from('questions')
      .select('slot')
      .eq('quiz_date', quizDate)
      .not('status', 'eq', 'rejected');
    const existingSlots = (existing || []).map((q: any) => q.slot);

    const pkg = await generateDailyPackage(quizDate);
    await saveDailyReading(pkg.reading, quizDate);

    if (existingSlots.length >= 3) {
      return res.json({
        success: true,
        message: `All 3 questions already exist for ${quizDate} (refreshed reading & reflection)`,
        quizDate,
        existingSlots,
        gospelRef: pkg.reading.gospel_ref,
      });
    }

    const toSave = pkg.questions.filter((q: any) => !existingSlots.includes(q.slot));
    if (toSave.length === 0) {
      return res.json({
        success: true,
        message: `Nothing new to save for ${quizDate}`,
        quizDate,
        existingSlots,
      });
    }
    await saveQuestions(toSave, quizDate, pkg.reading);
    return res.json({
      success: true,
      message: `✅ Generated ${toSave.length} new question(s) + Gospel reflection for ${quizDate}`,
      quizDate,
      savedSlots: toSave.map((q: any) => q.slot),
      skippedSlots: existingSlots,
      gospelRef: pkg.reading.gospel_ref,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/cron/send-quiz ──────────────────────────────────
// Manual-only + strict approval required:
//   - Rejects automated cron callers missing x-manual-send: true & { manual: true }
//   - Requires >= 1 approved question and 0 pending questions for today
router.post('/send-quiz', async (req: Request, res: Response) => {
  try {
    const isManualSend = req.headers['x-manual-send'] === 'true' && req.body?.manual === true;
    if (!isManualSend) {
      return res.status(403).json({
        success: false,
        manualOnly: true,
        error: 'Automatic WhatsApp sending is disabled. Approve questions and trigger Send manually from the Admin Portal.',
      });
    }

    const today = getTodayIST();
    await cleanupExpiredQuestions(today);

    // Prevent duplicate daily broadcasts
    const sentKey = `sent_quiz_${today}`;
    const [{ data: sentRows }, { data: quizRow }] = await Promise.all([
      supabase.from('app_settings').select('key, value').in('key', ['last_sent_date', sentKey]),
      supabase.from('quizzes').select('published, published_at').eq('quiz_date', today).maybeSingle(),
    ]);

    const alreadySent =
      (sentRows || []).some((r: any) => (r.key === sentKey && Boolean(r.value)) || (r.key === 'last_sent_date' && r.value === today)) ||
      Boolean(quizRow?.published && typeof quizRow.published_at === 'string' && quizRow.published_at.startsWith(today));

    if (alreadySent) {
      return res.status(409).json({
        success: false,
        alreadySent: true,
        error: `Quiz already sent today (${today}). Cannot send again for the same day.`,
      });
    }

    const { data: dayQuestions, error: qError } = await supabase
      .from('questions')
      .select('id, slot, status')
      .eq('quiz_date', today);

    if (qError) {
      return res.status(500).json({ success: false, error: qError.message });
    }

    const pendingQuestions = (dayQuestions || []).filter((q: any) => q.status === 'pending');
    const approvedQuestions = (dayQuestions || []).filter((q: any) => q.status === 'approved');

    if (approvedQuestions.length < 1) {
      return res.status(400).json({
        success: false,
        error: `No approved questions found for ${today}. Approve questions in Question Review before sending.`,
      });
    }

    if (pendingQuestions.length > 0) {
      return res.status(400).json({
        success: false,
        error: `${pendingQuestions.length} question(s) for ${today} are still pending review. Approve or reject all pending questions before sending.`,
      });
    }

    const { data: users, error: uError } = await supabase
      .from('users').select('id, phone, name').eq('status', 'active');
    if (uError || !users) return res.status(500).json({ success: false, error: 'Failed to fetch users' });

    const results = await Promise.allSettled(users.map(u => sendQuizMessage(u.phone, u.name, today)));
    let sent = 0, failed = 0;
    const debugResults: any[] = [];
    results.forEach((result, i) => {
      const user = users[i];
      if (result.status === 'fulfilled') { sent++; debugResults.push({ phone: user.phone, status: 'sent', messageId: result.value }); }
      else { failed++; debugResults.push({ phone: user.phone, status: 'failed', error: result.reason?.message }); }
    });

    const nowIso = new Date().toISOString();
    await supabase.from('quizzes').upsert({ quiz_date: today, published: true, published_at: nowIso }, { onConflict: 'quiz_date' });
    if (sent > 0) {
      await supabase.from('app_settings').upsert([
        { key: sentKey,          value: nowIso, updated_at: nowIso },
        { key: 'last_sent_date', value: today,  updated_at: nowIso },
      ], { onConflict: 'key' });
    }

    return res.json({ success: true, message: `Quiz sent for ${today}`, sent, failed, total: users.length, debug: debugResults });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

async function sendQuizMessage(phone: string, name: string, quizDate: string): Promise<string> {
  const jwt = await import('jsonwebtoken');
  const flowToken = jwt.default.sign({ phone }, process.env.JWT_SECRET!, { expiresIn: '24h' });
  const { data: readings } = await supabase
    .from('daily_readings')
    .select('liturgical_day, gospel, gospel_ref, gospel_text, gospel_theme, reflection_hi, reflection_en')
    .eq('reading_date', quizDate)
    .maybeSingle();
  const firstName = (name || 'Friend').split(' ')[0].slice(0, 40);
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME || 'bible_quiz_with_readings';
  const dateFormatted = new Date(`${quizDate}T12:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
  });
  const clean = (s: string) => s.replace(/[\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const liturgicalDay = clean(readings?.liturgical_day || 'Catholic Daily Mass').slice(0, 70);
  const gospelRef = clean(readings?.gospel_ref || readings?.gospel || '');
  const gospelTheme = clean(readings?.gospel_theme || '');
  // Keep slot 2 focused on today's Gospel (staying well inside Meta's 1,024-char total body cap)
  const gospelFocus = clean(
    gospelTheme || (gospelRef ? `Daily Gospel: ${gospelRef}` : 'Daily Gospel Quiz')
  ).slice(0, 120);
  const gospel = gospelRef
    ? clean(`${gospelRef}${readings?.gospel_text ? ' — ' + readings.gospel_text : ''}`).slice(0, 280)
    : 'Today\'s Gospel reading';
  const reflection = clean(
    readings?.reflection_en || readings?.reflection_hi || readings?.gospel_theme || "Reflect on today's Gospel."
  ).slice(0, 260);
  const response = await fetch(
    `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        messaging_product: 'whatsapp', to: phone, type: 'template',
        template: {
          name: templateName, language: { code: 'en' },
          components: [
            { type: 'header', parameters: [{ type: 'text', text: `📖 Bible Quiz Daily — ${dateFormatted}` }] },
            { type: 'body', parameters: [
              { type: 'text', text: liturgicalDay },
              { type: 'text', text: gospelFocus },
              { type: 'text', text: gospel },
              { type: 'text', text: reflection },
              { type: 'text', text: firstName },
            ]},
            { type: 'button', sub_type: 'flow', index: '0', parameters: [
              { type: 'action', action: { flow_token: flowToken } },
            ]},
          ],
        },
      }),
    }
  );
  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(JSON.stringify(errBody));
  }
  const result = await response.json() as any;
  return result?.messages?.[0]?.id;
}

export default router;
