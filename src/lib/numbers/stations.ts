/**
 * What is on the air: each station's message, its frequency, and the
 * timeline of sounds it repeats. The receiver plays the timeline, the
 * waterfall draws it, and the copy sheet fills in from it, so all three
 * always agree.
 */
import { GROUP, encode, encrypt, normalise, randomPad } from './cipher';
import { VOICE_CLIPS, VOICE_RATE } from './voice';

export const BAND = { from: 4500, to: 5500 };

/** One sound. `at` and `dur` are seconds from the start of the cycle. */
export interface Sound {
  at: number;
  dur: number;
  kind: 'clip' | 'tone' | 'bell' | 'buzz';
  /** A clip name for `clip`, otherwise a pitch in Hz. */
  clip?: string;
  hz?: number;
  /** Which place on the copy sheet this sound completes. */
  mark?: number;
  rate?: number;
}

export interface Station {
  id: string;
  name: string;
  khz: number;
  /** `clear` stations send letters in Morse, `noise` stations send nothing to copy. */
  kind: 'cipher' | 'clear' | 'noise';
  how: string;
  /** Digits for `cipher`, letters for `clear`. */
  symbols: string[];
  digits: number[];
  /** Absent on a transmission that came in from a link: the pad travels separately. */
  pad?: number[];
  sounds: Sound[];
  cycle: number;
  /** Clock time at which cycle zero started. */
  epoch: number;
  heard: boolean[];
  /** Stays off the air until the listed stations have been read. */
  hidden?: boolean;
}

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'niner'];
const clipDur = (clip: string) => VOICE_CLIPS[clip][1] / VOICE_RATE;

/** Equal-tempered pitch, n semitones from A4. */
const note = (n: number) => 440 * 2 ** (n / 12);

// Interval signals: the tune a station plays so listeners can find it.
const OWN_TUNE: Array<[number, number]> = [[3, 1], [7, 1], [10, 1], [8, 1], [7, 1], [2, 1], [3, 2]];
// Good King Wenceslas, the first line. The melody is medieval, printed in 1582.
const CAROL: Array<[number, number]> = [
  [-2, 1], [-2, 1], [-2, 1], [0, 1], [-2, 1], [-2, 1], [-7, 2],
  [-5, 1], [-7, 1], [-5, 1], [-3, 1], [-2, 2], [-2, 2],
];

function tune(sounds: Sound[], t: number): number {
  const carol = new Date().getMonth() === 11;
  const beat = carol ? 0.3 : 0.34;
  for (const [n, beats] of carol ? CAROL : OWN_TUNE) {
    sounds.push({ at: t, dur: beat * beats + 0.25, kind: 'bell', hz: note(n + 12) });
    t += beat * beats;
  }
  return t + 0.8;
}

/** Interval signal, a call to attention, the groups, and a sign-off. */
function spoken(voice: 'm' | 'f', digits: number[], withTune: boolean): [Sound[], number] {
  const sounds: Sound[] = [];
  let t = 0.3;
  const say = (clip: string, gap: number, extra: Partial<Sound> = {}) => {
    const dur = clipDur(clip) / (extra.rate ?? 1);
    sounds.push({ at: t, dur, kind: 'clip', clip, ...extra });
    t += dur + gap;
  };
  if (withTune) t = tune(sounds, t);
  say(`${voice}_attention`, 0.35);
  say(`${voice}_ready`, 0.12);
  say(`${voice}_ready`, 0.7);
  digits.forEach((d, i) => {
    const last = i % GROUP === GROUP - 1;
    // The last digit of a group is lifted a little, so the ear hears where groups end.
    say(`${voice}_${DIGIT_WORDS[d]}`, last ? 0.5 : 0.06, { mark: i, rate: last ? 1.07 : 1.02 });
  });
  say(`${voice}_end`, 0.2);
  say(`${voice}_end`, 0);
  return [sounds, t + 2.5];
}

/** One tone per digit, with no voice at all. */
function tones(digits: number[]): [Sound[], number] {
  const sounds: Sound[] = [];
  let t = 0.2;
  for (let i = 0; i < 8; i++, t += 0.14) sounds.push({ at: t, dur: 0.13, kind: 'tone', hz: i % 2 ? 1700 : 480 });
  t += 0.35;
  digits.forEach((d, i) => {
    sounds.push({ at: t, dur: 0.2, kind: 'tone', hz: 520 + d * 118, mark: i });
    t += 0.21 + (i % GROUP === GROUP - 1 ? 0.24 : 0);
  });
  return [sounds, t + 2.5];
}

const MORSE: Record<string, string> = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---',
  K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-',
  U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..', '.': '.-.-.-', ',': '--..--',
};

/** Morse in clear, about 20 words a minute. */
function morse(text: string): [Sound[], number] {
  const dot = 0.062;
  const sounds: Sound[] = [];
  let t = 0.6;
  [...text].forEach((ch, i) => {
    if (ch === ' ') {
      t += dot * 4;
      return;
    }
    const code = MORSE[ch] ?? '';
    [...code].forEach((s, j) => {
      const dur = s === '-' ? dot * 3 : dot;
      sounds.push({ at: t, dur, kind: 'tone', hz: 660, mark: j === code.length - 1 ? i : undefined });
      t += dur + dot;
    });
    t += dot * 2;
  });
  return [sounds, t + 2.5];
}

function buzzer(): [Sound[], number] {
  return [[{ at: 0.2, dur: 1.15, kind: 'buzz', hz: 74 }], 2.4];
}

type Base = Pick<Station, 'id' | 'name' | 'khz' | 'how' | 'hidden'>;

function build(base: Base, kind: Station['kind'], symbols: string[], digits: number[], pad: number[] | undefined, [sounds, cycle]: [Sound[], number]): Station {
  return { ...base, kind, symbols, digits, pad, sounds, cycle, epoch: -Math.random() * cycle, heard: symbols.map((s) => s === ' ') };
}

function enciphered(base: Base, text: string, sound: (d: number[]) => [Sound[], number]): Station {
  const message = encode(text);
  // A fresh pad on every visit, so no two people hear the same digits.
  const pad = randomPad(message.length);
  const digits = encrypt(message, pad);
  return build(base, 'cipher', digits.map(String), digits, pad, sound(digits));
}

export function houseStations(): Station[] {
  const clear = 'ONE LINE BROKE THE BUILD. READ THAT ONE.';
  return [
    build({ id: 'buzzer', name: 'the buzzer', khz: 4625, how: 'not one of ours' }, 'noise', [], [], undefined, buzzer()),
    enciphered({ id: 'garlic', name: 'garlic', khz: 4780, how: 'voice' }, 'Four hours is plenty. Go outside.', (d) => spoken('m', d, false)),
    build({ id: 'shuck', name: 'shuck', khz: 4932, how: 'morse, in clear' }, 'clear', [...normalise(clear).text], [], undefined, morse(clear)),
    enciphered({ id: 'garnish', name: 'garnish', khz: 5104, how: 'tones' }, 'Everything you need is on the bottom line.', tones),
    enciphered({ id: 'dead-drop', name: 'dead drop', khz: 5271, how: 'voice' }, 'Leave it unsigned. Someone will collect it.', (d) => spoken('f', d, true)),
    enciphered(
      { id: 'fifth', name: 'the fifth station', khz: 5418, how: 'voice', hidden: true },
      'You sat through all of it. That makes you just another spy.',
      (d) => spoken('m', d, true),
    ),
  ];
}

/** A transmission from a link, or one written on this page. Its pad is not part of it. */
export function guestStation(khz: number, digits: number[]): Station {
  const base = { id: 'guest', name: 'your traffic', khz, how: 'voice' };
  return build(base, 'cipher', digits.map(String), digits, undefined, spoken('f', digits, false));
}

/** A frequency well away from every other station. */
export function freeFrequency(stations: Station[]): number {
  for (;;) {
    const khz = BAND.from + 40 + Math.floor(Math.random() * (BAND.to - BAND.from - 80));
    if (stations.every((s) => s.id === 'guest' || Math.abs(s.khz - khz) > 30)) return khz;
  }
}

/** Where a station is in its cycle at clock time `now`. */
export const phase = (s: Station, now: number): number => (((now - s.epoch) % s.cycle) + s.cycle) % s.cycle;

/** The sound playing at clock time `now`, if any. */
export function soundAt(s: Station, now: number): Sound | undefined {
  const p = phase(s, now);
  let lo = 0;
  let hi = s.sounds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.sounds[mid].at <= p) lo = mid;
    else hi = mid - 1;
  }
  const x = s.sounds[lo];
  return x && x.at <= p && p < x.at + x.dur ? x : undefined;
}

/** Sounds that start in (from, to] on the clock, with their start times. */
export function* soundsBetween(s: Station, from: number, to: number): Generator<[Sound, number]> {
  for (let n = Math.floor((from - s.epoch) / s.cycle); n <= Math.floor((to - s.epoch) / s.cycle); n++) {
    for (const x of s.sounds) {
      const at = s.epoch + n * s.cycle + x.at;
      if (at > from && at <= to) yield [x, at];
    }
  }
}
