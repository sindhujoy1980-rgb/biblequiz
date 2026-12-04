// ============================================================
// src/routes/flow.route.ts
// WhatsApp Flow Data Exchange - 3 QUESTIONS per day
// POST /api/flow/exchange  <- Meta calls this
//
// Flow: WELCOME -> QUESTION_1 -> QUESTION_2 -> QUESTION_3 -> SUMMARY
// - No correct/incorrect shown to user (results announced later)
// - refresh_on_back prevents going back to previous questions
// ============================================================

import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { getTodayIST } from '../utils/date';

const router = Router();

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// -- Types ---------------------------------------------------
interface FlowRequest {
  version: string;
  action: 'ping' | 'INIT' | 'data_exchange' | 'navigate' | 'BACK' | 'back';
  screen: string;
  data: Record<string, any>;
  flow_token: string;
}

// -- Decrypt WhatsApp Flow request ---------------------------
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
  const authTag    = encryptedBuffer.subarray(-TAG_LENGTH);

  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  decipher.setAuthTag(authTag);
  const decryptedJSON = Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf-8');
  return { decryptedBody: JSON.parse(decryptedJSON), aesKey, iv };
}

// -- Encrypt response back to WhatsApp -----------------------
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

// -- Helper: write debug row to Supabase (fail-silently) -----
async function dbg(step: string, fields: Record<string, string>) {
  try {
    await supabase.from('flow_debug_logs').insert({
      step,
      action:          fields.action          ?? '',
      screen:          fields.screen          ?? '',
      body_keys:       fields.body_keys       ?? '',
      error_msg:       fields.error_msg       ?? '',
      response_screen: fields.response_screen ?? '',
      notes:           fields.notes           ?? '',
    });
  } catch (_) { /* silent */ }
}

// -- Fetch APPROVED question by slot for today ---------------
async function fetchQuestion(today: string, slot: 1 | 2 | 3) {
  const cleanOpt = (s: string) => (s || '').replace(/[\n\r\t]/g, ' ').trim() || '--';
  const { data, error } = await supabase
    .from('questions')
    .select('id, slot, category, question_text, english_question, option_a, option_b, option_c, option_d, verse_reference, correct_answer')
    .eq('quiz_date', today)
    .eq('slot', slot)
    .eq('status', 'approved')
    .single();

  if (error || !data) return null;

  return {
    q_id:      String(data.id),
    q_text:    data.question_text    || 'प्रश्न उपलब्ध नहीं है।',
    q_english: data.english_question || '',
    q_verse:   data.verse_reference  || '',
    q_options: [
      { id: 'A', title: `A) ${cleanOpt(data.option_a)}` },
      { id: 'B', title: `B) ${cleanOpt(data.option_b)}` },
      { id: 'C', title: `C) ${cleanOpt(data.option_c)}` },
      { id: 'D', title: `D) ${cleanOpt(data.option_d)}` },
    ],
    correct_answer: data.correct_answer,
  };
}

// -- Diagnostic: GET /api/flow/test-exchange -----------------
router.get('/test-exchange', async (_req: Request, res: Response) => {
  try {
    const today = getTodayIST();
    const q1 = await fetchQuestion(today, 1);
    const q2 = await fetchQuestion(today, 2);
    const q3 = await fetchQuestion(today, 3);
    return res.json({ today, q1: q1 ? { ...q1, correct_answer: undefined } : null, q2: q2 ? { ...q2, correct_answer: undefined } : null, q3: q3 ? { ...q3, correct_answer: undefined } : null, questionsFound: [q1, q2, q3].filter(Boolean).length });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -- Resolve user phone from JWT ------------------------------
async function getUserPhoneFromToken(token: string): Promise<string | null> {
  try {
    const jwt = await import('jsonwebtoken');
    const decoded = jwt.default.verify(token, process.env.JWT_SECRET!) as { phone: string };
    return decoded.phone;
  } catch {
    return null;
  }
}

// -- Main exchange handler ------------------------------------
router.post('/exchange', async (req: Request, res: Response) => {
  try {
    const bodyKeys = Object.keys(req.body || {}).join(',');
    await dbg('ARRIVED', { body_keys: bodyKeys, action: req.body?.action ?? '' });

    // Plain-text ping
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
    await dbg('DECRYPTED', {
      action, screen: screen ?? '',
      notes: `version=${version} token=${flow_token ? 'present' : 'MISSING'}`,
    });

    // Encrypted ping (Meta health check)
    if (action === 'ping') {
      await dbg('ENC_PING', { action: 'ping', response_screen: 'active' });
      return res.send(encryptResponse({ version, data: { status: 'active' } }, aesKey, iv));
    }

    const today = getTodayIST();

    // ── INIT -> WELCOME (static) ─────────────────────────────
    if (action === 'init') {
      await dbg('INIT', { action, response_screen: 'WELCOME', notes: `date=${today}` });
      return res.send(encryptResponse({ version, screen: 'WELCOME', data: {} }, aesKey, iv));
    }

    // ── BACK on QUESTION_TWO -> re-serve QUESTION_TWO (prevent going back) ──
    if (action === 'back' && screen === 'QUESTION_TWO') {
      await dbg('BACK_Q2', { action, screen, notes: 'intercepted, re-serving Q2' });
      const q = await fetchQuestion(today, 2);
      if (!q) return res.send(encryptResponse({ version, screen: 'QUESTION_TWO', data: { q_id: '', q_text: 'प्रश्न उपलब्ध नहीं।', q_english: '', q_verse: '', q_options: [] } }, aesKey, iv));
      const { correct_answer: _, ...qData } = q;
      return res.send(encryptResponse({ version, screen: 'QUESTION_TWO', data: qData }, aesKey, iv));
    }

    // ── BACK on QUESTION_THREE -> re-serve QUESTION_THREE (prevent going back) ──
    if (action === 'back' && screen === 'QUESTION_THREE') {
      await dbg('BACK_Q3', { action, screen, notes: 'intercepted, re-serving Q3' });
      const q = await fetchQuestion(today, 3);
      if (!q) return res.send(encryptResponse({ version, screen: 'QUESTION_THREE', data: { q_id: '', q_text: 'प्रश्न उपलब्ध नहीं।', q_english: '', q_verse: '', q_options: [] } }, aesKey, iv));
      const { correct_answer: _, ...qData } = q;
      return res.send(encryptResponse({ version, screen: 'QUESTION_THREE', data: qData }, aesKey, iv));
    }

    // ── data_exchange: WELCOME "Start Quiz" -> Q1 ───────────
    if (action === 'data_exchange' && (!screen || screen === 'WELCOME')) {
      await dbg('DE_WELCOME', { action, screen: screen ?? '', notes: `date=${today}` });

      // Already-answered guard: if user already has 3 answers today, go to SUMMARY
      const phoneFromToken = await getUserPhoneFromToken(flow_token);
      if (phoneFromToken) {
        const { data: existingUser } = await supabase
          .from('users').select('id').eq('phone', phoneFromToken).eq('status', 'active').single();
        if (existingUser) {
          const { count } = await supabase
            .from('responses')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', existingUser.id)
            .eq('quiz_date', today);
          if ((count ?? 0) >= 3) {
            await dbg('DE_WELCOME_ALREADY_DONE', { action, notes: `user already answered all 3 today` });
            return res.send(encryptResponse({
              version, screen: 'SUMMARY',
              data: {
                score_text: 'आपने आज का क्विज़ पहले ही पूरा कर लिया है।',
                rank_label: '',
                thank_you:  'परिणाम बाद में घोषित किए जाएंगे। कल फिर आएं! 🙏',
              },
            }, aesKey, iv));
          }
        }
      }

      const q = await fetchQuestion(today, 1);
      await dbg('DE_WELCOME_Q1', { action, notes: `found=${q ? 'yes' : 'no'}` });

      const qData = q ? (({ correct_answer: _, ...rest }) => rest)(q) : {
        q_id: '', q_text: 'आज का प्रश्न उपलब्ध नहीं है।', q_english: 'Quiz not available today.', q_verse: '', q_options: [],
      };

      return res.send(encryptResponse({ version, screen: 'QUESTION_ONE', data: qData }, aesKey, iv));
    }

    // ── data_exchange: QUESTION_ONE -> save Q1 -> serve Q2 ────
    if (action === 'data_exchange' && screen === 'QUESTION_ONE') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q1', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      const phone = await getUserPhoneFromToken(flow_token);
      if (phone) {
        const { data: user } = await supabase.from('users').select('id').eq('phone', phone).eq('status', 'active').single();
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
      await dbg('DE_Q1_RESP', { action, response_screen: 'QUESTION_2', notes: `found=${q ? 'yes' : 'no'}` });

      const qData = q ? (({ correct_answer: _, ...rest }) => rest)(q) : {
        q_id: '', q_text: 'प्रश्न 2 उपलब्ध नहीं है।', q_english: '', q_verse: '', q_options: [],
      };
      return res.send(encryptResponse({ version, screen: 'QUESTION_TWO', data: qData }, aesKey, iv));
    }

    // ── data_exchange: QUESTION_TWO -> save Q2 -> serve Q3 ────
    if (action === 'data_exchange' && screen === 'QUESTION_TWO') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q2', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      const phone = await getUserPhoneFromToken(flow_token);
      if (phone) {
        const { data: user } = await supabase.from('users').select('id').eq('phone', phone).eq('status', 'active').single();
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
      await dbg('DE_Q2_RESP', { action, response_screen: 'QUESTION_3', notes: `found=${q ? 'yes' : 'no'}` });

      const qData = q ? (({ correct_answer: _, ...rest }) => rest)(q) : {
        q_id: '', q_text: 'प्रश्न 3 उपलब्ध नहीं है।', q_english: '', q_verse: '', q_options: [],
      };
      return res.send(encryptResponse({ version, screen: 'QUESTION_THREE', data: qData }, aesKey, iv));
    }

    // ── data_exchange: QUESTION_THREE -> save Q3 -> SUMMARY ─────
    if (action === 'data_exchange' && screen === 'QUESTION_THREE') {
      const { q_id, q_answer } = payload || {};
      await dbg('DE_Q3', { action, screen, notes: `q_id=${q_id} answer=${q_answer}` });

      let rank = 0;
      const phone = await getUserPhoneFromToken(flow_token);
      if (phone) {
        const { data: user } = await supabase.from('users').select('id').eq('phone', phone).eq('status', 'active').single();
        if (user) {
          // Save Q3
          const { data: existing3 } = await supabase.from('responses').select('id').eq('user_id', user.id).eq('quiz_date', today).eq('slot', 3).maybeSingle();
          if (!existing3) {
            const { data: question } = await supabase.from('questions').select('correct_answer').eq('id', q_id).single();
            const isCorrect = (question?.correct_answer || '').toUpperCase() === (q_answer || '').toUpperCase();
            await supabase.from('responses').insert({ user_id: user.id, quiz_date: today, question_id: q_id, slot: 3, selected_option: q_answer, is_correct: isCorrect });
          }

          // Tally total score from all 3 slots
          const { data: responses } = await supabase.from('responses').select('is_correct').eq('user_id', user.id).eq('quiz_date', today);
          const score = (responses || []).filter(r => r.is_correct).length;
          const percentage = responses && responses.length > 0 ? Math.round((score / responses.length) * 100) : 0;

          // Rank = number of users whose score is HIGHER than ours + 1
          const { count: betterCount } = await supabase
            .from('scores')
            .select('*', { count: 'exact', head: true })
            .eq('quiz_date', today)
            .gt('score', score);
          rank = (betterCount ?? 0) + 1;

          // Save/update total score (upsert in case of re-submit)
          const { data: existingScore } = await supabase.from('scores').select('id').eq('user_id', user.id).eq('quiz_date', today).maybeSingle();
          if (!existingScore) {
            await supabase.from('scores').insert({ user_id: user.id, quiz_date: today, score, percentage, rank });
          }
          await supabase.from('users').update({ last_active: new Date().toISOString() }).eq('id', user.id);
        }
      }

      await dbg('DE_Q3_RESP', { action, response_screen: 'SUMMARY', notes: `rank=${rank}` });
      return res.send(encryptResponse({
        version, screen: 'SUMMARY',
        data: {
          score_text: 'आपका उत्तर दर्ज हो गया! 🙏',
          rank_label: rank > 0 ? `आज की रैंक: #${rank}` : '',
          thank_you:  'परिणाम बाद में घोषित किए जाएंगे। कल फिर आएं!',
        },
      }, aesKey, iv));
    }

    // Default fallthrough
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
