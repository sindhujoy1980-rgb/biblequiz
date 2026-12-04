// ============================================================
// src/services/catholicBible.ts
// Authentic Catholic Bible Passage Resolver:
//   - English: New Revised Standard Version Catholic Edition (NRSVCE)
//   - Hindi:   Catholic Hindi Bible (Camille Bulcke / Jayesu Catholic Bible)
//   - Roman:   Readable Roman Hindi transliteration
// ============================================================

export interface ParsedSegment {
  chapter: number;
  startVerse: number;
  endVerse: number;
}

export interface CatholicGospelPackage {
  readingDate: string;
  liturgicalDay: string;
  gospelRef: string;
  gospelRefHi: string;
  gospelRefRoman: string;
  gospelTextEn: string;
  gospelTextHi: string;
  gospelTextRoman: string;
  sourceEn: 'NRSVCE' | 'gemini';
  sourceHi: 'CatholicHindi(Jayesu)' | 'gemini';
}

const GOSPEL_BOOKS: Record<string, { num: number; hi: string; roman: string }> = {
  matthew: { num: 47, hi: 'मत्ती', roman: 'Matti' },
  matt:    { num: 47, hi: 'मत्ती', roman: 'Matti' },
  mt:      { num: 47, hi: 'मत्ती', roman: 'Matti' },
  mark:    { num: 48, hi: 'मारकुस', roman: 'Markus' },
  mk:      { num: 48, hi: 'मारकुस', roman: 'Markus' },
  luke:    { num: 49, hi: 'लूकस', roman: 'Lukas' },
  lk:      { num: 49, hi: 'लूकस', roman: 'Lukas' },
  john:    { num: 50, hi: 'योहन', roman: 'Yohan' },
  jn:      { num: 50, hi: 'योहन', roman: 'Yohan' },
};

function normalizeDash(s: string): string {
  return String(s || '').replace(/[\u2012\u2013\u2014\u2015]/g, '-');
}

export function parseGospelReference(refStr: string): {
  bookNum: number;
  bookHi: string;
  bookRoman: string;
  versePart: string;
  segments: ParsedSegment[];
} | null {
  const clean = normalizeDash(refStr)
    .replace(/^(St\.?|Saint)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const m = clean.match(/^((?:[1-3]\s+)?[A-Za-z]+)\s+(\d.*)$/);
  if (!m) return null;

  const bookKey = m[1].toLowerCase().replace(/\./g, '').trim();
  const book = GOSPEL_BOOKS[bookKey];
  if (!book) return null;

  const versePart = m[2].trim();
  const parts = versePart.split(/[;,]+/).map(p => p.trim()).filter(Boolean);
  const segments: ParsedSegment[] = [];
  let curChapter: number | null = null;

  for (const part of parts) {
    const crossM = part.match(/^(\d+):(\d+)[a-z]?\s*-\s*(\d+):(\d+)[a-z]?$/i);
    if (crossM) {
      const c1 = Number(crossM[1]), v1 = Number(crossM[2]);
      const c2 = Number(crossM[3]), v2 = Number(crossM[4]);
      for (let c = c1; c <= c2; c++) {
        segments.push({
          chapter: c,
          startVerse: c === c1 ? v1 : 1,
          endVerse: c === c2 ? v2 : 999,
        });
      }
      curChapter = c2;
      continue;
    }

    const chapVerseM = part.match(/^(\d+):(\d+)[a-z]?(?:\s*-\s*(\d+)[a-z]?)?$/i);
    if (chapVerseM) {
      curChapter = Number(chapVerseM[1]);
      const v1 = Number(chapVerseM[2]);
      const v2 = chapVerseM[3] ? Number(chapVerseM[3]) : v1;
      segments.push({ chapter: curChapter, startVerse: v1, endVerse: v2 });
      continue;
    }

    const contM = part.match(/^(\d+)[a-z]?(?:\s*-\s*(\d+)[a-z]?)?$/i);
    if (contM && curChapter !== null) {
      const v1 = Number(contM[1]);
      const v2 = contM[2] ? Number(contM[2]) : v1;
      segments.push({ chapter: curChapter, startVerse: v1, endVerse: v2 });
    }
  }

  return segments.length > 0
    ? { bookNum: book.num, bookHi: book.hi, bookRoman: book.roman, versePart, segments }
    : null;
}

export function formatHindiGospelRef(refStr: string): { refHi: string; refRoman: string } {
  const parsed = parseGospelReference(refStr);
  if (!parsed) return { refHi: refStr, refRoman: refStr };
  return {
    refHi: `${parsed.bookHi} ${parsed.versePart}`,
    refRoman: `${parsed.bookRoman} ${parsed.versePart}`,
  };
}

/** Clean readable phonetic Devanagari -> Roman Hindi transliterator. */
export function transliterateDevanagariToRoman(text: string): string {
  if (!text) return '';
  const VOWELS: Record<string, string> = {
    'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo',
    'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au',
    'अं': 'an', 'अः': 'ah', 'ऑ': 'o',
  };
  const MATRAS: Record<string, string> = {
    'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
    'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e',
  };
  const CONSONANTS: Record<string, string> = {
    'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng',
    'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'ny',
    'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
    'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
    'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
    'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
    'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f', 'य़': 'y',
    'ळ': 'l',
  };
  const DIGITS: Record<string, string> = {
    '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
    '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
  };

  const HALANT = '\u094D';
  const NUKTA = '\u093C';
  const ANUSVARA = '\u0902';
  const CHANDRABINDU = '\u0901';
  const VISARGA = '\u0903';
  const isDev = (c?: string) => Boolean(c && c >= '\u0900' && c <= '\u097F');

  const chars = Array.from(text);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    if (DIGITS[ch]) { out += DIGITS[ch]; continue; }
    if (ch === '।' || ch === '॥') { out += '.'; continue; }
    if (ch === '\u093D') continue;
    if (VOWELS[ch]) { out += VOWELS[ch]; continue; }

    if (chars[i + 1] === NUKTA) {
      if (CONSONANTS[ch + NUKTA]) ch = ch + NUKTA;
      i++;
    }

    if (CONSONANTS[ch]) {
      const base = CONSONANTS[ch];
      const next = chars[i + 1];
      if (next === HALANT) {
        out += base;
        i++;
      } else if (next && MATRAS[next]) {
        out += base + MATRAS[next];
        i++;
      } else {
        out += isDev(next) ? base + 'a' : base;
      }
      continue;
    }

    if (ch === ANUSVARA || ch === CHANDRABINDU) { out += 'n'; continue; }
    if (ch === VISARGA) { out += 'h'; continue; }
    if (MATRAS[ch]) { out += MATRAS[ch]; continue; }
    out += ch;
  }

  return out.replace(/\s+/g, ' ').trim();
}

/** Fetch genuine Hindi Catholic Bible verses (Camille Bulcke edition) from Jayesu API. */
export async function fetchCatholicHindiGospelText(refStr: string): Promise<string | null> {
  try {
    const parsed = parseGospelReference(refStr);
    if (!parsed) return null;

    const chapters = Array.from(new Set(parsed.segments.map(s => s.chapter)));
    const byChap: Record<number, Array<{ verse_number: number | string; verse_text_hindi: string }>> = {};

    await Promise.all(chapters.map(async ch => {
      const res = await fetch(
        `https://www.jayesu.com/bible/fetch_bible_data.php?action=getVerses&book_number=${parsed.bookNum}&chapter_number=${ch}`,
        { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BibleQuizBackend/1.0)' }, signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json)) byChap[ch] = json;
      }
    }));

    const parts: string[] = [];
    for (const seg of parsed.segments) {
      const verses = byChap[seg.chapter] || [];
      for (const v of verses) {
        const vn = Number(v.verse_number);
        if (vn >= seg.startVerse && vn <= seg.endVerse && v.verse_text_hindi) {
          parts.push(`(${vn}) ${String(v.verse_text_hindi).trim()}`);
        }
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim() || null;
  } catch (err: any) {
    console.warn('[CatholicBible] Jayesu Hindi fetch error:', err?.message);
    return null;
  }
}

/** Fetch English New Revised Standard Version Catholic Edition (NRSVCE) Gospel passage. */
export async function fetchNrsvceEnglishGospelText(refStr: string): Promise<string | null> {
  try {
    const url = `https://www.biblegateway.com/passage/?search=${encodeURIComponent(refStr)}&version=NRSVCE`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BibleQuizBackend/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const startIdx = html.indexOf('<div class="passage-text">');
    if (startIdx === -1) return null;

    let chunk = html.slice(startIdx, startIdx + 25000);
    for (const re of [
      /<a [^>]*class="[^"]*full-chap-link/i,
      /<div [^>]*class="[^"]*(footnotes|crossrefs|publisher-info|passage-scroller)/i,
      /Read full chapter/i,
    ]) {
      const m = chunk.match(re);
      if (m && m.index !== undefined) chunk = chunk.slice(0, m.index);
    }

    chunk = chunk
      .replace(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/gi, ' ')
      .replace(/<sup[^>]*class="(?![^"]*versenum)[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, '')
      .replace(/<sup[^>]*data-(?:fn|cr)="[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, '')
      .replace(/<span[^>]*class="chapternum"[^>]*>([\s\S]*?)<\/span>/gi, '')
      .replace(/<sup[^>]*class="versenum"[^>]*>(\d+\s*)<\/sup>/gi, (_, n) => ` (${n.trim()}) `)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\[\s*[a-z]{1,2}\s*\]/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&ldquo;|&rdquo;|&quot;/g, '"')
      .replace(/&lsquo;|&rsquo;|&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();

    return chunk || null;
  } catch (err: any) {
    console.warn('[CatholicBible] BibleGateway NRSVCE fetch error:', err?.message);
    return null;
  }
}

/** Smart sentence-boundary trimmer keeping passages clean without cutting words mid-way. */
export function truncateCleanly(text: string, maxLen: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sub = clean.slice(0, maxLen - 1);
  const lastStop = Math.max(sub.lastIndexOf('. '), sub.lastIndexOf('। '), sub.lastIndexOf('! '), sub.lastIndexOf('? '));
  if (lastStop > maxLen * 0.55) {
    return sub.slice(0, lastStop + 1).trim();
  }
  const lastSpace = sub.lastIndexOf(' ');
  return (lastSpace > 0 ? sub.slice(0, lastSpace) : sub).trim() + '…';
}
