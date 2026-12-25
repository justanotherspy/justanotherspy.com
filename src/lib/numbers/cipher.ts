/**
 * The cipher behind /numbers: a straddling checkerboard turns text into
 * digits, and a one-time pad is added to them digit by digit, without
 * carrying. Pure functions, no DOM.
 *
 * With a pad that is random, as long as the message, secret and used once,
 * the broadcast says nothing about the text except its length. It does not
 * stop anyone from changing digits on the way.
 */

/** Broadcasts are read out in groups of five. */
export const GROUP = 5;
/** Longest broadcast the page will read out: 60 groups. */
export const MAX_DIGITS = 300;

// The six commonest symbols cost one digit, 0 to 5. Everything else costs two:
// a row digit, 6 to 9, then a column digit. 6 + 40 = 46 symbols.
const SINGLES = ' ETAON';
const ROWS = ['IRSHLDCUMW', 'FGYPBVKJXQ', 'Z012345678', "9.,?!'-:/@"];

/** The checkerboard as rows of cells, for showing on the page. */
export const CHECKERBOARD = [
  { row: '', cells: [...SINGLES, '', '', '', ''] },
  ...ROWS.map((r, i) => ({ row: String(i + SINGLES.length), cells: [...r] })),
];

const CODES = new Map<string, number[]>([
  ...[...SINGLES].map((s, i): [string, number[]] => [s, [i]]),
  ...ROWS.flatMap((r, i) => [...r].map((s, j): [string, number[]] => [s, [i + SINGLES.length, j]])),
]);

const SWAPS: Array<[RegExp, string]> = [
  [/[‘’“”"`´]/g, "'"],
  [/[\u2010-\u2015\u2212_~]/g, '-'],
  [/…/g, '...'],
  [/&/g, ' and '],
  [/;/g, ','],
  [/[([{]/g, ', '],
  [/[)\]}]/g, ''],
];

/** Upper-cases text and maps it onto the checkerboard's 46 symbols. */
export function normalise(text: string): { text: string; dropped: string[] } {
  let t = text;
  for (const [from, to] of SWAPS) t = t.replace(from, to);
  t = t.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
  const dropped = new Set<string>();
  let out = '';
  for (const ch of t) {
    if (CODES.has(ch)) out += ch;
    else if (/\s/.test(ch)) out += ' ';
    else if (!/[\u200d\ufe0f]/.test(ch)) dropped.add(ch);
  }
  return { text: out.replace(/ +/g, ' ').trim(), dropped: [...dropped] };
}

const codes = (text: string): number[] => [...normalise(text).text].flatMap((ch) => CODES.get(ch) ?? []);

// Two spaces in a row never happen inside a message, so they mark its end.
// What follows is random digits, there to make up the length.
const END = [0, 0];

/** Visitors' messages are filled out to a multiple of this, which blurs their length. */
export const BLOCK = 25;

/** Text to digits: the message, the end mark, then random digits up to a multiple of `block`. */
export function encode(text: string, block = GROUP): number[] {
  const digits = [...codes(text), ...END];
  return [...digits, ...randomPad((block - (digits.length % block)) % block)];
}

export interface Letter {
  ch: string;
  /** Index of the digit that completes this letter. */
  at: number;
}

/** Digits to letters up to the end mark, each with the position of its last digit. */
export function decodeLetters(digits: number[]): Letter[] {
  const out: Letter[] = [];
  for (let i = 0; i < digits.length; i++) {
    const d = digits[i];
    if (d === 0 && out.at(-1)?.ch === ' ') break;
    if (d < SINGLES.length) out.push({ ch: SINGLES[d], at: i });
    else if (i + 1 < digits.length) out.push({ ch: ROWS[d - SINGLES.length][digits[++i]], at: i });
  }
  return out;
}

export const decode = (digits: number[]): string =>
  decodeLetters(digits).map((l) => l.ch).join('').trim();

/** Uniform random digits. Bytes of 250 and over are thrown away, or 0 to 5 would come up more often. */
export function randomPad(length: number): number[] {
  const out: number[] = [];
  const buf = new Uint8Array(length + 16);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (const b of buf) if (b < 250 && out.length < length) out.push(b % 10);
  }
  return out;
}

/** broadcast = message + pad, each digit mod 10. */
export const encrypt = (message: number[], pad: number[]): number[] =>
  message.map((m, i) => (m + pad[i]) % 10);

/** message = broadcast - pad, each digit mod 10. */
export const decrypt = (broadcast: number[], pad: number[]): number[] =>
  broadcast.map((c, i) => (c - pad[i] + 10) % 10);

/**
 * The pad under which a broadcast already sent reads as some other text.
 * One exists for every text that fits, which is why a one-time pad cannot be
 * broken by trying keys. Null when the text is too long for the broadcast.
 *
 * `spare` is how many digits are left over after it. A real message has fewer
 * than BLOCK, so more than that would give the decoy away.
 */
export function decoyPad(broadcast: number[], text: string): { pad: number[]; spare: number } | null {
  const message = codes(text);
  // Every real message has the end mark, so a decoy needs room for one too.
  const spare = broadcast.length - message.length - END.length;
  if (spare < 0) return null;
  return { pad: decrypt(broadcast, [...message, ...END, ...randomPad(spare)]), spare };
}

export const parseDigits = (s: string): number[] => (s.match(/[0-9]/g) ?? []).map(Number);

export function inGroups(digits: number[]): string {
  return (digits.join('').match(new RegExp(`.{1,${GROUP}}`, 'g')) ?? []).join(' ');
}

export interface Transmission {
  khz: number;
  digits: number[];
}

/** The part of a shared link after the #. A browser never sends it to a server. */
export const toFragment = (t: Transmission): string => `tx=${t.khz}.${t.digits.join('')}`;

/** Reads a transmission out of a link, a fragment, or text that contains one. */
export function fromFragment(s: string): Transmission | null {
  // Mail and chat wrap long links, so white space inside the digits is fine.
  const m = /tx=(\d{4})\.([\d\s]+)/.exec(s);
  if (!m) return null;
  const digits = parseDigits(m[2]);
  if (digits.length === 0 || digits.length > MAX_DIGITS || digits.length % GROUP !== 0) return null;
  return { khz: Number(m[1]), digits };
}
