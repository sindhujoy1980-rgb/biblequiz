// ============================================================
// src/services/questionGenerator.ts
// Generates ONE Gospel MCQ question + Catholic Bible passages:
//   - 1 question per day from today's Catholic Mass Gospel (slot 1)
//   - Question & options in Hindi Devanagari + Roman Hindi transliteration + English
//   - Gospel passage in English (NRSVCE) + Hindi (Catholic Bible) + Roman Hindi transliteration
//   - NO daily reflection
// ============================================================

import { GoogleGenerativeAI } from '@google/generative-ai';
import { createClient } from '@supabase/supabase-js';
import { getTodayIST } from '../utils/date';
import {
  fetchCatholicHindiGospelText,
  fetchNrsvceEnglishGospelText,
  formatHindiGospelRef,
  transliterateDevanagariToRoman,
} from './catholicBible';

const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export interface OptionI18n {
  hi: string;
  roman: string;
  en: string;
}

export interface QuestionI18nMap {
  A: OptionI18n;
  B: OptionI18n;
  C: OptionI18n;
  D: OptionI18n;
}

export interface GeneratedQuestion {
  slot: 1;
  category: 'NT-Gospel';
  question_text: string;       // Hindi Devanagari
  question_roman: string;      // Roman Hindi transliteration
  english_question: string;    // English
  option_a: string;            // Hindi Devanagari
  option_b: string;
  option_c: string;
  option_d: string;
  options_i18n?: QuestionI18nMap;
  correct_answer: 'A' | 'B' | 'C' | 'D';
  verse_reference: string;     // e.g. "मत्ती 9:28 (Matthew 9:28)"
  explanation: string;         // Concise answer explanation (shown after answering)
  explanation_roman?: string;
  explanation_en?: string;
  difficulty: 'easy' | 'medium' | 'hard';
  topic_tag?: string;
  liturgical_day?: string;
  gospel_ref?: string;
}

export interface GeneratedReading {
  liturgical_day: string;
  gospel_ref: string;
  gospel_ref_hi: string;
  gospel_ref_roman: string;
  gospel_text: string;        // English NRSVCE
  gospel_text_hi: string;     // Hindi Catholic Bible
  gospel_text_roman: string;  // Roman Hindi transliteration
  gospel_theme: string;
  source_en: 'NRSVCE' | 'gemini';
  source_hi: 'CatholicHindi(Jayesu)' | 'gemini';
}

export interface DailyPackage {
  questions: GeneratedQuestion[];
  reading: GeneratedReading;
}

type UniversalisCalendarHint = {
  liturgical_day: string;
  gospel_ref: string;
  gospel_theme: string;
};

function decodeHtmlText(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Fetch today's Roman Rite liturgical day & Gospel reference from Universalis. */
async function scrapeUniversalisRef(quizDate: string): Promise<UniversalisCalendarHint | null> {
  try {
    const compact = quizDate.replace(/-/g, '');
    const res = await fetch(`https://universalis.com/${compact}/mass.htm`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BibleQuizBackend/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const html = await res.text();

    const feastMatch = html.match(/<span[^>]*id="feastname"[^>]*>([\s\S]*?)<\/span>/i);
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const liturgical_day = feastMatch
      ? decodeHtmlText(feastMatch[1])
      : h1Match ? decodeHtmlText(h1Match[1]) : 'Ordinary Time';

    const tableRegex = /<table[^>]*class="each"[^>]*>([\s\S]*?)<\/table>/gi;
    let gospel_ref = '';
    let gospelSectionStart = -1;
    let match: RegExpExecArray | null;
    while ((match = tableRegex.exec(html)) !== null) {
      const ths = [...match[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map(m => decodeHtmlText(m[1]));
      if (ths.length >= 2 && ths[0].toLowerCase() === 'gospel' && !gospel_ref) {
        gospel_ref = ths[1];
        gospelSectionStart = match.index + match[0].length;
      }
    }
    if (!gospel_ref) return null;

    let gospel_theme = '';
    if (gospelSectionStart !== -1) {
      const afterGospel = html.slice(gospelSectionStart, gospelSectionStart + 1800);
      const h4Match = afterGospel.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i);
      if (h4Match) gospel_theme = decodeHtmlText(h4Match[1]);
    }

    return { liturgical_day, gospel_ref, gospel_theme };
  } catch (err: any) {
    console.warn('[Universalis] Scrape skipped:', err?.message);
    return null;
  }
}

/** Remove ALL previous-day questions (pending, approved, or rejected) so no stale questions accumulate. */
export async function cleanupExpiredQuestions(todayIST: string = getTodayIST()): Promise<number> {
  const { error, count } = await supabase
    .from('questions')
    .delete({ count: 'exact' })
    .lt('quiz_date', todayIST);

  if (error) {
    console.error('[Cleanup] Failed deleting previous-day questions:', error.message);
    return 0;
  }

  if ((count ?? 0) > 0) {
    console.log(`[Cleanup] Removed ${count} previous-day question(s) before ${todayIST}`);
  }
  return count ?? 0;
}

function parseJsonResponse(raw: string): any {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function buildPrompt(
  quizDate: string,
  hint: UniversalisCalendarHint | null,
  nrsvceText: string | null,
  hindiCatholicText: string | null,
): string {
  const d = new Date(quizDate + 'T12:00:00Z');
  const dateStr = d.toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata',
  });

  const sourceBlock = `
CATHOLIC LECTIONARY DATE: ${dateStr} (${quizDate})
${hint ? `- Liturgical Day: ${hint.liturgical_day}\n- Gospel Reference: ${hint.gospel_ref}` : '- Determine today\'s Roman Rite Catholic Daily Mass Gospel reading.'}
${nrsvceText ? `\nENGLISH CATHOLIC BIBLE (NRSVCE) PASSAGE:\n${nrsvceText}` : ''}
${hindiCatholicText ? `\nHINDI CATHOLIC BIBLE PASSAGE (Camille Bulcke / Catholic Hindi):\n${hindiCatholicText}` : ''}
`.trim();

  return `You are a Catholic Bible quiz expert for an Indian Catholic parish WhatsApp group.
${sourceBlock}

STRICT RULES:
1. Use ONLY the Catholic Bible — English: New Revised Standard Version Catholic Edition (NRSVCE), Hindi: Catholic Hindi Bible (use "ईसा" as in Catholic Hindi Bible, NOT Protestant terms).
2. NO spiritual reflection is needed.
3. Generate EXACTLY ONE (1) MCQ question (slot 1) based strictly on today's Gospel passage above.
4. Provide Hindi Devanagari + natural readable Roman Hindi transliteration + English for BOTH:
   - the question (question_text, question_roman, english_question)
   - ALL FOUR options A, B, C, D (hi, roman, en — keep each option crisp and clear)
   - the concise answer explanation (shown after answering right/wrong)
5. Provide "gospel_text_roman": clean, natural Roman Hindi transliteration matching the Hindi Catholic Gospel passage sentence-for-sentence.
6. If NRSVCE or Hindi Catholic Gospel passage wasn't pre-supplied above, provide it accurately from NRSVCE (English) and Catholic Hindi Bible (Hindi).

Return ONLY a valid JSON object (no markdown fences) in this EXACT structure:
{
  "reading": {
    "liturgical_day": "English liturgical day name",
    "gospel_ref": "English Gospel reference e.g. Matthew 9:27-31",
    "gospel_text_en": "Full or passage NRSVCE English text",
    "gospel_text_hi": "Full Hindi Catholic Bible passage (Devanagari)",
    "gospel_text_roman": "Natural Roman Hindi transliteration of the Hindi Catholic Bible passage",
    "gospel_theme": "One short line identifying today's Gospel passage topic"
  },
  "question": {
    "slot": 1,
    "category": "NT-Gospel",
    "liturgical_day": "Liturgical day in Hindi",
    "gospel_ref": "English Gospel reference",
    "question_text": "Hindi Devanagari question",
    "question_roman": "Roman Hindi transliteration of the question",
    "english_question": "English version of the question",
    "options": {
      "A": { "hi": "विकल्प A", "roman": "Vikalp A", "en": "Option A" },
      "B": { "hi": "विकल्प B", "roman": "Vikalp B", "en": "Option B" },
      "C": { "hi": "विकल्प C", "roman": "Vikalp C", "en": "Option C" },
      "D": { "hi": "विकल्प D", "roman": "Vikalp D", "en": "Option D" }
    },
    "correct_answer": "A",
    "verse_reference": "मत्ती 9:28 (Matthew 9:28)",
    "explanation": "1-2 sentences in Hindi explaining the correct answer",
    "explanation_roman": "1-2 sentences Roman Hindi transliteration of explanation",
    "explanation_en": "1-2 sentences in English explaining the correct answer",
    "difficulty": "easy",
    "topic_tag": "Concise English topic"
  }
}`;
}

function normalizeQuestion(rawQ: any, gospelRefFallback: string): GeneratedQuestion {
  const opts = rawQ?.options || {};
  const opt = (key: 'A' | 'B' | 'C' | 'D', legacyKey: string): OptionI18n => {
    const entry = opts[key] || opts[key.toLowerCase()];
    const hi = String(entry?.hi || rawQ?.[legacyKey] || '').trim() || `विकल्प ${key}`;
    const en = String(entry?.en || '').trim() || `Option ${key}`;
    const roman = String(entry?.roman || '').trim() || transliterateDevanagariToRoman(hi);
    return { hi, roman, en };
  };

  const optA = opt('A', 'option_a');
  const optB = opt('B', 'option_b');
  const optC = opt('C', 'option_c');
  const optD = opt('D', 'option_d');

  const qHi = String(rawQ?.question_text || '').trim();
  const qRoman = String(rawQ?.question_roman || '').trim() || transliterateDevanagariToRoman(qHi);
  const expHi = String(rawQ?.explanation || '').trim();

  return {
    slot: 1,
    category: 'NT-Gospel',
    question_text: qHi,
    question_roman: qRoman,
    english_question: String(rawQ?.english_question || '').trim(),
    option_a: optA.hi,
    option_b: optB.hi,
    option_c: optC.hi,
    option_d: optD.hi,
    options_i18n: { A: optA, B: optB, C: optC, D: optD },
    correct_answer: (['A', 'B', 'C', 'D'].includes(String(rawQ?.correct_answer || '').toUpperCase())
      ? String(rawQ.correct_answer).toUpperCase()
      : 'A') as 'A' | 'B' | 'C' | 'D',
    verse_reference: String(rawQ?.verse_reference || gospelRefFallback || '').trim(),
    explanation: expHi,
    explanation_roman: String(rawQ?.explanation_roman || '').trim() || transliterateDevanagariToRoman(expHi),
    explanation_en: String(rawQ?.explanation_en || '').trim(),
    difficulty: (['easy', 'medium', 'hard'].includes(rawQ?.difficulty) ? rawQ.difficulty : 'medium') as 'easy' | 'medium' | 'hard',
    topic_tag: String(rawQ?.topic_tag || 'Gospel').trim(),
    liturgical_day: String(rawQ?.liturgical_day || '').trim(),
    gospel_ref: String(rawQ?.gospel_ref || gospelRefFallback || '').trim(),
  };
}

function validateQuestion(q: GeneratedQuestion): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const devanagari = /[\u0900-\u097F]/;
  if (!q.question_text?.trim()) errors.push('Missing question_text');
  if (!devanagari.test(q.question_text || '')) errors.push('question_text must be in Devanagari');
  if (!q.question_roman?.trim()) errors.push('Missing question_roman');
  if (!q.english_question?.trim()) errors.push('Missing english_question');
  if (!['A', 'B', 'C', 'D'].includes(q.correct_answer)) errors.push('Invalid correct_answer');
  if (!q.verse_reference?.trim()) errors.push('Missing verse_reference');
  if (!q.option_a || !q.option_b || !q.option_c || !q.option_d) errors.push('Missing options');
  return { valid: errors.length === 0, errors };
}

async function getGeminiModel() {
  const { data: setting } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', 'gemini_key')
    .maybeSingle();
  const key = (typeof setting?.value === 'string' && setting.value.trim()) || process.env.GEMINI_API_KEY || '';
  if (!key) throw new Error('No GEMINI_API_KEY configured');
  const genAI = new GoogleGenerativeAI(key);
  const modelName = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  return genAI.getGenerativeModel({ model: modelName });
}

// ── Main package generator (1 Gospel Question + Multilingual Catholic Passages) ──
export async function generateDailyPackage(quizDate?: string): Promise<DailyPackage> {
  const targetDate = quizDate || getTodayIST();
  const hint = await scrapeUniversalisRef(targetDate);

  // Pre-fetch genuine Catholic texts if Gospel reference is known
  const [nrsvceText, hindiCatholicText] = hint?.gospel_ref
    ? await Promise.all([
        fetchNrsvceEnglishGospelText(hint.gospel_ref),
        fetchCatholicHindiGospelText(hint.gospel_ref),
      ])
    : [null, null];

  const model = await getGeminiModel();
  const prompt = buildPrompt(targetDate, hint, nrsvceText, hindiCatholicText);
  const MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || '3', 10);

  let lastErrors: string[] = [];
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`[Gemini] Attempt ${attempt}/${MAX_RETRIES} for ${targetDate} (1 Catholic Gospel question)`);
    try {
      const result = await model.generateContent(prompt);
      const parsed = parseJsonResponse(result.response.text());

      const rawQ = parsed.question || (Array.isArray(parsed.questions) ? parsed.questions[0] : parsed);
      const rawR = parsed.reading || {};
      const gospelRef = hint?.gospel_ref || rawR.gospel_ref || rawQ?.gospel_ref || '';

      // If Universalis didn't yield gospel_ref beforehand, fetch real NRSVCE + Catholic Hindi now!
      let finalEn = nrsvceText || rawR.gospel_text_en || rawR.gospel_text || '';
      let finalHi = hindiCatholicText || rawR.gospel_text_hi || '';
      let sourceEn: 'NRSVCE' | 'gemini' = nrsvceText ? 'NRSVCE' : 'gemini';
      let sourceHi: 'CatholicHindi(Jayesu)' | 'gemini' = hindiCatholicText ? 'CatholicHindi(Jayesu)' : 'gemini';

      if ((!nrsvceText || !hindiCatholicText) && gospelRef) {
        const [fetchedEn, fetchedHi] = await Promise.all([
          nrsvceText ? Promise.resolve(nrsvceText) : fetchNrsvceEnglishGospelText(gospelRef),
          hindiCatholicText ? Promise.resolve(hindiCatholicText) : fetchCatholicHindiGospelText(gospelRef),
        ]);
        if (fetchedEn) { finalEn = fetchedEn; sourceEn = 'NRSVCE'; }
        if (fetchedHi) { finalHi = fetchedHi; sourceHi = 'CatholicHindi(Jayesu)'; }
      }

      const finalRoman = String(rawR.gospel_text_roman || '').trim() || transliterateDevanagariToRoman(finalHi);
      const { refHi, refRoman } = formatHindiGospelRef(gospelRef);

      const q = normalizeQuestion(rawQ, gospelRef);
      const { valid, errors } = validateQuestion(q);
      if (!valid) {
        lastErrors = errors;
        console.warn('[Gemini] Validation failed:', errors);
        await new Promise(r => setTimeout(r, 1500 * attempt));
        continue;
      }

      const reading: GeneratedReading = {
        liturgical_day: hint?.liturgical_day || rawR.liturgical_day || 'Catholic Daily Mass',
        gospel_ref: gospelRef,
        gospel_ref_hi: refHi,
        gospel_ref_roman: refRoman,
        gospel_text: finalEn,
        gospel_text_hi: finalHi,
        gospel_text_roman: finalRoman,
        gospel_theme: hint?.gospel_theme || rawR.gospel_theme || '',
        source_en: sourceEn,
        source_hi: sourceHi,
      };

      console.log(`[Gemini] ✅ Generated 1 Catholic Gospel question + multilingual readings for ${targetDate} (${reading.gospel_ref})`);
      return { questions: [q], reading };
    } catch (err: any) {
      lastErrors = [err?.message || String(err)];
      console.error(`[Gemini] Attempt ${attempt} error:`, lastErrors[0]);
      await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`[Gemini] Failed to generate 1 Gospel question after retries: ${lastErrors.join('; ')}`);
}

export async function generateDailyQuestions(quizDate?: string): Promise<GeneratedQuestion[]> {
  const pkg = await generateDailyPackage(quizDate);
  return pkg.questions;
}

/** Ensure authentic Catholic NRSVCE (EN) + Catholic Hindi + Roman Transliteration exist for a date. */
export async function ensureMultilingualCatholicReading(quizDate: string): Promise<{
  liturgical_day: string;
  gospel_ref: string;
  gospel_ref_hi: string;
  gospel_ref_roman: string;
  gospel_text_en: string;
  gospel_text_hi: string;
  gospel_text_roman: string;
  gospel_theme: string;
} | null> {
  const [{ data: existingDr }, { data: metaRow }] = await Promise.all([
    supabase
      .from('daily_readings')
      .select('liturgical_day, gospel, gospel_ref, gospel_text, gospel_theme')
      .eq('reading_date', quizDate)
      .maybeSingle(),
    supabase
      .from('app_settings')
      .select('value')
      .eq('key', `reading_multilingual_${quizDate}`)
      .maybeSingle(),
  ]);

  let meta: any = null;
  if (typeof metaRow?.value === 'string' && metaRow.value.trim()) {
    try { meta = JSON.parse(metaRow.value); } catch {}
  }

  let gospelRef = meta?.gospelRef || existingDr?.gospel_ref || existingDr?.gospel || '';
  let liturgicalDay = meta?.liturgicalDay || existingDr?.liturgical_day || '';
  let gospelTheme = meta?.gospelTheme || existingDr?.gospel_theme || '';

  if (!gospelRef) {
    const hint = await scrapeUniversalisRef(quizDate);
    if (hint) {
      gospelRef = hint.gospel_ref;
      liturgicalDay = liturgicalDay || hint.liturgical_day;
      gospelTheme = gospelTheme || hint.gospel_theme;
    }
  }
  if (!gospelRef) return null;

  const needsEn = !meta?.gospelTextEn || meta?.sourceEn !== 'NRSVCE';
  const needsHi = !meta?.gospelTextHi || meta?.sourceHi !== 'CatholicHindi(Jayesu)';

  const [fetchedEn, fetchedHi] = await Promise.all([
    needsEn ? fetchNrsvceEnglishGospelText(gospelRef) : Promise.resolve(meta.gospelTextEn as string),
    needsHi ? fetchCatholicHindiGospelText(gospelRef) : Promise.resolve(meta.gospelTextHi as string),
  ]);

  const gospelTextEn = fetchedEn || meta?.gospelTextEn || existingDr?.gospel_text || '';
  const gospelTextHi = fetchedHi || meta?.gospelTextHi || '';
  let gospelTextRoman = String(meta?.gospelTextRoman || '').trim();

  if (gospelTextHi && (!gospelTextRoman || needsHi)) {
    try {
      const model = await getGeminiModel();
      const trRes = await model.generateContent(
        `Transliterate this Hindi Catholic Bible Gospel passage into clean, natural Roman Hindi (using everyday readable spelling, preserve verse numbers like (27) ...). Return ONLY the plain transliterated text:\n\n${gospelTextHi}`
      );
      const tr = trRes.response.text().trim();
      if (tr && !/[\u0900-\u097F]/.test(tr)) gospelTextRoman = tr;
    } catch {}
    if (!gospelTextRoman) {
      gospelTextRoman = transliterateDevanagariToRoman(gospelTextHi);
    }
  }

  const { refHi, refRoman } = formatHindiGospelRef(gospelRef);
  const updatedMeta = {
    readingDate: quizDate,
    liturgicalDay: liturgicalDay || 'Catholic Daily Mass',
    gospelRef,
    gospelRefHi: refHi,
    gospelRefRoman: refRoman,
    gospelTextEn,
    gospelTextHi,
    gospelTextRoman,
    gospelTheme,
    sourceEn: fetchedEn ? 'NRSVCE' : (meta?.sourceEn || 'gemini'),
    sourceHi: fetchedHi ? 'CatholicHindi(Jayesu)' : (meta?.sourceHi || 'gemini'),
  };

  await Promise.all([
    supabase.from('daily_readings').upsert({
      reading_date: quizDate,
      liturgical_day: updatedMeta.liturgicalDay,
      gospel: gospelRef,
      gospel_ref: gospelRef,
      gospel_text: gospelTextEn,
      gospel_theme: gospelTheme || '',
      reflection_hi: '',
      reflection_en: '',
    }, { onConflict: 'reading_date' }),
    supabase.from('app_settings').upsert({
      key: `reading_multilingual_${quizDate}`,
      value: JSON.stringify(updatedMeta),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'key' }),
  ]);

  return {
    liturgical_day: updatedMeta.liturgicalDay,
    gospel_ref: gospelRef,
    gospel_ref_hi: refHi,
    gospel_ref_roman: refRoman,
    gospel_text_en: gospelTextEn,
    gospel_text_hi: gospelTextHi,
    gospel_text_roman: gospelTextRoman,
    gospel_theme: gospelTheme,
  };
}

// ── Save Catholic Daily Reading (NO Reflection) + Multilingual Metadata ──
export async function saveDailyReading(reading: GeneratedReading, readingDate: string): Promise<void> {
  if (!reading?.gospel_ref) return;

  const meta = {
    readingDate,
    liturgicalDay: reading.liturgical_day || 'Catholic Daily Mass',
    gospelRef: reading.gospel_ref,
    gospelRefHi: reading.gospel_ref_hi,
    gospelRefRoman: reading.gospel_ref_roman,
    gospelTextEn: reading.gospel_text,
    gospelTextHi: reading.gospel_text_hi,
    gospelTextRoman: reading.gospel_text_roman,
    gospelTheme: reading.gospel_theme || '',
    sourceEn: reading.source_en,
    sourceHi: reading.source_hi,
  };

  const [{ error }] = await Promise.all([
    supabase.from('daily_readings').upsert({
      reading_date: readingDate,
      liturgical_day: reading.liturgical_day || '',
      gospel: reading.gospel_ref,
      gospel_ref: reading.gospel_ref,
      gospel_text: reading.gospel_text || '',
      gospel_theme: reading.gospel_theme || '',
      reflection_hi: '',
      reflection_en: '',
    }, { onConflict: 'reading_date' }),
    supabase.from('app_settings').upsert({
      key: `reading_multilingual_${readingDate}`,
      value: JSON.stringify(meta),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'key' }),
  ]);

  if (error) {
    console.error(`[DB] ⚠️ Save daily_readings failed for ${readingDate}: ${error.message}`);
  } else {
    console.log(`[DB] ✅ Saved Catholic Gospel (EN NRSVCE + HI Catholic + Roman) for ${readingDate} (${reading.gospel_ref})`);
  }
}

// ── Save 1 Question to Supabase + Multilingual Options in app_settings ──
export async function saveQuestions(
  questions: GeneratedQuestion[],
  quizDate: string,
  reading?: GeneratedReading,
): Promise<void> {
  const singleQ = questions[0];
  if (!singleQ) throw new Error('No question provided to saveQuestions');

  await supabase
    .from('questions')
    .delete()
    .eq('quiz_date', quizDate)
    .gt('slot', 1);

  const payload = [{
    quiz_date:        quizDate,
    slot:             1,
    category:         singleQ.category,
    question_text:    singleQ.question_text,
    question_roman:   singleQ.question_roman || null,
    english_question: singleQ.english_question || null,
    option_a:         singleQ.option_a,
    option_b:         singleQ.option_b,
    option_c:         singleQ.option_c,
    option_d:         singleQ.option_d,
    correct_answer:   singleQ.correct_answer,
    verse_reference:  singleQ.verse_reference,
    difficulty:       singleQ.difficulty,
    explanation:      singleQ.explanation,
    topic_tag:        singleQ.topic_tag || null,
    liturgical_day:   singleQ.liturgical_day || null,
    status:           'pending',
    generated_by:     'gemini',
  }];

  const { error } = await supabase
    .from('questions')
    .upsert(payload, { onConflict: 'quiz_date,slot' });

  if (error) throw new Error(`[Supabase] Save failed: ${error.message}`);

  await Promise.all([
    supabase.from('quizzes').upsert({ quiz_date: quizDate, published: false }, { onConflict: 'quiz_date' }),
    supabase.from('app_settings').upsert({
      key: `question_i18n_${quizDate}`,
      value: JSON.stringify({
        options: singleQ.options_i18n,
        explanation_roman: singleQ.explanation_roman || '',
        explanation_en: singleQ.explanation_en || '',
      }),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'key' }),
  ]);

  if (reading) {
    await saveDailyReading(reading, quizDate);
  }

  console.log(`[DB] ✅ Saved 1 Catholic Gospel question for ${quizDate} (slot 1)`);
}
