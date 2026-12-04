// ============================================================
// src/routes/flow.route.ts
// WhatsApp Flow Data Exchange
//   - Primary Mode (1Q Multilingual Catholic Flow):
//     WELCOME (Catholic HI + Roman + NRSVCE EN) -> QUESTION (1/1) -> SUMMARY
//     + Immediate polite WhatsApp feedback message (right or wrong)
//   - Legacy fallback for already-sent 3-question Flow messages
// ============================================================

import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { getTodayIST } from '../utils/date';
import { ensureMultilingualCatholicReading, QuestionI18nMap } from '../services/questionGenerator';
import { transliterateDevanagariToRoman, truncateCleanly } from '../services/catholicBible';

const router = Router();

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

interface FlowRequest {
  version: string;
  action: 'ping' | 'INIT' | 'data_exchange' | 'navigate' | 'BACK' | 'back';
  screen: string;
  data: Record<string, any>;
  flow_token: string;
}

interface DecodedToken {
  phone: string;
  qMode?: '1q' | '3q';
}

function decryptRequest(body: {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
}): { decryptedBody: FlowRequest; aesKey: Buffer; iv: Buffer } {
  const privateKey = process.env.WHATSAPP_FLOW_PRIVATE_KEY!.replace(/\\n/g, '\n');

  const aesKey = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(body.encrypted_aes_key, 'base64')
  );

  const iv = Buffer.from(body.initial_vector, 'base64');
  const encryptedBuffer = Buffer.from(body.encrypted_flow_data, 'base64');
  const TAG_LENGTH = 16;
  const cipherText = encryptedBuffer.subarray(0, -TAG_LENGTH);
  const authTag = encryptedBuffer.subarray(-TAG_LENGTH);

  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  decipher.setAuthTag(authTag);
  const decryptedJSON = Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf-8');
  return { decryptedBody: JSON.parse(decryptedJSON), aesKey, iv };
}

function encryptResponse(response: object, aesKey: Buffer, iv: Buffer): string {
  const flippedIV = Buffer.alloc(iv.length);
  for (let i = 0; i < iv.length; i++) flippedIV[i] = ~iv[i];

  const cipher = crypto.createCipheriv('aes-128-gcm', aesKey, flippedIV);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(response), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return encrypted.toString('base64');
}

async function dbg(step: string, fields: Record<string, string>) {
  try {
    await supabase.from('flow_debug_logs').insert({
      step,
      action: fields.action ?? '',
      screen: fields.screen ?? '',
      body_keys: fields.body_keys ?? '',
      error_msg: fields.error_msg ?? '',
      response_screen: fields.response_screen ?? '',
      notes: fields.notes ?? '',
    });
  } catch {}
}

function cleanSingleLine(s: string): string {
  return String(s || '').replace(/[\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchQuestionI18n(quizDate: string): Promise<{
  options?: QuestionI18nMap;
  explanation_roman?: string;
  explanation_en?: string;
} | null> {
  const { data } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', `question_i18n_${quizDate}`)
    .maybeSingle();
  if (!data?.value) return null;
  try {
    return JSON.parse(String(data.value));
  } catch {
    return null;
  }
}

async function fetchQuestion(today: string, slot: 1 | 2 | 3) {
  const cleanOpt = (s: string) => cleanSingleLine(s) || '--';
  const [{ data, error }, i18n] = await Promise.all([
    supabase
      .from('questions')
      .select('id, slot, category, question_text, question_roman, english_question, option_a, option_b, option_c, option_d, verse_reference, correct_answer, explanation')
      .eq('quiz_date', today)
      .eq('slot', slot)
      .eq('status', 'approved')
      .maybeSingle(),
    slot === 1 ? fetchQuestionI18n(today) : Promise.resolve(null),
  ]);

  if (error || !data) return null;

  const optsI18n = i18n?.options;
  const buildOpt = (key: 'A' | 'B' | 'C' | 'D', rawHi: string) => {
    const entry = optsI18n?.[key];
    const hi = cleanOpt(entry?.hi || rawHi);
    const roman = cleanSingleLine(entry?.roman || transliterateDevanagariToRoman(hi));
    const en = cleanSingleLine(entry?.en || '');
    const title = truncateCleanly(`${key}) ${hi}`, 32);
    const description = truncateCleanly([roman, en].filter(Boolean).join(' • ') || `${key}) ${hi}`, 72);
    const fullLine = `${key}) ${hi}${roman ? ` (${roman}` : ''}${en ? `${roman ? ' / ' : ' ('}${en}` : ''}${roman || en ? ')' : ''}`;
    return { id: key, title, description, fullLine, hi, roman, en };
  };

  const optA = buildOpt('A', data.option_a);
  const optB = buildOpt('B', data.option_b);
  const optC = buildOpt('C', data.option_c);
  const optD = buildOpt('D', data.option_d);

  const qText = cleanSingleLine(data.question_text) || 'प्रश्न उपलब्ध नहीं है।';
  const qRoman = cleanSingleLine(data.question_roman || transliterateDevanagariToRoman(qText));
  const qEnglish = cleanSingleLine(data.english_question || '');

  return {
    q_id: String(data.id),
    q_text: qText,
    q_roman: qRoman || qText,
    q_english: qEnglish || 'Gospel Question',
    q_verse: cleanSingleLine(data.verse_reference) || 'Catholic Gospel',
    options_display: [optA.fullLine, optB.fullLine, optC.fullLine, optD.fullLine].join('\n'),
    q_options_rich: [optA, optB, optC, optD].map(({ id, title, description }) => ({ id, title, description })),
    q_options_simple: [optA, optB, optC, optD].map(({ id, fullLine }) => ({ id, title: truncateCleanly(fullLine, 80) })),
    optionMap: { A: optA, B: optB, C: optC, D: optD } as Record<string, typeof optA>,
    correct_answer: String(data.correct_answer || 'A').toUpperCase(),
    explanation: cleanSingleLine(data.explanation || ''),
    explanation_roman: cleanSingleLine(i18n?.explanation_roman || transliterateDevanagariToRoman(data.explanation || '')),
    explanation_en: cleanSingleLine(i18n?.explanation_en || ''),
  };
}

async function decodeFlowToken(token: string): Promise<DecodedToken | null> {
  try {
    const jwt = await import('jsonwebtoken');
    const decoded = jwt.default.verify(token, process.env.JWT_SECRET!) as DecodedToken;
    return decoded?.phone ? decoded : null;
  } catch {
    return null;
  }
}

/** Immediately send a polite WhatsApp chat message telling the participant right/wrong. */
async function sendAnswerFeedbackWhatsApp(params: {
  phone: string;
  name: string;
  isCorrect: boolean;
  selectedOption: string;
  correctAnswerKey: string;
  correctOptionFull: string;
  verseRef: string;
  explanationHi?: string;
  explanationRoman?: string;
  explanationEn?: string;
}): Promise<void> {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken || !params.phone) return;

  const firstName = (params.name || 'Friend').split(' ')[0];
  const noteParts = [
    params.explanationHi ? params.explanationHi : '',
    params.explanationRoman ? `(${params.explanationRoman})` : '',
    params.explanationEn ? params.explanationEn : '',
  ].filter(Boolean);

  const lines: string[] = [];
  if (params.isCorrect) {
    lines.push(`🙏 *जय येसु / Praise the Lord, ${firstName}!*`);
    lines.push('');
    lines.push(`✅ *बहुत बढ़िया! आपका उत्तर बिल्कुल सही है!*`);
    lines.push(`_(Bahut badhiya! Aapka uttar bilkul sahi hai!)_`);
    lines.push(`*Wonderful! Your answer (${params.selectedOption}) is completely correct!*`);
  } else {
    lines.push(`🙏 *जय येसु / Praise the Lord, ${firstName}!*`);
    lines.push('');
    lines.push(`💛 *भाग लेने के लिए धन्यवाद! इस बार आपका उत्तर सही नहीं था — कोई बात नहीं, कल फिर प्रयास करें!*`);
    lines.push(`_(Bhaag lene ke liye dhanyavaad! Is baar aapka uttar sahi nahi tha — koi baat nahi, kal phir prayaas karein!)_`);
    lines.push(`*Thank you for participating! Unfortunately your answer (${params.selectedOption}) was wrong — don't lose heart, please try again tomorrow!*`);
    lines.push('');
    lines.push(`✅ *सही उत्तर / Sahi Uttar / Correct Answer:*`);
    lines.push(params.correctOptionFull);
  }

  if (params.verseRef) {
    lines.push('');
    lines.push(`📖 *Reference:* ${params.verseRef}`);
  }
  if (noteParts.length > 0) {
    lines.push(`💡 ${noteParts.join('\n')}`);
  }
  lines.push('');
  lines.push(`ईश्वर आपको आशीष दें! God bless you! ✨`);

  try {
    const waRes = await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: params.phone,
        type: 'text',
        text: { body: lines.join('\n').slice(0, 4096) },
      }),
      signal: AbortSignal.timeout(6000),
    });
    const json = await waRes.json().catch(() => ({})) as any;
    await dbg('FEEDBACK_MSG', {
      action: params.isCorrect ? 'right' : 'wrong',
      screen: params.phone,
      error_msg: waRes.ok ? '' : JSON.stringify(json),
      notes: waRes.ok ? `wamid=${json?.messages?.[0]?.id || 'ok'}` : `status=${waRes.status}`,
    });
  } catch (err: any) {
    await dbg('FEEDBACK_ERR', {
      screen: params.phone,
      error_msg: err?.message || String(err),
    });
  }
}

router.get('/test-exchange', async (_req: Request, res: Response) => {
  try {
    const today = getTodayIST();
    const q1 = await fetchQuestion(today, 1);
    const reading = await ensureMultilingualCatholicReading(today);
    return res.json({
      today,
      q1: q1 ? { ...q1, correct_answer: undefined, optionMap: undefined } : null,
      reading,
      questionsFound: q1 ? 1 : 0,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/exchange', async (req: Request, res: Response) => {
  try {
    const bodyKeys = Object.keys(req.body || {}).join(',');
    await dbg('ARRIVED', { body_keys: bodyKeys, action: req.body?.action ?? '' });

    if (req.body?.action === 'ping') {
      await dbg('PLAIN_PING', { action: 'ping', response_screen: 'active' });
      return res.json({ data: { status: 'active' } });
    }

    const { encrypted_flow_data, encrypted_aes_key, initial_vector } = req.body;
    await dbg('PRE_DECRYPT', {
      body_keys: bodyKeys,
      notes: `efdata=${!!encrypted_flow_data} key=${!!encrypted_aes_key} iv=${!!initial_vector}`,
    });

    let decryptedBody: any, aesKey: Buffer, iv: Buffer;
    try {
      ({ decryptedBody, aesKey, iv } = decryptRequest({ encrypted_flow_data, encrypted_aes_key, initial_vector }));
    } catch (decryptErr: any) {
      await dbg('DECRYPT_FAIL', { error_msg: decryptErr.message, body_keys: bodyKeys });
      return res.status(500).json({ error: 'decryption failed', detail: decryptErr.message });
    }

    const { action: rawAction, screen, data: payload, flow_token, version } = decryptedBody as any;
    const action = (rawAction || '').toLowerCase();
    const decodedToken = await decodeFlowToken(flow_token);
    const is1QFlow = decodedToken?.qMode === '1q';

    await dbg('DECRYPTED', {
      action,
      screen: screen ?? '',
      notes: `version=${version} mode=${decodedToken?.qMode || 'legacy'} token=${flow_token ? 'present' : 'MISSING'}`,
    });

    if (action === 'ping') {
      await dbg('ENC_PING', { action: 'ping', response_screen: 'active' });
      return res.send(encryptResponse({ version, data: { status: 'active' } }, aesKey, iv));
    }

    const today = getTodayIST();

    // ── INIT -> WELCOME ─────────────────────────────────────
    if (action === 'init') {
      await dbg('INIT', { action, response_screen: 'WELCOME', notes: `date=${today} mode=${decodedToken?.qMode || 'legacy'}` });
      if (is1QFlow) {
        const reading = await ensureMultilingualCatholicReading(today).catch(() => null);
        const gospelRef = reading?.gospel_ref || "Today's Gospel";
        const gospelRefHi = reading?.gospel_ref_hi || gospelRef;
        const gospelRefRoman = reading?.gospel_ref_roman || '';
        const welcomeData = {
          header_title: `📖 Daily Gospel Quiz — ${today}`,
          passage_intro: `${reading?.liturgical_day || 'Catholic Daily Mass'} • ${gospelRef} (${gospelRefHi}${gospelRefRoman ? ` / ${gospelRefRoman}` : ''})`,
          gospel_hi: `हिन्दी (Catholic Bible):\n${truncateCleanly(reading?.gospel_text_hi || gospelRefHi, 3000)}`,
          gospel_roman: `Hindi Transliteration:\n${truncateCleanly(reading?.gospel_text_roman || gospelRefRoman || gospelRefHi, 3000)}`,
          gospel_en: `English (NRSVCE):\n${truncateCleanly(reading?.gospel_text_en || gospelRef, 3000)}`,
        };
        return res.send(encryptResponse({ version, screen: 'WELCOME', data: welcomeData }, aesKey, iv));
      }
      return res.send(encryptResponse({ version, screen: 'WELCOME', data: {} }, aesKey, iv));
    }

    // ── BACK handlers (prevent errors on back button) ────────
    if (action === 'back') {
      if (screen === 'QUESTION' || screen === 'QUESTION_ONE') {
        const q = await fetchQuestion(today, 1);
        if (screen === 'QUESTION') {
          return res.send(encryptResponse({
            version,
            screen: 'QUESTION',
            data: q
              ? {
                  q_id: q.q_id,
                  q_verse: `📖 ${q.q_verse}`,
                  q_text: q.q_text,
                  q_roman: `🔤 ${q.q_roman}`,
                  q_english: `🇬🇧 ${q.q_english}`,
                  options_display: q.options_display,
                  q_options: q.q_options_rich,
                }
              : {
                  q_id: 'none', q_verse: today, q_text: 'आज का प्रश्न उपलब्ध नहीं है।',
                  q_roman: 'Aaj ka prashn uplabdh nahi hai.', q_english: 'Quiz not available today.',
                  options_display: 'A) --', q_options: [{ id: 'A', title: 'A) --', description: '--' }],
                },
          }, aesKey, iv));
        }
        return res.send(encryptResponse({
          version,
          screen: 'QUESTION_ONE',
          data: q
            ? {
                q_id: q.q_id, q_text: q.q_text,
                q_english: `${q.q_roman}\n${q.q_english}`, q_verse: q.q_verse, q_options: q.q_options_simple,
              }
            : { q_id: '', q_text: 'प्रश्न उपलब्ध नहीं।', q_english: '', q_verse: '', q_options: [] },
        }, aesKey, iv));
      }
      if (screen === 'QUESTION_TWO') {
        const q = await fetchQuestion(today, 2);
        return res.send(encryptResponse({
          version, screen: 'QUESTION_TWO',
          data: q
            ? { q_id: q.q_id, q_text: q.q_text, q_english: `${q.q_roman}\n${q.q_english}`, q_verse: q.q_verse, q_options: q.q_options_simple }
            : { q_id: '', q_text: 'प्रश्न उपलब्ध नहीं।', q_english: '', q_verse: '', q_options: [] },
        }, aesKey, iv));
      }
      if (screen === 'QUESTION_THREE') {
        const q = await fetchQuestion(today, 3);
        return res.send(encryptResponse({
          version, screen: 'QUESTION_THREE',
          data: q
            ? { q_id: q.q_id, q_text: q.q_text, q_english: `${q.q_roman}\n${q.q_english}`, q_verse: q.q_verse, q_options: q.q_options_simple }
            : { q_id: '', q_text: 'प्रश्न उपलब्ध नहीं।', q_english: '', q_verse: '', q_options: [] },
        }, aesKey, iv));
      }
    }

    // ── data_exchange: WELCOME -> QUESTION (or QUESTION_ONE legacy) ──
    if (action === 'data_exchange' && (!screen || screen === 'WELCOME')) {
      await dbg('DE_WELCOME', { action, screen: screen ?? '', notes: `date=${today}` });

      const q1 = await fetchQuestion(today, 1);
      const q2 = is1QFlow ? null : await fetchQuestion(today, 2);
      const maxExpected = is1QFlow || !q2 ? 1 : 3;

      if (decodedToken?.phone) {
        const { data: existingUser } = await supabase
          .from('users').select('id').eq('phone', decodedToken.phone).eq('status', 'active').maybeSingle();
        if (existingUser) {
          const { count } = await supabase
            .from('responses')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', existingUser.id)
            .eq('quiz_date', today);
          if ((count ?? 0) >= maxExpected) {
            await dbg('DE_WELCOME_ALREADY_DONE', { action, notes: `user already completed ${today}` });
            if (is1QFlow) {
              return res.send(encryptResponse({
                version,
                screen: 'SUMMARY',
                data: {
                  result_title: '🙏 आपने आज का क्विज़ पहले ही पूरा कर लिया है।',
                  correct_answer: 'Already Completed / पहले ही पूरा हो गया',
                  explanation: 'Aapne aaj ke prashn ka uttar pehle hi de diya hai. You have already submitted today\'s Gospel answer.',
                  closing_note: 'कल नए सुसमाचार प्रश्न के साथ फिर मिलेंगे! ✨',
                },
              }, aesKey, iv));
            }
            return res.send(encryptResponse({
              version, screen: 'SUMMARY',
              data: {
                score_text: 'आपने आज का क्विज़ पहले ही पूरा कर लिया है।',
                rank_label: '',
                thank_you: 'परिणाम WhatsApp पर भेज दिए गए हैं। कल फिर आएं! 🙏',
              },
            }, aesKey, iv));
          }
        }
      }

      if (is1QFlow) {
        await dbg('DE_WELCOME_Q1_1Q', { action, response_screen: 'QUESTION', notes: `found=${q1 ? 'yes' : 'no'}` });
        const qData = q1
          ? {
              q_id: q1.q_id,
              q_verse: `📖 ${q1.q_verse}`,
              q_text: q1.q_text,
              q_roman: `🔤 ${q1.q_roman}`,
              q_english: `🇬🇧 ${q1.q_english}`,
              options_display: q1.options_display,
              q_options: q1.q_options_rich,
            }
          : {
              q_id: 'none',
              q_verse: today,
              q_text: 'आज का प्रश्न उपलब्ध नहीं है।',
              q_roman: 'Aaj ka prashn uplabdh nahi hai.',
              q_english: 'Quiz question not available today.',
              options_display: 'A) --',
              q_options: [{ id: 'A', title: 'A) --', description: 'Unavailable' }],
            };
        return res.send(encryptResponse({ version, screen: 'QUESTION', data: qData }, aesKey, iv));
      }

      await dbg('DE_WELCOME_Q1', { action, response_screen: 'QUESTION_ONE', notes: `found=${q1 ? 'yes' : 'no'}` });
      const legacyData = q1
        ? {
            q_id: q1.q_id,
            q_text: q1.q_text,
            q_english: `🔤 ${q1.q_roman}\n🇬🇧 ${q1.q_english}`,
            q_verse: q1.q_verse,
            q_options: q1.q_options_simple,
          }
        : {
            q_id: '', q_text: 'आज का प्रश्न उपलब्ध नहीं है।', q_english: 'Quiz not available today.', q_verse: '', q_options: [],
          };
      return res.send(encryptResponse({ version, screen: 'QUESTION_ONE', data: legacyData }, aesKey, iv));
    }

    // ── data_exchange: QUESTION (New 1Q Flow -> save -> polite WA feedback -> SUMMARY) ──
    if (action === 'data_exchange' && screen === 'QUESTION') {
      const { q_id, q_answer } = payload || {};
      const selectedOpt = String(q_answer || '').toUpperCase();
      await dbg('DE_Q_1Q', { action, screen, notes: `q_id=${q_id} answer=${selectedOpt}` });

      const qObj = await fetchQuestion(today, 1);
      const correctKey = (qObj?.correct_answer || 'A').toUpperCase();
      const isCorrect = selectedOpt === correctKey;
      const correctOpt = qObj?.optionMap?.[correctKey];
      const correctFull = correctOpt?.fullLine || `${correctKey}`;

      if (decodedToken?.phone) {
        const { data: user } = await supabase
          .from('users')
          .select('id, name, phone')
          .eq('phone', decodedToken.phone)
          .eq('status', 'active')
          .maybeSingle();

        if (user) {
          const { data: existing } = await supabase
            .from('responses')
            .select('id')
            .eq('user_id', user.id)
            .eq('quiz_date', today)
            .eq('slot', 1)
            .maybeSingle();

          if (!existing && q_id && q_id !== 'none') {
            const qScore = isCorrect ? 1 : 0;
            const pct = isCorrect ? 100 : 0;

            await supabase.from('responses').insert({
              user_id: user.id,
              quiz_date: today,
              question_id: q_id,
              slot: 1,
              selected_option: selectedOpt,
              is_correct: isCorrect,
            });

            const { count: betterCount } = await supabase
              .from('scores')
              .select('*', { count: 'exact', head: true })
              .eq('quiz_date', today)
              .gt('score', qScore);
            const rank = (betterCount ?? 0) + 1;

            const { data: existingScore } = await supabase
              .from('scores')
              .select('id')
              .eq('user_id', user.id)
              .eq('quiz_date', today)
              .maybeSingle();

            if (!existingScore) {
              await supabase.from('scores').insert({
                user_id: user.id,
                quiz_date: today,
                score: qScore,
                percentage: pct,
                rank,
              });
            }
            await supabase.from('users').update({ last_active: new Date().toISOString() }).eq('id', user.id);

            await sendAnswerFeedbackWhatsApp({
              phone: user.phone,
              name: user.name,
              isCorrect,
              selectedOption: selectedOpt,
              correctAnswerKey: correctKey,
              correctOptionFull: correctFull,
              verseRef: qObj?.q_verse || '',
              explanationHi: qObj?.explanation,
              explanationRoman: qObj?.explanation_roman,
              explanationEn: qObj?.explanation_en,
            });
          }
        }
      }

      const summaryData = {
        result_title: isCorrect
          ? '✅ बहुत बढ़िया! सही उत्तर! / Sahi Uttar! / Correct!'
          : '💛 अच्छा प्रयास! उत्तर सही नहीं था / Try Again Tomorrow',
        correct_answer: `सही उत्तर / Correct: ${correctFull}`,
        explanation: truncateCleanly(
          [
            qObj?.explanation,
            qObj?.explanation_roman ? `(${qObj.explanation_roman})` : '',
            qObj?.explanation_en,
          ].filter(Boolean).join('\n') || `📖 ${qObj?.q_verse || today}`,
          1000
        ),
        closing_note: '🙏 धन्यवाद! आपको WhatsApp चैट पर उत्तर का संदेश भेज दिया गया है।',
      };

      await dbg('DE_Q_1Q_RESP', { action, response_screen: 'SUMMARY', notes: `correct=${isCorrect}` });
      return res.send(encryptResponse({ version, screen: 'SUMMARY', data: summaryData }, aesKey, iv));
    }

    // ── LEGACY 3Q handlers (for older open Flow 857151857077759 messages) ──
    if (action === 'data_exchange' && screen === 'QUESTION_ONE') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q1', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      if (decodedToken?.phone) {
        const { data: user } = await supabase.from('users').select('id').eq('phone', decodedToken.phone).eq('status', 'active').maybeSingle();
        if (user) {
          const { data: existing } = await supabase.from('responses').select('id').eq('user_id', user.id).eq('quiz_date', today).eq('slot', 1).maybeSingle();
          if (!existing) {
            const { data: question } = await supabase.from('questions').select('correct_answer').eq('id', q_id).single();
            const isCorrect = (question?.correct_answer || '').toUpperCase() === (q_answer || '').toUpperCase();
            await supabase.from('responses').insert({ user_id: user.id, quiz_date: today, question_id: q_id, slot: 1, selected_option: q_answer, is_correct: isCorrect });
          }
        }
      }

      const q = await fetchQuestion(today, 2);
      const qData = q
        ? { q_id: q.q_id, q_text: q.q_text, q_english: `🔤 ${q.q_roman}\n🇬🇧 ${q.q_english}`, q_verse: q.q_verse, q_options: q.q_options_simple }
        : { q_id: '', q_text: 'प्रश्न 2 उपलब्ध नहीं है।', q_english: '', q_verse: '', q_options: [] };
      return res.send(encryptResponse({ version, screen: 'QUESTION_TWO', data: qData }, aesKey, iv));
    }

    if (action === 'data_exchange' && screen === 'QUESTION_TWO') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q2', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      if (decodedToken?.phone) {
        const { data: user } = await supabase.from('users').select('id').eq('phone', decodedToken.phone).eq('status', 'active').maybeSingle();
        if (user) {
          const { data: existing } = await supabase.from('responses').select('id').eq('user_id', user.id).eq('quiz_date', today).eq('slot', 2).maybeSingle();
          if (!existing) {
            const { data: question } = await supabase.from('questions').select('correct_answer').eq('id', q_id).single();
            const isCorrect = (question?.correct_answer || '').toUpperCase() === (q_answer || '').toUpperCase();
            await supabase.from('responses').insert({ user_id: user.id, quiz_date: today, question_id: q_id, slot: 2, selected_option: q_answer, is_correct: isCorrect });
          }
        }
      }

      const q = await fetchQuestion(today, 3);
      const qData = q
        ? { q_id: q.q_id, q_text: q.q_text, q_english: `🔤 ${q.q_roman}\n🇬🇧 ${q.q_english}`, q_verse: q.q_verse, q_options: q.q_options_simple }
        : { q_id: '', q_text: 'प्रश्न 3 उपलब्ध नहीं है।', q_english: '', q_verse: '', q_options: [] };
      return res.send(encryptResponse({ version, screen: 'QUESTION_THREE', data: qData }, aesKey, iv));
    }

    if (action === 'data_exchange' && screen === 'QUESTION_THREE') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q3', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      let rank = 0;
      let score = 0;
      let totalQ = 3;
      if (decodedToken?.phone) {
        const { data: user } = await supabase.from('users').select('id, name, phone').eq('phone', decodedToken.phone).eq('status', 'active').maybeSingle();
        if (user) {
          const { data: existing3 } = await supabase.from('responses').select('id').eq('user_id', user.id).eq('quiz_date', today).eq('slot', 3).maybeSingle();
          if (!existing3) {
            const { data: question } = await supabase.from('questions').select('correct_answer').eq('id', q_id).single();
            const isCorrect = (question?.correct_answer || '').toUpperCase() === (q_answer || '').toUpperCase();
            await supabase.from('responses').insert({ user_id: user.id, quiz_date: today, question_id: q_id, slot: 3, selected_option: q_answer, is_correct: isCorrect });
          }

          const { data: responses } = await supabase.from('responses').select('is_correct').eq('user_id', user.id).eq('quiz_date', today);
          totalQ = responses?.length || 3;
          score = (responses || []).filter(r => r.is_correct).length;
          const percentage = Math.round((score / totalQ) * 100);

          const { count: betterCount } = await supabase.from('scores').select('*', { count: 'exact', head: true }).eq('quiz_date', today).gt('score', score);
          rank = (betterCount ?? 0) + 1;

          const { data: existingScore } = await supabase.from('scores').select('id').eq('user_id', user.id).eq('quiz_date', today).maybeSingle();
          if (!existingScore) {
            await supabase.from('scores').insert({ user_id: user.id, quiz_date: today, score, percentage, rank });
          }
          await supabase.from('users').update({ last_active: new Date().toISOString() }).eq('id', user.id);

          const firstQ = await fetchQuestion(today, 1);
          const corrOpt = firstQ?.optionMap?.[firstQ.correct_answer]?.fullLine || '';
          await sendAnswerFeedbackWhatsApp({
            phone: user.phone,
            name: user.name,
            isCorrect: score === totalQ,
            selectedOption: `${score}/${totalQ}`,
            correctAnswerKey: firstQ?.correct_answer || '',
            correctOptionFull: corrOpt,
            verseRef: firstQ?.q_verse || '',
          });
        }
      }

      return res.send(encryptResponse({
        version, screen: 'SUMMARY',
        data: {
          score_text: `आपका स्कोर: ${score}/${totalQ} 🙏`,
          rank_label: rank > 0 ? `आज की रैंक: #${rank}` : '',
          thank_you: 'परिणाम WhatsApp पर भेज दिए गए हैं। कल फिर आएं!',
        },
      }, aesKey, iv));
    }

    await dbg('UNHANDLED', { action, screen: screen ?? '', notes: 'no handler matched' });
    return res.send(encryptResponse({ version, screen: 'WELCOME', data: {} }, aesKey, iv));
  } catch (err: any) {
    const errMsg = err?.message ?? String(err);
    await dbg('CATCH_ERROR', {
      error_msg: errMsg,
      notes: `type=${err?.constructor?.name} key=${!!process.env.WHATSAPP_FLOW_PRIVATE_KEY}`,
    }).catch(() => {});
    return res.status(500).json({ error: 'Internal server error', detail: errMsg });
  }
});

export default router;
