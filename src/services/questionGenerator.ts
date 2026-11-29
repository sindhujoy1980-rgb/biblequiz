// ============================================================
// src/services/questionGenerator.ts
// Generates THREE MCQ questions based on today's Catholic daily
// Mass readings (Gospel), matching the St. Chavara Church model:
//   - 3 questions per day: slot 1 (easy), slot 2 (medium), slot 3 (hard)
//   - Trilingual: Roman Hindi + Hindi (Devanagari) + English
// ============================================================

import { GoogleGenerativeAI } from '@google/generative-ai';
import { createClient } from '@supabase/supabase-js';

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);
const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export interface GeneratedQuestion {
  slot: 1 | 2 | 3;
  category: 'NT-Gospel';
  question_text: string;
  question_roman: string;
  english_question: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_answer: 'A' | 'B' | 'C' | 'D';
  verse_reference: string;
  explanation: string;
  difficulty: 'easy' | 'medium' | 'hard';
  topic_tag?: string;
  liturgical_day?: string;
  gospel_ref?: string;
}

function buildPrompt(quizDate: string): string {
  const d = new Date(quizDate + 'T00:00:00');
  const dateStr = d.toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });

  return `You are a Catholic Bible quiz expert for an Indian parish WhatsApp group.
Today is ${dateStr}.

TASK:
1. Identify today's Catholic daily Mass Gospel reading from the Roman Rite liturgical calendar.
2. Generate EXACTLY THREE MCQ questions based on that Gospel reading.
   - slot 1: easy question (factual - who/what/where directly stated in the verse)
   - slot 2: medium question (requires understanding the passage)
   - slot 3: hard question (deeper meaning, context, or application)

Each question must be in THREE languages:
- question_roman: Roman Hindi transliteration
- question_text: Hindi Devanagari
- english_question: English

RULES for each question:
- All 4 options in Hindi Devanagari
- correct_answer: A, B, C, or D
- verse_reference: Hindi book name + English reference, e.g. "\u092e\u0924\u094d\u0924\u0940 10:37 (Matthew 10:37)"
- explanation: 2-3 sentences in Hindi explaining the correct answer with verse
- liturgical_day: liturgical day name IN HINDI
- gospel_ref: English Gospel reference only
- difficulty: easy / medium / hard (slot 1=easy, slot 2=medium, slot 3=hard)
- topic_tag: English keyword for the topic
- category must be "NT-Gospel"
- Each question must reference a DIFFERENT verse from the same Gospel passage

Return ONLY a valid JSON array with EXACTLY THREE objects in slot order. No markdown, no extra text:
[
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
]`;
}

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

export async function generateDailyQuestions(quizDate?: string): Promise<GeneratedQuestion[]> {
  const targetDate = quizDate || new Date().toISOString().split('T')[0];
  const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' });
  const prompt = buildPrompt(targetDate);
  const MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || '3');

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    console.log(`[Gemini] Attempt ${attempt}/${MAX_RETRIES} for ${targetDate} (3 questions)`);
    try {
      const result = await model.generateContent(prompt);
      const raw = result.response.text()
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      const questions: GeneratedQuestion[] = JSON.parse(raw);
      const { valid, errors } = validate(questions);
      if (!valid) { console.error('[Gemini] Validation failed:', errors); continue; }

      questions.sort((a, b) => a.slot - b.slot);
      console.log(`[Gemini] \u2705 Generated 3 questions for ${targetDate}`);
      questions.forEach(q => console.log(`  Slot ${q.slot} (${q.difficulty}): ${q.english_question?.slice(0, 60)}`));
      return questions;

    } catch (err) {
      console.error(`[Gemini] Attempt ${attempt} error:`, err);
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  throw new Error('[Gemini] Failed to generate 3 questions after all retries');
}

export async function saveQuestions(questions: GeneratedQuestion[], quizDate: string): Promise<void> {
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

  console.log(`[DB] \u2705 Saved 3 Gospel questions for ${quizDate} (slots 1, 2, 3)`);
}
