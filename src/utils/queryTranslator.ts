import { openai } from './openai';
import { TtlCache } from './ttlCache';

const translationCache = new TtlCache<PreparedSearchQuery>(500, 15 * 60 * 1000);

export interface PreparedSearchQuery {
  originalQuery: string;
  normalizedQuery: string;
  translatedQuery: string;
  wasTranslated: boolean;
}

/**
 * Common Roman Urdu tokens used to detect Roman Urdu queries that need
 * English translation before embedding against an English knowledge base.
 */
export const ROMAN_URDU_TOKENS = new Set([
  'kya', 'kia', 'kaise', 'kaisay', 'kis', 'hai', 'hain', 'kiya', 'apki', 'aapki', 'madad',
  'batao', 'bataen', 'bataeyn', 'chahiye', 'mein', 'hoon', 'hun', 'sab',
  'sahib', 'bhai', 'sirf', 'aur', 'yeh', 'woh', 'raha', 'rahi', 'taraf',
  'zaroorat', 'takaful', 'bima', 'beema', 'jis', 'jo', 'terah', 'tarah',
  'ko', 'ke', 'ki', 'se', 'shukriya', 'karo', 'karen', 'gaya', 'gayi',
  'mujhe', 'humey', 'unko', 'is', 'us', 'kab', 'kahan', 'kyun', 'mera',
  'meri', 'mere', 'sakti', 'saktee', 'sakta', 'mil', 'manga', 'baare',
  'karna', 'karni', 'chahta', 'chahti', 'apne', 'apni', 'ka', 'bhi', 'hoga', 'hogi',
  'konsi', 'konsa', 'kon', 'kitna', 'kitni', 'kitne', 'kuch', 'hum', 'aap', 'ap',
  'humari', 'hamari', 'hamara', 'tum', 'nahi', 'nhi', 'haan', 'han', 'ji',
  'elawa', 'alawa', 'doosri', 'doosra', 'dono', 'mazeed', 'farq', 'muqabla',
]);

const PHONETIC_REPLACEMENTS: Array<[RegExp, string]> = [
  // EFU phonetic variations (English STT + Urdu/Devanagari)
  [/\b(a\s*s\s*u|asu|a\s*f\s*u|afu|e\s*f\s*u)\b/gi, 'EFU'],
  [/(ای\s*ایف\s*یو|ए\s*एफ\s*यू|ई\s*एफ\s*यू)/gu, 'EFU'],

  // Sidat phonetic variations (English STT + Urdu/Devanagari)
  [/\b(sidat|sidaat|siddat|sadaat|sadat|sidad|sidhat)\b/gi, 'Sidat'],
  [/(سیدھے\s*تعداد|سیدات|صیدات|سداط|صداد|سداد|سڈات|صدات|سدات|سِدات|सिदात|सदात|सिदत)/gu, 'Sidat'],

  // Sprintly phonetic variations
  [/\b(sprintly|sprint\s*ly|sprintlee|sprintley|sprinkly)\b/gi, 'Sprintly'],
  [/(اسپرینٹلی|سپرینٹلی|سپرینکلیکی|سپرنٹلی|سپرنٹ\s*لی|اسپرنٹلی|स्प्रिंटली)/gu, 'Sprintly'],

  // Talentra / Humora / V3C product names
  [/\b(talentra|talent\s*ra|talantra)\b/gi, 'Talentra'],
  [/(ٹیلنٹرا|ٹیلینٹرا|टैलेंट्रा)/gu, 'Talentra'],
  [/\b(humora|humoura|hyumora)\b/gi, 'Humora'],
  [/(ہیومورا|ہومورا|ह्यूमोरा)/gu, 'Humora'],
  [/\b(v\s*3\s*c|v3c|v\s*three\s*c)\b/gi, 'V3C'],
  [/(وی\s*تھری\s*سی|وی\s*3\s*سی)/gu, 'V3C'],

  // Common domain nouns transliterated into Urdu/Devanagari
  [/(ٹیکنالوجیز|ٹیکنالوجی|टेक्नोलॉजीज|टेक्नोलॉजी)/gu, 'Technologies'],
  [/(سرویسز|سروسیز|سروسز|سروس|सर्विसेज|सर्विस)/gu, 'services'],
  [/(پروڈکٹ\s*ایکس|پروڈکٹس|پروڈکٹ|प्रोडक्ट्स|प्रोडक्ट)/gu, 'product'],
];

/**
 * Normalizes phonetic STT variations and Urdu/Devanagari transliterations
 * of company, brand, and product names into canonical English forms.
 */
export function normalizeBrandAndDomainTerms(text: string): string {
  if (!text) return text;
  let normalized = text;
  for (const [pattern, replacement] of PHONETIC_REPLACEMENTS) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

/**
 * Returns true if the text contains non-Latin scripts (Urdu/Arabic/Devanagari/Indic)
 * or Roman Urdu vocabulary that should be translated to English for vector search.
 */
export function needsEnglishTranslation(text: string): boolean {
  if (!text || !text.trim()) return false;
  // Urdu/Arabic (\u0600-\u06FF) or Devanagari/Indic (\u0900-\u0DFF)
  if (/[\u0600-\u06FF\u0900-\u0DFF]/.test(text)) {
    return true;
  }
  const words = text
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z]/g, ''))
    .filter(Boolean);

  return words.some((w) => ROMAN_URDU_TOKENS.has(w));
}

/**
 * Normalizes and translates Urdu, Roman Urdu, Hindi/Devanagari, and voice-transcribed
 * queries into concise English search terms before embedding generation.
 */
export async function prepareSearchQuery(rawQuery: string): Promise<PreparedSearchQuery> {
  const originalQuery = (rawQuery || '').trim();
  const normalizedQuery = normalizeBrandAndDomainTerms(originalQuery);

  if (!normalizedQuery || !needsEnglishTranslation(normalizedQuery)) {
    return {
      originalQuery,
      normalizedQuery,
      translatedQuery: normalizedQuery,
      wasTranslated: false,
    };
  }

  const cached = translationCache.get(normalizedQuery);
  if (cached) {
    return {
      ...cached,
      originalQuery,
    };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);

    try {
      const completion = await openai.chat.completions.create(
        {
          model: 'gpt-4o-mini',
          temperature: 0,
          max_tokens: 20,
          messages: [
            {
              role: 'system',
              content:
                'Translate to a concise English search query. Keep only proper nouns or brand names present in the input verbatim; never invent or add brand names. Output ONLY the English query without quotes.',
            },
            {
              role: 'user',
              content: normalizedQuery,
            },
          ],
        },
        { signal: controller.signal }
      );

      const translated = completion.choices?.[0]?.message?.content?.trim().replace(/^["']+|["']+$/g, '');
      if (translated) {
        const result: PreparedSearchQuery = {
          originalQuery,
          normalizedQuery,
          translatedQuery: translated,
          wasTranslated: true,
        };
        translationCache.set(normalizedQuery, result);
        return result;
      }
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (err: any) {
    console.warn('[QueryTranslator] Translation failed, falling back to normalized query:', err?.message || err);
  }

  return {
    originalQuery,
    normalizedQuery,
    translatedQuery: normalizedQuery,
    wasTranslated: false,
  };
}
