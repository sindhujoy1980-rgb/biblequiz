// ============================================================
// src/routes/cron.route.ts — with WABA re-subscribe endpoint
// ============================================================

import { Router, Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';
import {
  cleanupExpiredQuestions,
  ensureMultilingualCatholicReading,
  generateDailyPackage,
  saveDailyReading,
  saveQuestions,
} from '../services/questionGenerator';
import { truncateCleanly } from '../services/catholicBible';
import {
  CLEAN_TEMPLATE_NAME,
  discoverProductionWabaId,
  getStoredMetaConfig,
  setupMeta1QFlowAndTemplate,
} from '../services/metaFlowSetup';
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

  // 1. Phone number details (only valid fields on WhatsAppBusinessAccountPhoneNumber)
  const phoneData = await gql(
    `https://graph.facebook.com/v19.0/${phoneNumberId}?fields=id,verified_name,display_phone_number,quality_rating,code_verification_status,platform_type,name_status`
  ) as any;

  // 2. Token debug
  const tokenDebug = await gql(
    `https://graph.facebook.com/debug_token?input_token=${accessToken}&access_token=${accessToken}`
  ) as any;

  // 3. Try /me/businesses with owned/client WABAs
  const meBusinesses = await gql(
    `https://graph.facebook.com/v19.0/me/businesses?fields=id,name,owned_whatsapp_business_accounts{id,name},client_whatsapp_business_accounts{id,name}`
  ) as any;

  // 4. Query WABAs via known business_id (correct edge names: owned/client)
  const [bizOwnedWabas, bizClientWabas] = await Promise.all([
    gql(`https://graph.facebook.com/v19.0/${BUSINESS_ID}/owned_whatsapp_business_accounts?fields=id,name`),
    gql(`https://graph.facebook.com/v19.0/${BUSINESS_ID}/client_whatsapp_business_accounts?fields=id,name`),
  ]) as any[];

  // Collect candidate WABAs so we find whichever owns phoneNumberId / bible_quiz_with_readings
  const candidateWabaIds = Array.from(new Set([
    wabaIdEnv,
    ...(bizOwnedWabas?.data || []).map((w: any) => w.id),
    ...(bizClientWabas?.data || []).map((w: any) => w.id),
    ...((meBusinesses?.data || []).flatMap((b: any) => [
      ...(b.owned_whatsapp_business_accounts?.data || []).map((w: any) => w.id),
      ...(b.client_whatsapp_business_accounts?.data || []).map((w: any) => w.id),
    ])),
  ].filter((id: any) => id && id !== '987654321098765')));

  let realWabaId = candidateWabaIds[0] || wabaIdEnv;
  const allWabasSummary: any[] = [];
  for (const wid of candidateWabaIds) {
    const [wInfo, wPhones, wTpls, wFlows] = await Promise.all([
      gql(`https://graph.facebook.com/v19.0/${wid}?fields=id,name,currency,timezone_id,message_template_namespace`),
      gql(`https://graph.facebook.com/v19.0/${wid}/phone_numbers?fields=id,display_phone_number,verified_name`),
      gql(`https://graph.facebook.com/v19.0/${wid}/message_templates?limit=100&fields=id,name,status,language,category,components`),
      gql(`https://graph.facebook.com/v19.0/${wid}/flows?limit=100&fields=id,name,status,categories,endpoint_uri,json_version,validation_errors`),
    ]);
    const hasConfiguredPhone = (wPhones?.data || []).some((p: any) => String(p.id) === String(phoneNumberId));
    if (hasConfiguredPhone) realWabaId = wid;
    allWabasSummary.push({ wid, hasConfiguredPhone, wInfo, wPhones, wTpls, wFlows });
  }

  // 4. App subscriptions (shows what fields the app is subscribed to)
  const appId = tokenDebug?.data?.app_id || tokenDebug?.app_id;
  const appSubs = appId ? await gql(
    `https://graph.facebook.com/v19.0/${appId}/subscriptions`
  ) : null;

  // 5. WABA data (if ID found)
  const matched = allWabasSummary.find(w => w.wid === realWabaId) || allWabasSummary[0];
  const wabaData: any = matched?.wInfo || null;
  const messageTemplates: any = matched?.wTpls || null;
  const flows: any = matched?.wFlows || null;
  let wabaSubsData: any = null;
  const flowAssets: any[] = [];
  let configuredFlowDetails: any = null;
  if (realWabaId && realWabaId !== '987654321098765') {
    wabaSubsData = await gql(`https://graph.facebook.com/v19.0/${realWabaId}/subscribed_apps`);
    const flowList: any[] = [...(flows?.data || [])];
    const cfgFlowId = process.env.WHATSAPP_FLOW_ID;
    if (cfgFlowId && !flowList.some((f: any) => f.id === cfgFlowId)) {
      configuredFlowDetails = await gql(`https://graph.facebook.com/v19.0/${cfgFlowId}?fields=id,name,status,categories,endpoint_uri,json_version,validation_errors`);
      if (configuredFlowDetails?.id) flowList.push(configuredFlowDetails);
    }
    for (const fl of flowList) {
      const assets = await gql(`https://graph.facebook.com/v19.0/${fl.id}/assets`);
      const items: any[] = [];
      for (const a of assets?.data || []) {
        let content: string | null = null;
        if (a.download_url) {
          try { content = await (await fetch(a.download_url)).text(); } catch {}
        }
        items.push({ name: a.name, asset_type: a.asset_type, content });
      }
      flowAssets.push({ flowId: fl.id, flowName: fl.name, assets: items });
    }
  }

  return res.json({
    phoneNumberId,
    configuredWabaId: wabaIdEnv,
    configuredFlowId: process.env.WHATSAPP_FLOW_ID || null,
    configuredTemplateName: process.env.WHATSAPP_TEMPLATE_NAME || 'bible_quiz_with_readings',
    discoveredWabaId: realWabaId,
    candidateWabaIds,
    phoneDetails: phoneData,
    meBusinesses,
    bizOwnedWabas,
    bizClientWabas,
    allWabasSummary,
    tokenDebug: tokenDebug?.data || tokenDebug,
    appSubscriptions: appSubs,
    wabaData,
    wabaSubscribedApps: wabaSubsData,
    messageTemplates,
    flows,
    configuredFlowDetails,
    flowAssets,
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
      message: `✅ Generated ${pkg.questions.length} Catholic Gospel question for ${quizDate}`,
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
// Generates 1 Catholic Gospel question + multilingual Gospel passage for TODAY (NO reflection).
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

    if (existingSlots.includes(1)) {
      return res.json({
        success: true,
        message: `Catholic Gospel question already exists for ${quizDate} (refreshed NRSVCE & Hindi Catholic passage)`,
        quizDate,
        existingSlots,
        gospelRef: pkg.reading.gospel_ref,
      });
    }

    await saveQuestions(pkg.questions, quizDate, pkg.reading);
    return res.json({
      success: true,
      message: `✅ Generated 1 Catholic Gospel question + multilingual reading for ${quizDate}`,
      quizDate,
      savedSlots: [1],
      skippedSlots: existingSlots,
      gospelRef: pkg.reading.gospel_ref,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/cron/setup-meta-quiz ───────────────────────────
// Creates & publishes the 1-question Catholic multilingual WhatsApp Flow + clean template.
router.post('/setup-meta-quiz', async (req: Request, res: Response) => {
  try {
    const forceNewFlow = Boolean(req.body?.forceNewFlow);
    const out = await setupMeta1QFlowAndTemplate({ forceNewFlow });
    return res.json({ success: true, ...out });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── Helper: parse JSON safely from app_settings ─────────────
function parseJsonSetting<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type DeliveredUserRecord = {
  userId: string;
  phone: string;
  name: string;
  sentAt: string;
};

type CustomGroupRecord = {
  id: string;
  name: string;
  description?: string;
  memberIds: string[];
};

async function getDeliveredUsersMap(
  today: string,
  allActiveUsers: Array<{ id: string; phone: string; name: string; joined_date?: string | null }>,
): Promise<Record<string, DeliveredUserRecord>> {
  const sentKey = `sent_quiz_${today}`;
  const usersKey = `sent_quiz_users_${today}`;

  const [{ data: settingRows }, { data: quizRow }] = await Promise.all([
    supabase.from('app_settings').select('key, value').in('key', [sentKey, usersKey]),
    supabase.from('quizzes').select('published, published_at').eq('quiz_date', today).maybeSingle(),
  ]);

  const usersRow = (settingRows || []).find((r: any) => r.key === usersKey);
  const map = parseJsonSetting<Record<string, DeliveredUserRecord>>(usersRow?.value, {});

  // Legacy migration: if today's legacy broadcast ran before per-user tracking existed,
  // mark users who had already joined at that timestamp as sent, leaving newer users unsent.
  if (Object.keys(map).length === 0) {
    const legacyRow = (settingRows || []).find((r: any) => r.key === sentKey);
    const legacyTs =
      (typeof legacyRow?.value === 'string' && legacyRow.value) ||
      (quizRow?.published && typeof quizRow.published_at === 'string' && quizRow.published_at.startsWith(today)
        ? quizRow.published_at
        : '');

    if (legacyTs) {
      const legacyMs = Date.parse(legacyTs);
      for (const u of allActiveUsers) {
        const joinedMs = u.joined_date ? Date.parse(u.joined_date) : 0;
        if (!Number.isNaN(legacyMs) && joinedMs <= legacyMs) {
          map[u.id] = { userId: u.id, phone: u.phone, name: u.name, sentAt: legacyTs };
        }
      }
    }
  }

  return map;
}

// ── POST /api/cron/send-quiz ──────────────────────────────────
// Manual-only + strict approval required + per-user one-time-per-day tracking:
//   - Rejects automated cron callers missing x-manual-send: true & { manual: true }
//   - Requires >= 1 approved question and 0 pending questions for today
//   - Allows sending to newly added / unsent users, custom groups, or specific users
//     without re-sending to users who already received today's quiz.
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
      .from('users')
      .select('id, phone, name, joined_date')
      .eq('status', 'active');
    if (uError || !users) return res.status(500).json({ success: false, error: 'Failed to fetch users' });

    const deliveredMap = await getDeliveredUsersMap(today, users);
    const alreadyDeliveredPhones = new Set(Object.values(deliveredMap).map(d => d.phone));

    const targetType = typeof req.body?.targetType === 'string' ? req.body.targetType : 'unsent';
    const groupId    = typeof req.body?.groupId === 'string' ? req.body.groupId : '';
    const userIdsReq = Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : [];

    let candidateUsers = users;
    if (targetType === 'group') {
      if (!groupId) {
        return res.status(400).json({ success: false, error: 'groupId is required when targetType is "group".' });
      }
      const { data: grpSetting } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'custom_groups')
        .maybeSingle();
      const groups = parseJsonSetting<CustomGroupRecord[]>(grpSetting?.value, []);
      const group = groups.find(g => g.id === groupId);
      if (!group) {
        return res.status(404).json({ success: false, error: 'Custom group not found.' });
      }
      const memberSet = new Set(group.memberIds || []);
      candidateUsers = users.filter(u => memberSet.has(u.id));
    } else if (targetType === 'users') {
      if (userIdsReq.length === 0) {
        return res.status(400).json({ success: false, error: 'userIds must contain at least one user ID.' });
      }
      const idSet = new Set(userIdsReq);
      candidateUsers = users.filter(u => idSet.has(u.id));
    }

    if (candidateUsers.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No active users matched the selected target.',
      });
    }

    const eligibleUsers = candidateUsers.filter(
      u => !deliveredMap[u.id] && !alreadyDeliveredPhones.has(u.phone)
    );
    const skippedAlreadySent = candidateUsers.length - eligibleUsers.length;

    if (eligibleUsers.length === 0) {
      return res.status(409).json({
        success: false,
        alreadySent: true,
        skippedAlreadySent,
        error: `All ${candidateUsers.length} selected user(s) already received today's quiz (${today}). Add a new user or pick a group with unsent members.`,
      });
    }

    // Ensure today's Catholic Gospel (EN NRSVCE + HI Catholic + Transliteration) is ready
    await ensureMultilingualCatholicReading(today);

    const results = await Promise.allSettled(eligibleUsers.map(u => sendQuizMessage(u.phone, u.name, today)));
    let sent = 0, failed = 0;
    const debugResults: any[] = [];
    const nowIso = new Date().toISOString();
    const sentUsers: Array<{ id: string; name: string; phone: string }> = [];

    results.forEach((result, i) => {
      const user = eligibleUsers[i];
      if (result.status === 'fulfilled') {
        sent++;
        sentUsers.push({ id: user.id, name: user.name, phone: user.phone });
        deliveredMap[user.id] = { userId: user.id, phone: user.phone, name: user.name, sentAt: nowIso };
        debugResults.push({ id: user.id, name: user.name, phone: user.phone, status: 'sent', messageId: result.value });
      } else {
        failed++;
        debugResults.push({ id: user.id, name: user.name, phone: user.phone, status: 'failed', error: result.reason?.message });
      }
    });

    await supabase.from('quizzes').upsert({ quiz_date: today, published: true, published_at: nowIso }, { onConflict: 'quiz_date' });
    if (sent > 0) {
      await supabase.from('app_settings').upsert([
        { key: `sent_quiz_${today}`,       value: nowIso, updated_at: nowIso },
        { key: `sent_quiz_users_${today}`, value: JSON.stringify(deliveredMap), updated_at: nowIso },
        { key: 'last_sent_date',           value: today,  updated_at: nowIso },
      ], { onConflict: 'key' });
    }

    return res.json({
      success: true,
      message: `Quiz sent to ${sent} user(s) for ${today}`,
      sent,
      failed,
      skippedAlreadySent,
      total: eligibleUsers.length,
      sentUsers,
      debug: debugResults,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /api/cron/send-group-content ────────────────────────
// Send files (document/image/audio/video), Gospel reading, or text
// to a Custom Group, selected users, or all active users.
router.post('/send-group-content', async (req: Request, res: Response) => {
  try {
    const isManualSend = req.headers['x-manual-send'] === 'true' && req.body?.manual === true;
    if (!isManualSend) {
      return res.status(403).json({
        success: false,
        error: 'Manual authorization required to send WhatsApp group content.',
      });
    }

    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken   = process.env.WHATSAPP_ACCESS_TOKEN;
    if (!phoneNumberId || !accessToken) {
      return res.status(500).json({ success: false, error: 'WhatsApp credentials missing on backend.' });
    }

    const {
      targetType = 'group',
      groupId = '',
      userIds = [],
      contentType = 'reading',
      text = '',
      caption = '',
      mediaType = 'document',
      mediaUrl = '',
      fileBase64 = '',
      fileName = '',
      mimeType = 'application/pdf',
      templateName = '',
      templateLanguage = 'en',
    } = req.body || {};

    const { data: users, error: uError } = await supabase
      .from('users')
      .select('id, phone, name')
      .eq('status', 'active');
    if (uError || !users) {
      return res.status(500).json({ success: false, error: 'Failed to fetch active users' });
    }

    let recipients = users;
    let targetLabel = 'All active users';

    if (targetType === 'group_bridge') {
      const { data: bridgeRow } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'whatsapp_group_bridge')
        .maybeSingle();
      let bridgeCfg: { enabled?: boolean; webhookUrl?: string; groupJid?: string; secret?: string } = {};
      if (typeof bridgeRow?.value === 'string' && bridgeRow.value.trim()) {
        try { bridgeCfg = JSON.parse(bridgeRow.value); } catch {}
      }
      if (!bridgeCfg?.webhookUrl) {
        return res.status(400).json({
          success: false,
          error: 'No WhatsApp Group Bridge Webhook configured in Settings. Use "Share to WhatsApp Group" / "Copy" or configure a group bridge webhook in Settings.',
        });
      }
      const bridgeBodyText = String(text || caption || '').trim();
      const bRes = await fetch(bridgeCfg.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(bridgeCfg.secret ? { 'x-webhook-secret': bridgeCfg.secret, Authorization: `Bearer ${bridgeCfg.secret}` } : {}),
        },
        body: JSON.stringify({
          groupId: bridgeCfg.groupJid || '',
          to: bridgeCfg.groupJid || '',
          message: bridgeBodyText,
          text: bridgeBodyText,
          contentType,
          mediaUrl: mediaUrl || undefined,
          fileName: fileName || undefined,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const bJson = await bRes.json().catch(() => ({}));
      if (!bRes.ok) {
        return res.status(502).json({ success: false, error: `Group bridge returned ${bRes.status}: ${JSON.stringify(bJson)}` });
      }
      return res.json({
        success: true,
        targetLabel: bridgeCfg.groupJid || 'Common WhatsApp Group Bridge',
        contentType,
        sent: 1,
        failed: 0,
        total: 1,
        results: [{ id: 'bridge', name: 'WhatsApp Group Bridge', phone: bridgeCfg.groupJid || 'group', status: 'sent', response: bJson }],
      });
    }

    if (targetType === 'group') {
      if (!groupId) return res.status(400).json({ success: false, error: 'groupId is required' });
      const { data: grpSetting } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'custom_groups')
        .maybeSingle();
      const groups = parseJsonSetting<CustomGroupRecord[]>(grpSetting?.value, []);
      const group = groups.find(g => g.id === groupId);
      if (!group) return res.status(404).json({ success: false, error: 'Group not found' });
      const memberSet = new Set(group.memberIds || []);
      recipients = users.filter(u => memberSet.has(u.id));
      targetLabel = group.name;
    } else if (targetType === 'users') {
      const idSet = new Set((Array.isArray(userIds) ? userIds : []).map(String));
      recipients = users.filter(u => idSet.has(u.id));
      targetLabel = `${recipients.length} selected user(s)`;
    }

    if (recipients.length === 0) {
      return res.status(400).json({
        success: false,
        error: `No active recipients found in ${targetLabel}.`,
      });
    }

    const validMediaTypes = new Set(['document', 'image', 'audio', 'video']);
    const resolvedMediaType = validMediaTypes.has(mediaType) ? mediaType : 'document';

    let uploadedMediaId = '';
    if (contentType === 'file') {
      if (!fileBase64 && !mediaUrl) {
        return res.status(400).json({ success: false, error: 'Provide either an uploaded file or a public HTTPS file URL.' });
      }
      if (fileBase64) {
        const cleanB64 = String(fileBase64).replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(cleanB64, 'base64');
        const form = new FormData();
        form.append('messaging_product', 'whatsapp');
        form.append('file', new Blob([buffer], { type: mimeType || 'application/octet-stream' }), fileName || 'attachment');

        const uploadRes = await fetch(
          `https://graph.facebook.com/v19.0/${phoneNumberId}/media`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}` },
            body: form,
            signal: AbortSignal.timeout(25000),
          }
        );
        const uploadJson = await uploadRes.json() as any;
        if (!uploadRes.ok || !uploadJson?.id) {
          return res.status(502).json({
            success: false,
            error: `Meta media upload failed: ${JSON.stringify(uploadJson)}`,
          });
        }
        uploadedMediaId = String(uploadJson.id);
      }
    }

    let finalMessageText = String(text || '').trim();
    if ((contentType === 'reading' || contentType === 'reading_reflection') && !finalMessageText) {
      const today = getTodayIST();
      const readings = await ensureMultilingualCatholicReading(today);
      const gospelRef = readings?.gospel_ref || "Today's Gospel";
      const gospelRefHi = readings?.gospel_ref_hi || '';
      const parts = [
        `✝️ *${readings?.liturgical_day || 'Catholic Daily Mass'}* (${today})`,
        `📖 *Gospel:* ${gospelRef}${gospelRefHi ? ` / ${gospelRefHi}` : ''}`,
        readings?.gospel_text_hi ? `\n*हिन्दी (Catholic Bible):*\n${readings.gospel_text_hi}` : '',
        readings?.gospel_text_roman ? `\n*Hindi Transliteration:*\n${readings.gospel_text_roman}` : '',
        readings?.gospel_text_en ? `\n*English (NRSVCE):*\n${readings.gospel_text_en}` : '',
      ].filter(Boolean);
      finalMessageText = parts.join('\n').trim();
    }

    if ((contentType === 'text' || contentType === 'reading' || contentType === 'reading_reflection') && !finalMessageText) {
      return res.status(400).json({ success: false, error: 'Message content cannot be empty.' });
    }

    const sendToPhone = async (phone: string): Promise<string> => {
      let payload: Record<string, any>;
      if (contentType === 'file') {
        const mediaObj: Record<string, string> = uploadedMediaId
          ? { id: uploadedMediaId }
          : { link: String(mediaUrl).trim() };
        if (resolvedMediaType === 'document' && fileName) mediaObj.filename = String(fileName);

        if (templateName && (resolvedMediaType === 'document' || resolvedMediaType === 'image' || resolvedMediaType === 'video')) {
          const components: any[] = [
            { type: 'header', parameters: [{ type: resolvedMediaType, [resolvedMediaType]: mediaObj }] },
          ];
          if (caption) {
            components.push({ type: 'body', parameters: [{ type: 'text', text: String(caption).slice(0, 1000) }] });
          }
          payload = {
            messaging_product: 'whatsapp',
            to: phone,
            type: 'template',
            template: {
              name: String(templateName).trim(),
              language: { code: String(templateLanguage || 'en') },
              components,
            },
          };
        } else {
          if (caption && resolvedMediaType !== 'audio') mediaObj.caption = String(caption).slice(0, 1024);
          payload = {
            messaging_product: 'whatsapp',
            to: phone,
            type: resolvedMediaType,
            [resolvedMediaType]: mediaObj,
          };
        }
      } else {
        payload = {
          messaging_product: 'whatsapp',
          to: phone,
          type: 'text',
          text: { preview_url: true, body: finalMessageText.slice(0, 4096) },
        };
      }

      const waRes = await fetch(
        `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12000),
        }
      );
      const waJson = await waRes.json().catch(() => ({})) as any;
      if (!waRes.ok) {
        const errCode = waJson?.error?.code;
        const errMsg  = waJson?.error?.message || JSON.stringify(waJson);
        if (errCode === 131047) {
          throw new Error('Meta #131047: 24-hour reply window closed for this user (send a template first or have the user reply/complete today\'s Flow).');
        }
        throw new Error(errMsg);
      }
      return String(waJson?.messages?.[0]?.id || 'sent');
    };

    const settled = await Promise.allSettled(recipients.map(u => sendToPhone(u.phone)));
    let sent = 0;
    let failed = 0;
    const debugResults: any[] = [];

    settled.forEach((result, idx) => {
      const u = recipients[idx];
      if (result.status === 'fulfilled') {
        sent++;
        debugResults.push({ id: u.id, name: u.name, phone: u.phone, status: 'sent', messageId: result.value });
      } else {
        failed++;
        debugResults.push({ id: u.id, name: u.name, phone: u.phone, status: 'failed', error: result.reason?.message });
      }
    });

    return res.json({
      success: sent > 0,
      targetLabel,
      contentType,
      mediaId: uploadedMediaId || undefined,
      sent,
      failed,
      total: recipients.length,
      results: debugResults,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

async function resolveActiveMeta1QConfig(): Promise<{
  wabaId: string;
  flowId: string;
  templateName: string;
  templateApproved: boolean;
  templateLanguage: string;
}> {
  let cfg = await getStoredMetaConfig();
  if (!cfg || cfg.flowStatus !== 'PUBLISHED') {
    const setupRes = await setupMeta1QFlowAndTemplate();
    cfg = setupRes.config;
  } else if (cfg.templateStatus !== 'APPROVED' && process.env.WHATSAPP_ACCESS_TOKEN) {
    // Re-check live approval status on Meta
    try {
      const wabaId = cfg.wabaId || (await discoverProductionWabaId());
      const tplRes = await fetch(
        `https://graph.facebook.com/v19.0/${wabaId}/message_templates?name=${CLEAN_TEMPLATE_NAME}&fields=status,language`,
        { headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` }, signal: AbortSignal.timeout(5000) }
      );
      const tplJson = await tplRes.json() as any;
      const tpl = (tplJson?.data || [])[0];
      if (tpl?.status && tpl.status !== cfg.templateStatus) {
        cfg = { ...cfg, templateStatus: tpl.status, templateLanguage: tpl.language || 'en', updatedAt: new Date().toISOString() };
        await supabase.from('app_settings').upsert({
          key: 'meta_quiz_config',
          value: JSON.stringify(cfg),
          updated_at: cfg.updatedAt,
        }, { onConflict: 'key' });
      }
    } catch {}
  }

  return {
    wabaId: cfg.wabaId,
    flowId: cfg.flowId,
    templateName: cfg.templateName || CLEAN_TEMPLATE_NAME,
    templateApproved: cfg.templateStatus === 'APPROVED',
    templateLanguage: cfg.templateLanguage || 'en',
  };
}

async function sendQuizMessage(phone: string, name: string, quizDate: string): Promise<string> {
  const jwt = await import('jsonwebtoken');
  const flowToken = jwt.default.sign({ phone, qMode: '1q' }, process.env.JWT_SECRET!, { expiresIn: '24h' });

  const [readings, metaCfg] = await Promise.all([
    ensureMultilingualCatholicReading(quizDate),
    resolveActiveMeta1QConfig(),
  ]);

  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID!;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN!;
  const firstName = (name || 'Friend').split(' ')[0].slice(0, 40);
  const dateFormatted = new Date(`${quizDate}T12:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
  });

  const clean = (s: string) => String(s || '').replace(/[\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const liturgicalDay = clean(readings?.liturgical_day || 'Catholic Daily Mass').slice(0, 80);
  const gospelRef = clean(readings?.gospel_ref || "Today's Gospel");
  const gospelRefFull = clean(`${gospelRef}${readings?.gospel_ref_hi ? ` (${readings.gospel_ref_hi})` : ''}`).slice(0, 90);

  const enPassageFull = readings?.gospel_text_en || gospelRef;
  const hiPassageFull = readings?.gospel_text_hi || readings?.gospel_ref_hi || gospelRef;
  const romanPassageFull = readings?.gospel_text_roman || readings?.gospel_ref_roman || '';

  // 1. If our clean no-reflection template is APPROVED on Meta, send it!
  if (metaCfg.templateApproved) {
    // Balance lengths carefully inside Meta's 1,024-char template body cap
    const enSnippet = truncateCleanly(clean(enPassageFull), 205);
    const hiSnippet = truncateCleanly(clean(hiPassageFull), 205);
    const romanSnippet = truncateCleanly(clean(romanPassageFull || hiSnippet), 205);

    const response = await fetch(
      `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: phone,
          type: 'template',
          template: {
            name: metaCfg.templateName,
            language: { code: metaCfg.templateLanguage || 'en' },
            components: [
              { type: 'header', parameters: [{ type: 'text', text: dateFormatted }] },
              {
                type: 'body',
                parameters: [
                  { type: 'text', text: liturgicalDay },
                  { type: 'text', text: gospelRefFull },
                  { type: 'text', text: enSnippet || gospelRef },
                  { type: 'text', text: hiSnippet || gospelRefFull },
                  { type: 'text', text: romanSnippet || gospelRefFull },
                  { type: 'text', text: firstName },
                ],
              },
              {
                type: 'button',
                sub_type: 'flow',
                index: '0',
                parameters: [{ type: 'action', action: { flow_token: flowToken } }],
              },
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
    return String(result?.messages?.[0]?.id || 'sent');
  }

  // 2. Fallback while template is pending Meta review: try free-form full passage + interactive 1Q Flow (works inside 24h window)
  const fullChatMsg = [
    `📖 *Bible Quiz Daily — ${dateFormatted}*`,
    `✝️ ${liturgicalDay}`,
    `📖 *Gospel:* ${gospelRefFull}`,
    '',
    `*हिन्दी (Catholic Bible):*`,
    truncateCleanly(hiPassageFull, 1100),
    '',
    `*Hindi Transliteration:*`,
    truncateCleanly(romanPassageFull || hiPassageFull, 1100),
    '',
    `*English (NRSVCE):*`,
    truncateCleanly(enPassageFull, 1100),
  ].join('\n').slice(0, 4096);

  const textRes = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { body: fullChatMsg },
    }),
  });
  if (!textRes.ok) {
    const errJson = await textRes.json().catch(() => ({})) as any;
    if (errJson?.error?.code === 131047) {
      throw new Error(
        `Meta template "${metaCfg.templateName}" is still pending Meta approval (~1-5 min) and the 24h reply window is closed for ${phone}. Please retry shortly once Meta approves the template.`
      );
    }
    throw new Error(JSON.stringify(errJson));
  }

  const flowRes = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'interactive',
      interactive: {
        type: 'flow',
        header: { type: 'text', text: `📖 ${gospelRef}` },
        body: { text: `नमस्ते ${firstName}! 🙏\nTap below to answer today's 1 Gospel question (Hindi + Transliteration + English).` },
        footer: { text: 'Catholic Bible Quiz Daily' },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: flowToken,
            flow_id: metaCfg.flowId,
            flow_cta: 'Start Quiz / शुरू करें',
            flow_action: 'navigate',
            flow_action_payload: { screen: 'WELCOME' },
          },
        },
      },
    }),
  });
  if (!flowRes.ok) {
    const errBody = await flowRes.json().catch(() => ({}));
    throw new Error(JSON.stringify(errBody));
  }
  const flowJson = await flowRes.json() as any;
  return String(flowJson?.messages?.[0]?.id || 'sent');
}

export default router;
