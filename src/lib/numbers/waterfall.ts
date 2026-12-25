/**
 * The waterfall: signal strength across the band, one row per moment, newest
 * at the top. It is drawn from the same timelines the receiver plays, so what
 * you see a station do is what you hear it do: Morse shows up as dots and
 * dashes, and the tone station as steps.
 */
import { BAND, phase, soundAt, type Station } from './stations';
import { fade } from './receiver';

/** CSS pixels per kHz, here and on the scale below it. */
export const PX_PER_KHZ = 2;
const BINS = (BAND.to - BAND.from) * PX_PER_KHZ;
const ROWS = 112;
/** Seconds per row. Short enough that a Morse dot gets a row of its own. */
export const ROW_TIME = 0.05;

/** A sounder sweeps the whole band every so often, as real ones do. */
const SWEEP = { every: 19, rate: 150 };
export const sweepAt = (now: number): number => BAND.from - 60 + (now % SWEEP.every) * SWEEP.rate;

type Rgb = [number, number, number];


export class Waterfall {
  private levels = new Uint8Array(BINS * ROWS);
  private head = 0;
  private ripple = new Float32Array(BINS).map(() => Math.random());
  private lut = new Uint32Array(256);
  private image?: ImageData;
  private g: CanvasRenderingContext2D;
  private s: CanvasRenderingContext2D;
  private ink = { text: '', muted: '', accent: '', font: '' };

  constructor(private canvas: HTMLCanvasElement, private scale: HTMLCanvasElement) {
    this.g = canvas.getContext('2d')!;
    this.s = scale.getContext('2d')!;
  }

  /** Reads the colours of the current theme. */
  paint(): void {
    const css = getComputedStyle(this.canvas);
    const [bg, muted, text, accent] = ['--code-bg', '--muted', '--code-text', '--accent'].map((name) => {
      // A canvas reads any opaque colour back as #rrggbb, however the stylesheet wrote it.
      this.s.fillStyle = css.getPropertyValue(name);
      return [1, 3, 5].map((i) => parseInt(String(this.s.fillStyle).slice(i, i + 2), 16)) as Rgb;
    });
    const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((x, i) => x + (b[i] - x) * t) as Rgb;
    // Static stays grey, a signal turns red, and the strongest part of it goes to ink.
    const stops: Array<[number, Rgb]> = [
      [0, bg], [0.32, mix(bg, muted, 0.4)], [0.5, mix(bg, accent, 0.55)], [0.78, accent], [1, mix(accent, text, 0.75)],
    ];
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      const k = stops.findIndex(([at]) => at >= v);
      const [a, b] = [stops[Math.max(0, k - 1)], stops[k]];
      const [r, gr, bl] = mix(a[1], b[1], b[0] === a[0] ? 0 : (v - a[0]) / (b[0] - a[0]));
      this.lut[i] = (255 << 24) | (Math.round(bl) << 16) | (Math.round(gr) << 8) | Math.round(r);
    }
    this.ink = {
      text: css.getPropertyValue('--code-text'),
      muted: css.getPropertyValue('--muted'),
      accent: css.getPropertyValue('--accent'),
      font: css.getPropertyValue('--font-mono'),
    };
  }

  resize(): void {
    const width = Math.round(this.canvas.clientWidth);
    if (width === 0) return;
    if (this.canvas.width !== width || this.canvas.height !== ROWS) {
      this.canvas.width = width;
      this.canvas.height = ROWS;
      this.image = this.g.createImageData(width, ROWS);
    }
    const dpr = window.devicePixelRatio || 1;
    this.scale.width = Math.round(this.scale.clientWidth * dpr);
    this.scale.height = Math.round(this.scale.clientHeight * dpr);
    this.s.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Adds the row for clock time `now`. */
  row(now: number, stations: Station[]): void {
    this.head = (this.head + ROWS - 1) % ROWS;
    const at = this.head * BINS;
    const row = this.levels.subarray(at, at + BINS);
    for (let i = 0; i < BINS; i++) {
      const n = Math.random();
      row[i] = (n * n * 0.22 + this.ripple[i] * 0.04) * 255;
    }
    const add = (bin: number, level: number) => {
      const i = Math.round(bin);
      if (i >= 0 && i < BINS) row[i] = Math.min(255, row[i] + level * 255);
    };
    for (const s of stations) {
      if (s.hidden) continue;
      const c = (s.khz - BAND.from) * PX_PER_KHZ;
      const f = fade(s, now);
      add(c, 0.36 * f);
      const x = soundAt(s, now);
      if (!x) continue;
      if (x.kind === 'clip') {
        // Speech: a carrier with ragged sidebands that breathe with the syllable.
        const p = (phase(s, now) - x.at) / x.dur;
        const breath = Math.sin(Math.PI * Math.min(1, p * 1.15)) ** 0.5;
        for (let d = -9; d <= 9; d++) add(c + d, (0.95 - Math.abs(d) * 0.085) * f * breath * (0.35 + Math.random() * 0.65));
      } else if (x.kind === 'buzz') {
        for (let d = -5; d <= 5; d++) add(c + d, (0.6 - Math.abs(d) * 0.06) * f * (0.6 + Math.random() * 0.5));
      } else {
        const swing = x.kind === 'bell' ? (x.hz! - 880) / 90 : s.kind === 'clear' ? 0 : (x.hz! - 1050) / 75;
        for (const [d, level] of [[-2, 0.25], [-1, 0.8], [0, 0.95], [1, 0.8], [2, 0.25]]) add(c + swing + d, level * f);
      }
    }
    const sweep = (sweepAt(now) - BAND.from) * PX_PER_KHZ;
    for (let d = 0; d < SWEEP.rate * ROW_TIME * PX_PER_KHZ; d++) add(sweep + d, 0.34);
  }

  /** Fills the whole picture with the last few seconds, for a first paint. */
  backfill(now: number, stations: Station[]): void {
    for (let i = ROWS; i > 0; i--) this.row(now - i * ROW_TIME, stations);
  }

  draw(khz: number, labels: Array<{ khz: number; name: string }>): void {
    const image = this.image;
    if (!image) return;
    const { width } = image;
    const px = new Uint32Array(image.data.buffer);
    const left = Math.round((khz - BAND.from) * PX_PER_KHZ - width / 2);
    for (let y = 0; y < ROWS; y++) {
      const from = ((this.head + y) % ROWS) * BINS;
      for (let x = 0; x < width; x++) {
        const bin = left + x;
        px[y * width + x] = this.lut[bin >= 0 && bin < BINS ? this.levels[from + bin] : 0];
      }
    }
    this.g.putImageData(image, 0, 0);
    this.ticks(khz, labels);
  }

  private ticks(khz: number, labels: Array<{ khz: number; name: string }>): void {
    const { s, ink } = this;
    const w = this.scale.clientWidth;
    const h = this.scale.clientHeight;
    const x = (k: number) => (k - khz) * PX_PER_KHZ + w / 2;
    s.clearRect(0, 0, w, h);
    s.textAlign = 'center';
    s.font = `11px ${ink.font}`;
    const span = w / 2 / PX_PER_KHZ + 30;
    for (let k = Math.ceil(Math.max(BAND.from, khz - span) / 5) * 5; k <= Math.min(BAND.to, khz + span); k += 5) {
      const major = k % 50 === 0;
      s.fillStyle = major ? ink.text : ink.muted;
      s.globalAlpha = major ? 1 : k % 10 === 0 ? 0.7 : 0.35;
      s.fillRect(Math.round(x(k)), 0, 1, major ? 12 : k % 10 === 0 ? 8 : 5);
      if (major) s.fillText(String(k), x(k), 26);
    }
    s.globalAlpha = 1;
    s.fillStyle = ink.accent;
    for (const l of labels) {
      const at = x(l.khz);
      if (at < -60 || at > w + 60) continue;
      s.beginPath();
      s.moveTo(at - 4, 0);
      s.lineTo(at + 4, 0);
      s.lineTo(at, 6);
      s.fill();
      s.fillText(l.name, at, 42);
    }
  }
}
