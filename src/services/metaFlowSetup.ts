// ============================================================
// src/services/metaFlowSetup.ts
// Manages Meta WhatsApp Flow (1-Question Trilingual) & Template
// on the active production WABA owning WHATSAPP_PHONE_NUMBER_ID.
// ============================================================

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export const CLEAN_TEMPLATE_NAME = 'bible_quiz_catholic_gospel_v1';
export const FLOW_ENDPOINT_URI = 'https://biblequiz-five.vercel.app/api/flow/exchange';

export const CATHOLIC_1Q_FLOW_JSON = {
  version: '7.1',
  data_api_version: '3.0',
  routing_model: {
    WELCOME: ['QUESTION', 'SUMMARY'],
    QUESTION: ['SUMMARY'],
    SUMMARY: [],
  },
  screens: [
    {
      id: 'WELCOME',
      title: 'Catholic Gospel Quiz',
      terminal: false,
      data: {
        header_title: { type: 'string', __example__: '📖 Catholic Daily Gospel Quiz' },
        passage_intro: { type: 'string', __example__: 'Matthew 9:27-31 (NRSVCE & Catholic Hindi)' },
        gospel_en: { type: 'string', __example__: 'English (NRSVCE): As Jesus went on from there...' },
        gospel_hi: { type: 'string', __example__: 'हिन्दी (Catholic Bible): ईसा वहाँ से आगे बढ़े...' },
        gospel_roman: { type: 'string', __example__: 'Hindi Transliteration: Isa vahan se aage badhe...' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextHeading', text: '${data.header_title}' },
          { type: 'TextCaption', text: '${data.passage_intro}' },
          { type: 'TextBody', text: '${data.gospel_hi}' },
          { type: 'TextBody', text: '${data.gospel_roman}' },
          { type: 'TextBody', text: '${data.gospel_en}' },
          {
            type: 'Footer',
            label: 'Start Quiz (1 Question) →',
            'on-click-action': {
              name: 'data_exchange',
              payload: {},
            },
          },
        ],
      },
    },
    {
      id: 'QUESTION',
      title: 'Gospel Question (1/1)',
      terminal: false,
      refresh_on_back: true,
      data: {
        q_id: { type: 'string', __example__: 'q-uuid-1' },
        q_verse: { type: 'string', __example__: '📖 मत्ती 9:28 (Matthew 9:28)' },
        q_text: { type: 'string', __example__: 'ईसा ने अन्धों से क्या पूछा?' },
        q_roman: { type: 'string', __example__: '🔤 Isa ne andhon se kya puchha?' },
        q_english: { type: 'string', __example__: '🇬🇧 What did Jesus ask the blind men?' },
        options_display: {
          type: 'string',
          __example__: 'A) क्या तुम्हें विश्वास है? (Kya tumhein vishwas hai? / Do you believe?)\nB) कहाँ जा रहे हो? (Kahan ja rahe ho? / Where are you going?)\nC) क्या चाहते हो? (Kya chahte ho? / What do you want?)\nD) कब से अन्धे हो? (Kab se andhe ho? / How long blind?)',
        },
        q_options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
            },
          },
          __example__: [
            { id: 'A', title: 'A) क्या तुम्हें विश्वास है?', description: 'Kya tumhein vishwas hai? • Do you believe?' },
            { id: 'B', title: 'B) कहाँ जा रहे हो?', description: 'Kahan ja rahe ho? • Where are you going?' },
            { id: 'C', title: 'C) क्या चाहते हो?', description: 'Kya chahte ho? • What do you want?' },
            { id: 'D', title: 'D) कब से अन्धे हो?', description: 'Kab se andhe ho? • How long blind?' },
          ],
        },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextCaption', text: '${data.q_verse}' },
          { type: 'TextHeading', text: '${data.q_text}' },
          { type: 'TextBody', text: '${data.q_roman}' },
          { type: 'TextBody', text: '${data.q_english}' },
          { type: 'TextBody', text: '${data.options_display}' },
          {
            type: 'RadioButtonsGroup',
            name: 'q_answer',
            label: 'अपना उत्तर चुनें / Choose Answer:',
            required: true,
            'data-source': '${data.q_options}',
          },
          {
            type: 'Footer',
            label: 'उत्तर जमा करें / Submit ✓',
            'on-click-action': {
              name: 'data_exchange',
              payload: {
                q_id: '${data.q_id}',
                q_answer: '${form.q_answer}',
              },
            },
          },
        ],
      },
    },
    {
      id: 'SUMMARY',
      title: 'Quiz Result',
      terminal: true,
      data: {
        result_title: { type: 'string', __example__: '✅ बहुत बढ़िया! सही उत्तर! / Correct!' },
        correct_answer: { type: 'string', __example__: 'A) क्या तुम्हें विश्वास है?' },
        explanation: { type: 'string', __example__: 'मत्ती 9:28 के अनुसार ईसा ने उनसे विश्वास के बारे में पूछा।' },
        closing_note: { type: 'string', __example__: '🙏 धन्यवाद! आपको WhatsApp पर उत्तर का संदेश भेज दिया गया है।' },
      },
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextHeading', text: '${data.result_title}' },
          { type: 'TextSubheading', text: '${data.correct_answer}' },
          { type: 'TextBody', text: '${data.explanation}' },
          { type: 'TextCaption', text: '${data.closing_note}' },
        ],
      },
    },
  ],
};

export type MetaQuizConfig = {
  wabaId: string;
  flowId: string;
  flowStatus: string;
  templateName: string;
  templateStatus: string;
  templateLanguage: string;
  updatedAt: string;
};

/** Discover the WABA owning WHATSAPP_PHONE_NUMBER_ID via Meta Business edges. */
export async function discoverProductionWabaId(): Promise<string> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const fallbackWaba = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '913406581789441';
  const BUSINESS_ID = '1428659239273883';

  if (!accessToken || !phoneNumberId) return fallbackWaba;

  const hdr = { Authorization: `Bearer ${accessToken}` };
  const gql = async (url: string) => {
    try {
      const r = await fetch(url, { headers: hdr, signal: AbortSignal.timeout(8000) });
      return await r.json() as any;
    } catch {
      return null;
    }
  };

  const [owned, client, meBiz] = await Promise.all([
    gql(`https://graph.facebook.com/v19.0/${BUSINESS_ID}/owned_whatsapp_business_accounts?fields=id,name`),
    gql(`https://graph.facebook.com/v19.0/${BUSINESS_ID}/client_whatsapp_business_accounts?fields=id,name`),
    gql(`https://graph.facebook.com/v19.0/me/businesses?fields=id,owned_whatsapp_business_accounts{id},client_whatsapp_business_accounts{id}`),
  ]);

  const ids = Array.from(new Set([
    ...(owned?.data || []).map((w: any) => w.id),
    ...(client?.data || []).map((w: any) => w.id),
    ...((meBiz?.data || []).flatMap((b: any) => [
      ...(b.owned_whatsapp_business_accounts?.data || []).map((w: any) => w.id),
      ...(b.client_whatsapp_business_accounts?.data || []).map((w: any) => w.id),
    ])),
    fallbackWaba,
  ].filter(Boolean)));

  for (const wid of ids) {
    const phones = await gql(`https://graph.facebook.com/v19.0/${wid}/phone_numbers?fields=id`);
    if ((phones?.data || []).some((p: any) => String(p.id) === String(phoneNumberId))) {
      return wid;
    }
  }

  return ids[0] || fallbackWaba;
}

export async function getStoredMetaConfig(): Promise<MetaQuizConfig | null> {
  const { data } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', 'meta_quiz_config')
    .maybeSingle();
  if (!data?.value) return null;
  try {
    return JSON.parse(String(data.value)) as MetaQuizConfig;
  } catch {
    return null;
  }
}

/** Create + publish the 1-Question Catholic Flow and submit clean template (no reflection). */
export async function setupMeta1QFlowAndTemplate(options?: { forceNewFlow?: boolean }) {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!accessToken) throw new Error('WHATSAPP_ACCESS_TOKEN missing');

  const wabaId = await discoverProductionWabaId();
  const hdr = { Authorization: `Bearer ${accessToken}` };

  // 1. Check existing flows on WABA
  const flowsRes = await fetch(
    `https://graph.facebook.com/v19.0/${wabaId}/flows?limit=100&fields=id,name,status,validation_errors`,
    { headers: hdr }
  );
  const flowsJson = await flowsRes.json() as any;
  const existingFlows: any[] = flowsJson?.data || [];

  const desiredFlowName = 'Bible_Quiz_Catholic_1Q';
  let flow = !options?.forceNewFlow
    ? existingFlows.find(f => f.name === desiredFlowName && f.status === 'PUBLISHED')
      || existingFlows.find(f => f.name === desiredFlowName)
    : null;

  let flowCreated = false;
  if (!flow) {
    const createRes = await fetch(`https://graph.facebook.com/v19.0/${wabaId}/flows`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: desiredFlowName,
        categories: ['OTHER'],
        endpoint_uri: FLOW_ENDPOINT_URI,
      }),
    });
    const createJson = await createRes.json() as any;
    if (!createRes.ok || !createJson?.id) {
      throw new Error(`Meta create flow failed: ${JSON.stringify(createJson)}`);
    }
    flow = { id: createJson.id, name: desiredFlowName, status: 'DRAFT' };
    flowCreated = true;
  }

  let assetUploadResult: any = null;
  let publishResult: any = null;
  if (flow.status !== 'PUBLISHED') {
    const form = new FormData();
    form.append('name', 'flow.json');
    form.append('asset_type', 'FLOW_JSON');
    form.append(
      'file',
      new Blob([JSON.stringify(CATHOLIC_1Q_FLOW_JSON, null, 2)], { type: 'application/json' }),
      'flow.json'
    );

    const upRes = await fetch(`https://graph.facebook.com/v19.0/${flow.id}/assets`, {
      method: 'POST',
      headers: hdr,
      body: form,
    });
    assetUploadResult = await upRes.json();
    if (!upRes.ok || (assetUploadResult?.validation_errors?.length ?? 0) > 0) {
      throw new Error(`Flow JSON validation/upload error: ${JSON.stringify(assetUploadResult)}`);
    }

    const pubRes = await fetch(`https://graph.facebook.com/v19.0/${flow.id}/publish`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
    });
    publishResult = await pubRes.json();
    if (!pubRes.ok || publishResult?.success === false) {
      throw new Error(`Flow publish failed: ${JSON.stringify(publishResult)}`);
    }
    flow.status = 'PUBLISHED';
  }

  // 2. Check existing template on WABA
  const tplsRes = await fetch(
    `https://graph.facebook.com/v19.0/${wabaId}/message_templates?name=${CLEAN_TEMPLATE_NAME}&fields=id,name,status,language,category,components`,
    { headers: hdr }
  );
  const tplsJson = await tplsRes.json() as any;
  let tpl = (tplsJson?.data || [])[0] || null;
  let templateCreateResult: any = null;

  if (!tpl) {
    const templateBody =
      '✝️ {{1}}\n' +
      '📖 *Gospel:* {{2}}\n\n' +
      '*English (NRSVCE):*\n{{3}}\n\n' +
      '*हिन्दी (Catholic Bible):*\n{{4}}\n\n' +
      '*Hindi Transliteration:*\n{{5}}\n\n' +
      '🙏 *{{6}}*, tap below for today\'s 1 Gospel question!';

    const tplPayload = {
      name: CLEAN_TEMPLATE_NAME,
      category: 'UTILITY',
      language: 'en',
      components: [
        {
          type: 'HEADER',
          format: 'TEXT',
          text: '📖 Bible Quiz Daily — {{1}}',
          example: { header_text: ['4 Dec 2026'] },
        },
        {
          type: 'BODY',
          text: templateBody,
          example: {
            body_text: [[
              'Friday of the 1st Week of Advent',
              'Matthew 9:27-31 (मत्ती 9:27-31)',
              'As Jesus went on from there, two blind men followed him, crying loudly, "Have mercy on us, Son of David!"',
              'ईसा वहाँ से आगे बढ़े और दो अन्धे यह पुकारते हुए उनके पीछे हो लिए, "दाऊद के पुत्र! हम पर दया कीजिये।"',
              'Isa vahan se aage badhe aur do andhe yah pukarte hue unke piche ho liye, "Daud ke putr! Ham par daya kijiye."',
              'Friend',
            ]],
          },
        },
        {
          type: 'FOOTER',
          text: 'Catholic Bible Quiz • Hindi & English',
        },
        {
          type: 'BUTTONS',
          buttons: [
            {
              type: 'FLOW',
              text: 'Answer Quiz (1 Question)',
              flow_id: String(flow.id),
              flow_action: 'NAVIGATE',
              navigate_screen: 'WELCOME',
            },
          ],
        },
      ],
    };

    const createTplRes = await fetch(`https://graph.facebook.com/v19.0/${wabaId}/message_templates`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify(tplPayload),
    });
    templateCreateResult = await createTplRes.json();
    tpl = {
      id: templateCreateResult?.id,
      name: CLEAN_TEMPLATE_NAME,
      status: templateCreateResult?.status || 'PENDING',
      language: 'en',
    };
  }

  const config: MetaQuizConfig = {
    wabaId,
    flowId: String(flow.id),
    flowStatus: String(flow.status || 'PUBLISHED'),
    templateName: CLEAN_TEMPLATE_NAME,
    templateStatus: String(tpl?.status || 'PENDING'),
    templateLanguage: String(tpl?.language || 'en'),
    updatedAt: new Date().toISOString(),
  };

  await supabase.from('app_settings').upsert({
    key: 'meta_quiz_config',
    value: JSON.stringify(config),
    updated_at: config.updatedAt,
  }, { onConflict: 'key' });

  return {
    config,
    flowCreated,
    assetUploadResult,
    publishResult,
    templateCreateResult,
  };
}
