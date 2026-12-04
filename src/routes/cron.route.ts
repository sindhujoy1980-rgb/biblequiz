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

async function ensureDailyReadingWithReflections(quizDate: string) {
  const { data: readings } = await supabase
    .from('daily_readings')
    .select('liturgical_day, gospel, gospel_ref, gospel_text, gospel_theme, reflection_hi, reflection_en')
    .eq('reading_date', quizDate)
    .maybeSingle();

  if (readings?.gospel_text && (readings?.reflection_en || readings?.reflection_hi)) {
    return readings;
  }

  // Fallback reflection backfill from approved questions or Gemini if reflection columns are blank
  const { data: qs } = await supabase
    .from('questions')
    .select('verse_reference, english_question, explanation, liturgical_day')
    .eq('quiz_date', quizDate)
    .eq('status', 'approved')
    .order('slot', { ascending: true });

  const firstQ = qs?.[0];
  let generatedRefEn = readings?.reflection_en || readings?.gospel_theme || '';
  let generatedRefHi = readings?.reflection_hi || firstQ?.explanation || '';

  if ((!readings?.reflection_en || !readings?.reflection_hi) && process.env.GEMINI_API_KEY && (readings?.gospel_ref || readings?.gospel || firstQ?.verse_reference)) {
    try {
      const { GoogleGenerativeAI } = await import('@google/generative-ai');
      const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
      const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' });
      const refLabel = readings?.gospel_ref || readings?.gospel || firstQ?.verse_reference;
      const excerpt = (readings?.gospel_text || '').slice(0, 1200);
      const res = await model.generateContent(
        `Write a concise 2-sentence Catholic daily spiritual reflection on ${refLabel}${excerpt ? ` (${excerpt})` : ''}.\nReturn ONLY valid JSON: {"reflection_hi":"...Hindi Devanagari...","reflection_en":"...English..."}`
      );
      const raw = res.response.text().trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
      const parsed = JSON.parse(raw);
      if (parsed.reflection_en) generatedRefEn = parsed.reflection_en;
      if (parsed.reflection_hi) generatedRefHi = parsed.reflection_hi;
    } catch {
      // Keep non-AI fallback cleanly
    }
  }

  if (readings || firstQ) {
    const updated = {
      reading_date:   quizDate,
      liturgical_day: readings?.liturgical_day || firstQ?.liturgical_day || 'Catholic Daily Mass',
      gospel:         readings?.gospel || readings?.gospel_ref || firstQ?.verse_reference || '',
      gospel_ref:     readings?.gospel_ref || readings?.gospel || firstQ?.verse_reference || '',
      gospel_text:    readings?.gospel_text || '',
      gospel_theme:   readings?.gospel_theme || '',
      reflection_hi:  generatedRefHi,
      reflection_en:  generatedRefEn,
    };
    if (updated.gospel_ref) {
      await supabase.from('daily_readings').upsert(updated, { onConflict: 'reading_date' });
    }
    return updated;
  }

  return readings;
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

    // Ensure today's reading + reflections are populated before sending
    await ensureDailyReadingWithReflections(today);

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
// Send files (document/image/audio/video), Gospel reading + reflection, or text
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
      contentType = 'reading_reflection',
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
    if (contentType === 'reading_reflection' && !finalMessageText) {
      const today = getTodayIST();
      const readings = await ensureDailyReadingWithReflections(today);
      const gospelRef = readings?.gospel_ref || readings?.gospel || "Today's Gospel";
      const parts = [
        `✝️ *${readings?.liturgical_day || 'Catholic Daily Mass'}* (${today})`,
        `📖 *Gospel: ${gospelRef}*`,
        readings?.gospel_text ? `\n${readings.gospel_text}` : '',
        readings?.reflection_hi ? `\n🙏 *चिंतन (Reflection):*\n${readings.reflection_hi}` : '',
        readings?.reflection_en ? `\n💡 *Reflection (EN):*\n${readings.reflection_en}` : '',
      ].filter(Boolean);
      finalMessageText = parts.join('\n').trim();
    }

    if ((contentType === 'text' || contentType === 'reading_reflection') && !finalMessageText) {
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
