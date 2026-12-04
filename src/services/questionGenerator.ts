// ============================================================
// src/services/questionGenerator.ts
// Generates THREE MCQ questions + daily Gospel reading & reflection
// based on today's Catholic daily Mass Gospel reading:
//   - 3 questions per day: slot 1 (easy), slot 2 (medium), slot 3 (hard)
//   - Trilingual: Roman Hindi + Hindi (Devanagari) + English
//   - Daily Gospel text + Hindi & English reflections saved in daily_readings
// ============================================================

import { GoogleGenerativeAI } from '@google/generative-ai';
import { createClient } from '@supabase/supabase-js';
import { getTodayIST } from '../utils/date';

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export interface GeneratedQuestion {
  slot: 1 | 2 | 3;
  category: 'NT-Gospel';
  question_text: string;       // Hindi Devanagari
  question_roman: string;      // Roman Hindi
  english_question: string;    // English
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_answer: 'A' | 'B' | 'C' | 'D';
  verse_reference: string;     // e.g. "मत्ती 10:37 (Matthew 10:37)"
  explanation: string;         // Hindi explanation
  difficulty: 'easy' | 'medium' | 'hard';
  topic_tag?: string;
  liturgical_day?: string;     // e.g. "14वाँ सामान्य रविवार"
  gospel_ref?: string;         // e.g. "Matthew 10:37-42"
}

export interface GeneratedReading {
  liturgical_day: string;
  gospel_ref: string;
  gospel_text: string;
  gospel_theme: string;
  reflection_hi: string;
  reflection_en: string;
}

export interface DailyPackage {
  questions: GeneratedQuestion[];
  reading: GeneratedReading;
}

type UniversalisGospel = {
  liturgical_day: string;
  gospel_ref: string;
  gospel_theme: string;
  gospel_text: string;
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

/** Scrape Catholic daily Mass Gospel from Universalis so questions match the authoritative calendar. */
async function scrapeUniversalisGospel(quizDate: string): Promise<UniversalisGospel | null> {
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
    let gospel_text = '';
    if (gospelSectionStart !== -1) {
      const afterGospel = html.slice(gospelSectionStart);
      const endIdx = afterGospel.search(/<div[^>]*class="audioclip"|<div[^>]*style="[^"]*border:\s*black|<p[^>]*class="rubric"/i);
      const chunk = endIdx !== -1 ? afterGospel.slice(0, endIdx) : afterGospel.slice(0, 3500);
      const h4Match = chunk.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i);
      if (h4Match) gospel_theme = decodeHtmlText(h4Match[1]);
      const paras = [...chunk.matchAll(/<div[^>]*class="pi?"[^>]*>([\s\S]*?)<\/div>/gi)]
        .map(m => decodeHtmlText(m[1]))
        .filter(Boolean);
      gospel_text = paras.join(' ');
      if (!gospel_theme && gospel_text) gospel_theme = gospel_text.slice(0, 180);
    }

    return { liturgical_day, gospel_ref, gospel_theme, gospel_text };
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

// ── Build prompt ──────────────────────────────────────────────
function buildPrompt(quizDate: string, hint: UniversalisGospel | null): string {
  const d = new Date(quizDate + 'T12:00:00Z');
  const dateStr = d.toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata',
  });

  const hintBlock = hint
    ? `\nAUTHORITATIVE ROMAN RITE GOSPEL FOR ${quizDate}:
- Liturgical Day: ${hint.liturgical_day}
- Gospel Reference: ${hint.gospel_ref}
- Gospel Text Excerpt: ${(hint.gospel_text || hint.gospel_theme || '').slice(0, 1500)}
Use THIS exact Gospel reading for all 3 questions and reflections.\n`
    : '';

  return `You are a Catholic Bible quiz expert for an Indian parish WhatsApp group.
Target Quiz Date: ${dateStr} (${quizDate}).
${hintBlock}
TASK:
1. Based on the Catholic daily Mass Gospel reading for ${quizDate}:
   - Provide today's Gospel reference, concise Gospel reading text, and a short spiritual reflection in both Hindi (Devanagari) and English.
2. Generate EXACTLY THREE MCQ questions based strictly on that Gospel reading:
   - slot 1: easy question (factual - who/what/where directly stated in the verse)
   - slot 2: medium question (requires understanding the passage)
   - slot 3: hard question (deeper meaning, context, or application)

Each question must be in THREE languages:
- question_roman: Roman Hindi transliteration (e.g. "Koun Yesu ke yogya nahi hai?")
- question_text: Hindi Devanagari (e.g. "कौन येसु के योग्य नहीं है?")
- english_question: English (e.g. "Who is not worthy of Jesus?")

RULES for each question:
- All 4 options in Hindi Devanagari
- correct_answer: A, B, C, or D
- verse_reference: Hindi book name + English reference, e.g. "मत्ती 10:37 (Matthew 10:37)"
- explanation: 2-3 sentences in Hindi explaining the correct answer with verse
- liturgical_day: liturgical day name IN HINDI
- gospel_ref: English Gospel reference only
- difficulty: easy / medium / hard (must match slot: slot 1=easy, slot 2=medium, slot 3=hard)
- topic_tag: English keyword for the topic
- category must be "NT-Gospel"
- Each question must reference a DIFFERENT verse from the same Gospel passage

Return ONLY a valid JSON object (no markdown fences, no extra text) in this EXACT structure:
{
  "reading": {
    "liturgical_day": "English liturgical day name",
    "gospel_ref": "English Gospel reference e.g. Matthew 9:27-31",
    "gospel_text": "Key 4-6 verses from today's Gospel reading in English (<=180 words)",
    "gospel_theme": "1 concise sentence summarizing today's Gospel theme in English",
    "reflection_hi": "आज के सुसमाचार पर आधारित 2-3 वाक्यों का आध्यात्मिक चिंतन (Hindi Devanagari)",
    "reflection_en": "2-3 sentence spiritual reflection on today's Gospel for daily life (English)"
  },
  "questions": [
    {
      "slot": 1,
      "category": "NT-Gospel",
      "liturgical_day": "...(Hindi)...",
      "gospel_ref": "...(English)...",
      "question_roman": "...(Roman Hindi)...",
      "question_text": "...(Hindi Devanagari)...",
      "english_question": "...(English)...",
      "option_a": "...(Hindi)...",
      "option_b": "...(Hindi)...",
      "option_c": "...(Hindi)...",
      "option_d": "...(Hindi)...",
      "correct_answer": "A",
      "verse_reference": "...(Hindi + English)...",
      "explanation": "...(Hindi)...",
      "difficulty": "easy",
      "topic_tag": "..."
    },
    { "slot": 2, "difficulty": "medium", ... },
    { "slot": 3, "difficulty": "hard", ... }
  ]
}`;
}

// ── Validate ──────────────────────────────────────────────────
function validate(questions: GeneratedQuestion[]): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(questions) || questions.length !== 3) {
    return { valid: false, errors: [`Must be array of exactly 3 questions, got ${Array.isArray(questions) ? questions.length : 'non-array'}`] };
  }
  const devanagari = /[\u0900-\u097F]/;
  const slots = questions.map(q => q.slot).sort();
  if (JSON.stringify(slots) !== JSON.stringify([1, 2, 3])) {
    errors.push(`Slots must be 1, 2, 3 — got ${slots.join(',')}`);
  }
  questions.forEach((q, i) => {
    if (!q.question_text?.trim())    errors.push(`[${i}] Missing question_text`);
    if (!q.question_roman?.trim())   errors.push(`[${i}] Missing question_roman`);
    if (!q.english_question?.trim()) errors.push(`[${i}] Missing english_question`);
    if (!['A', 'B', 'C', 'D'].includes(q.correct_answer)) errors.push(`[${i}] Invalid correct_answer`);
    if (!q.verse_reference?.trim()) errors.push(`[${i}] Missing verse_reference`);
    if (!devanagari.test(q.question_text || '')) errors.push(`[${i}] question_text not in Devanagari`);
    if (q.category !== 'NT-Gospel') errors.push(`[${i}] category must be NT-Gospel`);
  });
  return { valid: errors.length === 0, errors };
}

// ── Main package generator ────────────────────────────────────
export async function generateDailyPackage(quizDate?: string): Promise<DailyPackage> {
  const targetDate = quizDate || getTodayIST();
  const hint = await scrapeUniversalisGospel(targetDate);
  const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' });
  const prompt = buildPrompt(targetDate, hint);
  const MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || '3');

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`[Gemini] Attempt ${attempt}/${MAX_RETRIES} for ${targetDate} (3 questions + Gospel reflection)`);
    try {
      const result = await model.generateContent(prompt);
      const raw = result.response.text()
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const parsed = JSON.parse(raw);
      const questions: GeneratedQuestion[] = Array.isArray(parsed)
        ? parsed
        : (parsed.questions || []);

      const { valid, errors } = validate(questions);
      if (!valid) { console.error('[Gemini] Validation failed:', errors); continue; }

      questions.sort((a, b) => a.slot - b.slot);

      const rawReading = !Array.isArray(parsed) && parsed.reading ? parsed.reading : {};
      const reading: GeneratedReading = {
        liturgical_day: hint?.liturgical_day || rawReading.liturgical_day || questions[0]?.liturgical_day || '',
        gospel_ref:     hint?.gospel_ref || rawReading.gospel_ref || questions[0]?.gospel_ref || '',
        gospel_text:    hint?.gospel_text || rawReading.gospel_text || '',
        gospel_theme:   hint?.gospel_theme || rawReading.gospel_theme || '',
        reflection_hi:  rawReading.reflection_hi || questions[0]?.explanation || '',
        reflection_en:  rawReading.reflection_en || rawReading.gospel_theme || hint?.gospel_theme || '',
      };

      console.log(`[Gemini] ✅ Generated 3 questions + reflection for ${targetDate} (${reading.gospel_ref})`);
      return { questions, reading };
    } catch (err) {
      console.error(`[Gemini] Attempt ${attempt} error:`, err);
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  throw new Error('[Gemini] Failed to generate 3 questions after all retries');
}

export async function generateDailyQuestions(quizDate?: string): Promise<GeneratedQuestion[]> {
  const pkg = await generateDailyPackage(quizDate);
  return pkg.questions;
}

// ── Save Daily Reading + Reflections to Supabase ──────────────
export async function saveDailyReading(reading: GeneratedReading, readingDate: string): Promise<void> {
  if (!reading?.gospel_ref) return;
  const payload: Record<string, string> = {
    reading_date:   readingDate,
    liturgical_day: reading.liturgical_day || '',
    gospel:         reading.gospel_ref,
    gospel_ref:     reading.gospel_ref,
    gospel_theme:   reading.gospel_theme || '',
    reflection_hi:  reading.reflection_hi || '',
    reflection_en:  reading.reflection_en || '',
  };
  if (reading.gospel_text) payload.gospel_text = reading.gospel_text;

  const { error } = await supabase
    .from('daily_readings')
    .upsert(payload, { onConflict: 'reading_date' });

  if (error) {
    console.error(`[DB] ⚠️ Save daily_readings failed for ${readingDate}: ${error.message}`);
  } else {
    console.log(`[DB] ✅ Saved Gospel reading & reflections for ${readingDate} (${reading.gospel_ref})`);
  }
}

// ── Save Questions to Supabase ────────────────────────────────
export async function saveQuestions(
  questions: GeneratedQuestion[],
  quizDate: string,
  reading?: GeneratedReading,
): Promise<void> {
  const payload = questions.map(q => ({
    quiz_date:        quizDate,
    slot:             q.slot,
    category:         q.category,
    question_text:    q.question_text,
    question_roman:   q.question_roman    || null,
    english_question: q.english_question  || null,
    option_a:         q.option_a,
    option_b:         q.option_b,
    option_c:         q.option_c,
    option_d:         q.option_d,
    correct_answer:   q.correct_answer,
    verse_reference:  q.verse_reference,
    difficulty:       q.difficulty,
    explanation:      q.explanation,
    topic_tag:        q.topic_tag         || null,
    liturgical_day:   q.liturgical_day    || null,
    status:           'pending',
    generated_by:     'gemini',
  }));

  const { error } = await supabase
    .from('questions')
    .upsert(payload, { onConflict: 'quiz_date,slot' });

  if (error) throw new Error(`[Supabase] Save failed: ${error.message}`);

  await supabase
    .from('quizzes')
    .upsert({ quiz_date: quizDate, published: false }, { onConflict: 'quiz_date' });

  if (reading) {
    await saveDailyReading(reading, quizDate);
  }

  console.log(`[DB] ✅ Saved 3 Gospel questions for ${quizDate} (slots 1, 2, 3)`);
}
