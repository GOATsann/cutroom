/**
 * The plain transcription rules for auto captions: word lists and number spelling,
 * no AI. English, Spanish, French, German and Portuguese to start; another language uses the
 * English lists (profanity in English shows up in every language). Each rule changes words one by
 * one, so every word keeps its time.
 */

export type RuleLang = 'en' | 'es' | 'fr' | 'de' | 'pt';
export const RULE_LANGS: readonly RuleLang[] = ['en', 'es', 'fr', 'de', 'pt'];

export function ruleLang(code: string | undefined): RuleLang {
  const two = (code ?? 'en').slice(0, 2).toLowerCase();
  return (RULE_LANGS as readonly string[]).includes(two) ? (two as RuleLang) : 'en';
}

/** Hesitation sounds only (never words that also mean something, such as "like" or "este"). */
export const FILLERS: Record<RuleLang, readonly string[]> = {
  en: ['um', 'umm', 'ummm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'hmm', 'hm', 'mm', 'mhm', 'eh'],
  es: ['eh', 'ehh', 'ehm', 'em', 'emm', 'mmm', 'mm', 'hmm'],
  fr: ['euh', 'euhh', 'heu', 'hum', 'hmm', 'mmm', 'bah'],
  de: ['äh', 'ähh', 'ähm', 'öh', 'öhm', 'hm', 'hmm', 'mhm'],
  pt: ['hum', 'hmm', 'ahn', 'ãh', 'éh', 'mmm'],
};

/** Strong swear words, with their usual forms (exact matches, so "class" or "assume" never match). */
export const PROFANITY: Record<RuleLang, readonly string[]> = {
  en: [
    'fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'fucking', 'fuckin', 'motherfucker', 'motherfuckers', 'motherfucking',
    'shit', 'shits', 'shitty', 'shitting', 'bullshit', 'bitch', 'bitches', 'bitching', 'asshole', 'assholes',
    'bastard', 'bastards', 'dick', 'dicks', 'dickhead', 'pussy', 'cunt', 'cunts', 'wanker', 'twat',
  ],
  es: ['mierda', 'joder', 'jodido', 'jodida', 'puta', 'putas', 'puto', 'putos', 'coño', 'gilipollas', 'cabrón', 'cabrones', 'pendejo', 'pendeja', 'pendejos', 'chingar', 'chingada', 'verga', 'carajo'],
  fr: ['merde', 'putain', 'connard', 'connards', 'connasse', 'salope', 'salopes', 'enculé', 'enculés', 'bordel', 'nique', 'niquer', 'foutre'],
  de: ['scheiße', 'scheisse', 'scheiß', 'scheiss', 'arschloch', 'arschlöcher', 'fick', 'ficken', 'fickt', 'gefickt', 'fotze', 'hurensohn', 'wichser', 'kacke'],
  pt: ['merda', 'porra', 'caralho', 'puta', 'putas', 'puto', 'foda', 'foder', 'fodido', 'fodida', 'cacete', 'buceta', 'arrombado'],
};

/** A word as the lists see it: lower case, without punctuation around it. */
export function bare(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

export function isFiller(word: string, lang: RuleLang): boolean {
  const b = bare(word);
  // "um", "uh" and "hmm" are heard in every language.
  return Boolean(b) && (FILLERS[lang].includes(b) || ['um', 'umm', 'uh', 'uhm', 'erm', 'hmm', 'mhm'].includes(b));
}

export function isProfane(word: string, lang: RuleLang): boolean {
  const b = bare(word);
  return Boolean(b) && (PROFANITY[lang].includes(b) || PROFANITY.en.includes(b));
}

/** "fuck!" -> "f***!": the first letter, then an asterisk for each other letter; punctuation stays. */
export function censorWord(word: string): string {
  let first = true;
  return word.replace(/[\p{L}\p{N}]/gu, (ch) => {
    if (first) {
      first = false;
      return ch;
    }
    return '*';
  });
}

/**
 * Punctuation off a word: quotes, full stops, commas, question and exclamation marks, colons,
 * ellipses and brackets. Kept: apostrophes and hyphens inside words ("don't", "well-known"), a
 * decimal point or thousands separator between digits ("3.5", "1,000"), "%" and currency signs ("$0"
 * stays "$0": without its sign an amount is another number).
 */
export function stripPunctuation(word: string): string {
  let w = word.replace(/['’\-‐](?![\p{L}\p{N}])|(?<![\p{L}\p{N}])['’\-‐]/gu, '');
  w = w.replace(/[.,](?!\d)|(?<!\d)[.,]/g, '');
  return w.replace(/[^\p{L}\p{N}\p{M}\p{Sc}'’\-‐%.,*]/gu, '');
}

// ------------------------------------------------------------------ numbers

const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function en(n: number): string {
  if (n < 20) return EN_ONES[n];
  if (n < 100) return EN_TENS[Math.floor(n / 10)] + (n % 10 ? `-${EN_ONES[n % 10]}` : '');
  if (n < 1000) return `${EN_ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${en(n % 100)}` : ''}`;
  if (n < 1_000_000) return `${en(Math.floor(n / 1000))} thousand${n % 1000 ? ` ${en(n % 1000)}` : ''}`;
  if (n < 1_000_000_000) return `${en(Math.floor(n / 1_000_000))} million${n % 1_000_000 ? ` ${en(n % 1_000_000)}` : ''}`;
  return `${en(Math.floor(n / 1_000_000_000))} billion${n % 1_000_000_000 ? ` ${en(n % 1_000_000_000)}` : ''}`;
}

const ES_ONES = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
const ES_TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const ES_HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];

function es(n: number, apocope = false): string {
  if (n < 30) {
    if (apocope && n === 1) return 'un';
    if (apocope && n === 21) return 'veintiún';
    return ES_ONES[n];
  }
  if (n < 100) return ES_TENS[Math.floor(n / 10)] + (n % 10 ? ` y ${apocope && n % 10 === 1 ? 'un' : ES_ONES[n % 10]}` : '');
  if (n === 100) return 'cien';
  if (n < 1000) return `${ES_HUNDREDS[Math.floor(n / 100)]}${n % 100 ? ` ${es(n % 100, apocope)}` : ''}`;
  if (n < 1_000_000) {
    const k = Math.floor(n / 1000);
    return `${k === 1 ? 'mil' : `${es(k, true)} mil`}${n % 1000 ? ` ${es(n % 1000, apocope)}` : ''}`;
  }
  const m = Math.floor(n / 1_000_000);
  return `${m === 1 ? 'un millón' : `${es(m, true)} millones`}${n % 1_000_000 ? ` ${es(n % 1_000_000, apocope)}` : ''}`;
}

const FR_ONES = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', 'dix-sept', 'dix-huit', 'dix-neuf'];
const FR_TENS = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'];

function fr(n: number, final = true): string {
  if (n < 20) return FR_ONES[n];
  if (n < 70) {
    const t = Math.floor(n / 10);
    const u = n % 10;
    return FR_TENS[t] + (u === 0 ? '' : u === 1 ? ' et un' : `-${FR_ONES[u]}`);
  }
  if (n < 80) return n === 71 ? 'soixante et onze' : `soixante-${FR_ONES[n - 60]}`;
  if (n < 100) return n === 80 ? (final ? 'quatre-vingts' : 'quatre-vingt') : `quatre-vingt-${FR_ONES[n - 80]}`;
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const r = n % 100;
    const head = h === 1 ? 'cent' : `${FR_ONES[h]} cent${r === 0 && final ? 's' : ''}`;
    return r ? `${head} ${fr(r, final)}` : head;
  }
  if (n < 1_000_000) {
    const k = Math.floor(n / 1000);
    const r = n % 1000;
    const head = k === 1 ? 'mille' : `${fr(k, false)} mille`;
    return r ? `${head} ${fr(r, final)}` : head;
  }
  const m = Math.floor(n / 1_000_000);
  const r = n % 1_000_000;
  const head = m === 1 ? 'un million' : `${fr(m, false)} millions`;
  return r ? `${head} ${fr(r, final)}` : head;
}

const DE_ONES = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf', 'zwölf', 'dreizehn', 'vierzehn', 'fünfzehn', 'sechzehn', 'siebzehn', 'achtzehn', 'neunzehn'];
const DE_TENS = ['', '', 'zwanzig', 'dreißig', 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig'];

/** German writes numbers below a million as one word: 1234 is "eintausendzweihundertvierunddreißig". */
function deWord(n: number): string {
  if (n === 0) return '';
  if (n < 20) return DE_ONES[n];
  if (n < 100) {
    const u = n % 10;
    return (u ? `${u === 1 ? 'ein' : DE_ONES[u]}und` : '') + DE_TENS[Math.floor(n / 10)];
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    return `${h === 1 ? 'ein' : DE_ONES[h]}hundert${deWord(n % 100)}`;
  }
  const k = Math.floor(n / 1000);
  return `${k === 1 ? 'ein' : deWord(k)}tausend${deWord(n % 1000)}`;
}

function de(n: number): string {
  if (n === 0) return 'null';
  if (n < 1_000_000) return deWord(n);
  const m = Math.floor(n / 1_000_000);
  const r = n % 1_000_000;
  const head = m === 1 ? 'eine Million' : `${deWord(m)} Millionen`;
  return r ? `${head} ${deWord(r)}` : head;
}

const PT_ONES = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'catorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const PT_TENS = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const PT_HUNDREDS = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];

function pt(n: number): string {
  if (n < 20) return PT_ONES[n];
  if (n < 100) return PT_TENS[Math.floor(n / 10)] + (n % 10 ? ` e ${PT_ONES[n % 10]}` : '');
  if (n === 100) return 'cem';
  if (n < 1000) return `${PT_HUNDREDS[Math.floor(n / 100)]}${n % 100 ? ` e ${pt(n % 100)}` : ''}`;
  if (n < 1_000_000) {
    const k = Math.floor(n / 1000);
    const r = n % 1000;
    const head = k === 1 ? 'mil' : `${pt(k)} mil`;
    // "mil e cem", "mil e vinte", but "mil duzentos e trinta"
    return r ? `${head}${r < 100 || r % 100 === 0 ? ' e' : ''} ${pt(r)}` : head;
  }
  const m = Math.floor(n / 1_000_000);
  const r = n % 1_000_000;
  const head = m === 1 ? 'um milhão' : `${pt(m)} milhões`;
  return r ? `${head} ${pt(r)}` : head;
}

const SPELL: Record<RuleLang, (n: number) => string> = { en, es, fr, de, pt };
const POINT: Record<RuleLang, string> = { en: 'point', es: 'coma', fr: 'virgule', de: 'Komma', pt: 'vírgula' };
const PERCENT: Record<RuleLang, string> = { en: 'percent', es: 'por ciento', fr: 'pour cent', de: 'Prozent', pt: 'por cento' };

/** Whole numbers up to this are spelled out; larger ones stay as digits. */
export const MAX_SPELLED = 999_999_999;

/**
 * A number written in digits, spelled out in the language ("25" -> "twenty-five", "3.5%" ->
 * "three point five percent", "1,000" -> "one thousand"); punctuation around it stays. Null when
 * the word is not a plain number (times like 10:30, ordinals and codes stay as they are). An amount
 * of money ("$0", "€3.50", "20€") stays in digits with its sign (spelled out, "$0" became "$zero",
 * and "zero" without punctuation): spelling it right needs each currency's name, plural and cents in
 * every language, and digits are how captions show prices anyway.
 */
export function spellNumber(word: string, lang: RuleLang): string | null {
  const m = /^([^\p{L}\p{N}]*)(\d{1,3}(?:[,. ]\d{3})+|\d+)(?:([.,])(\d+))?(%?)([^\p{L}\p{N}%]*)$/u.exec(word);
  if (!m) return null;
  const [, pre, whole, sep, frac, pct, post] = m;
  if (/\p{Sc}/u.test(pre) || /\p{Sc}/u.test(post)) return null;
  // A group separator is "," in English and "." (or a space) elsewhere; "1.5" in English is a decimal.
  const grouped = /[,. ]\d{3}/.test(whole) && whole.length > 3;
  if (grouped) {
    const groupSep = whole.replace(/\d/g, '')[0];
    if ((lang === 'en' && groupSep !== ',') || (lang !== 'en' && groupSep === ',')) return null;
  }
  if (sep && ((lang === 'en' && sep !== '.') || (lang !== 'en' && sep !== ','))) return null;
  const n = Number(whole.replace(/[,. ]/g, ''));
  if (!Number.isSafeInteger(n) || n > MAX_SPELLED) return null;
  // Leading zeros (codes like 007) stay as digits.
  if (whole.length > 1 && whole[0] === '0' && !grouped) return null;
  let out = SPELL[lang](n);
  if (frac) out += ` ${POINT[lang]} ${[...frac].map((d) => SPELL[lang](Number(d))).join(' ')}`;
  if (pct) out += ` ${PERCENT[lang]}`;
  return `${pre}${out}${post}`;
}
