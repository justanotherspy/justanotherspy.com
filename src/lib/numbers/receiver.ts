/**
 * The sound of the receiver: static, stations that swell and whistle as the
 * dial passes them, and fading. Everything is made here with Web Audio; the
 * only recording is the file of spoken digits.
 *
 * Time comes from performance.now(), not the audio clock, so the broadcast
 * carries on (and can be copied down) on a phone that is muted or has no
 * audio at all.
 */
import { soundsBetween, type Sound, type Station } from './stations';
import { VOICE_CLIPS, VOICE_RATE } from './voice';

export const clock = () => performance.now() / 1000;

/** How far off frequency, in kHz, a station can still be heard. */
export const REACH = 9;
/** How close, in kHz, the dial must be for the voice to be clean enough to copy. */
export const LOCK = 1.6;

/** 0 to 1: how strongly a station comes in `off` kHz away from it. */
export const strength = (off: number) => (Math.abs(off) > REACH ? 0 : Math.exp(-((off / 3.4) ** 2)));

/** Slow drift in signal strength, different for each station. */
export const fade = (s: Station, now: number) =>
  0.8 + 0.2 * Math.sin(now * 0.53 + s.khz) * Math.sin(now * 0.19 + s.khz * 0.7);

type Session = { audioSession?: { type: string } };

export class Receiver {
  private ctx?: AudioContext;
  private voice?: Float32Array<ArrayBuffer>;
  private loading?: Promise<void>;
  private clips = new Map<string, AudioBuffer>();
  private out!: GainNode;
  private band!: BiquadFilterNode;
  private hiss!: GainNode;
  private whistle!: OscillatorNode;
  private whistleGain!: GainNode;
  private gains = new Map<Station, GainNode>();
  private cursors = new Map<Station, number>();
  on = false;

  constructor(private voiceUrl: string) {}

  /** Call from a click: browsers only start audio on a user's gesture. */
  async start(): Promise<void> {
    this.on = true;
    void this.load();
    try {
      // Without this an iPhone with the ringer off plays nothing.
      const session = (navigator as Session).audioSession;
      if (session) session.type = 'playback';
      if (!this.ctx) this.build();
      await this.ctx!.resume();
      this.out.gain.setTargetAtTime(0.9, this.ctx!.currentTime, 0.12);
    } catch {
      // No audio: the page still copies the traffic down.
    }
  }

  stop(): void {
    this.on = false;
    if (!this.ctx) return;
    this.out.gain.setTargetAtTime(0, this.ctx.currentTime, 0.04);
    setTimeout(() => {
      if (this.on) return;
      // Clear the queue first, or half-played sounds pick up again on switch on.
      for (const s of [...this.gains.keys()]) this.cut(s);
      void this.ctx?.suspend();
    }, 250);
  }

  /** An interruption (a phone call, another tab) suspends audio; pick it up again. */
  wake(): void {
    if (this.on && this.ctx && this.ctx.state !== 'running') void this.ctx.resume();
  }

  /** Fetches the voice. Call it early, so the first station is not missing its first words. */
  load(): Promise<void> {
    this.loading ??= this.fetchVoice().catch(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async fetchVoice(): Promise<void> {
    const res = await fetch(this.voiceUrl);
    if (!res.ok) throw new Error(`voice file: ${res.status}`);
    const wav = new Uint8Array(await res.arrayBuffer());
    // The samples are the last bytes of the file: one unsigned byte each.
    const samples = Object.values(VOICE_CLIPS).reduce((n, [, len]) => n + len, 0);
    this.voice = Float32Array.from(wav.subarray(wav.length - samples), (b) => (b - 128) / 128);
  }

  private build(): void {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;

    const limit = ctx.createDynamicsCompressor();
    limit.threshold.value = -14;
    limit.ratio.value = 8;
    this.out = ctx.createGain();
    this.out.gain.value = 0;
    this.out.connect(limit).connect(ctx.destination);

    // A communications receiver passes roughly 300 to 2800 Hz and little else.
    this.band = ctx.createBiquadFilter();
    this.band.type = 'highpass';
    this.band.frequency.value = 300;
    const low = ctx.createBiquadFilter();
    low.type = 'lowpass';
    low.frequency.value = 2800;
    const drive = ctx.createWaveShaper();
    drive.curve = Float32Array.from({ length: 257 }, (_, i) => Math.tanh(((i - 128) / 128) * 2.2) / Math.tanh(2.2));
    this.band.connect(low).connect(drive).connect(this.out);

    // Static: four seconds of noise with the odd crackle, on a loop.
    const noise = ctx.createBuffer(1, ctx.sampleRate * 4, ctx.sampleRate);
    const data = noise.getChannelData(0);
    let brown = 0;
    for (let i = 0; i < data.length; i++) {
      brown = brown * 0.97 + (Math.random() * 2 - 1) * 0.1;
      data[i] = (Math.random() * 2 - 1) * 0.5 + brown * 0.9;
    }
    for (let k = 0; k < 26; k++) {
      const at = Math.floor(Math.random() * (data.length - 900));
      const size = 0.6 + Math.random() * 1.6;
      for (let i = 0; i < 700; i++) data[at + i] += (Math.random() * 2 - 1) * size * Math.exp(-i / 90);
    }
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const tint = ctx.createBiquadFilter();
    tint.type = 'bandpass';
    tint.frequency.value = 1300;
    tint.Q.value = 0.45;
    this.hiss = ctx.createGain();
    this.hiss.gain.value = 0.4;
    src.connect(tint).connect(this.hiss).connect(this.out);
    src.start();

    this.whistle = ctx.createOscillator();
    this.whistleGain = ctx.createGain();
    this.whistleGain.gain.value = 0;
    this.whistle.connect(this.whistleGain).connect(this.out);
    this.whistle.start();
  }

  /** Moves the sound to where the dial is, and lines up the next few sounds. Call often. */
  tick(khz: number, stations: Station[]): void {
    const ctx = this.ctx;
    if (!ctx || !this.on || ctx.state !== 'running') return;
    const now = clock();
    const t = ctx.currentTime;
    // A hidden tab only gets a tick a second, so plan further ahead.
    const ahead = document.hidden ? 1.8 : 0.3;

    let best = 0;
    let off = REACH;
    for (const s of stations) {
      const level = strength(khz - s.khz);
      if (level === 0) {
        this.cursors.delete(s);
        this.gains.get(s)?.gain.setTargetAtTime(0, t, 0.03);
        continue;
      }
      if (level > best) {
        best = level;
        off = khz - s.khz;
      }
      let gain = this.gains.get(s);
      if (!gain) {
        gain = ctx.createGain();
        gain.gain.value = 0;
        gain.connect(this.band);
        this.gains.set(s, gain);
      }
      gain.gain.setTargetAtTime(level * fade(s, now), t, 0.03);
      // Never play what is already late: after a pause it would all come out at once.
      const from = Math.max(this.cursors.get(s) ?? now, now - 0.05);
      for (const [x, at] of soundsBetween(s, from, now + ahead)) this.play(x, t + Math.max(0, at - now), gain, khz - s.khz);
      this.cursors.set(s, Math.max(from, now + ahead));
    }

    // A strong signal pushes the static down, as a receiver's gain control does.
    this.hiss.gain.setTargetAtTime(0.4 - 0.33 * best, t, 0.08);
    // Off frequency, the carrier whistles: the pitch is how far off you are.
    const gap = Math.abs(off);
    this.whistle.frequency.setTargetAtTime(Math.min(3400, 60 + gap * 420), t, 0.015);
    const heard = best > 0 ? 0.055 * Math.min(1, gap / 0.8) * Math.exp(-((gap / 5) ** 2)) : 0;
    this.whistleGain.gain.setTargetAtTime(gap < 0.25 ? 0 : heard, t, 0.02);
  }

  /** Silences a station and drops everything lined up for it. The next tick starts it afresh. */
  cut(s: Station): void {
    this.cursors.delete(s);
    const gain = this.gains.get(s);
    if (!gain || !this.ctx) return;
    this.gains.delete(s);
    gain.gain.cancelScheduledValues(this.ctx.currentTime);
    gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.01);
    setTimeout(() => gain.disconnect(), 70);
  }

  /** The chirp of a sounder passing over the dial. */
  chirp(): void {
    if (!this.ctx || !this.on || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const [osc, gain] = this.tone(2600, t, 0.11, 0.1);
    osc.frequency.exponentialRampToValueAtTime(320, t + 0.11);
    gain.connect(this.out);
  }

  private tone(hz: number, at: number, dur: number, level: number): [OscillatorNode, GainNode] {
    const osc = this.ctx!.createOscillator();
    const gain = this.ctx!.createGain();
    osc.frequency.setValueAtTime(hz, at);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level, at + 0.006);
    gain.gain.setValueAtTime(level, at + Math.max(0.007, dur - 0.008));
    gain.gain.linearRampToValueAtTime(0, at + dur);
    osc.connect(gain);
    osc.start(at);
    osc.stop(at + dur + 0.02);
    return [osc, gain];
  }

  private play(x: Sound, at: number, to: GainNode, off: number): void {
    const ctx = this.ctx!;
    if (x.kind === 'clip') {
      const buffer = this.clip(x.clip!);
      if (!buffer) return;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = (x.rate ?? 1) * (1 + off * 0.03);
      // Soft edges, so a word never starts or stops with a click.
      const end = at + buffer.duration / src.playbackRate.value;
      const edge = ctx.createGain();
      edge.gain.setValueAtTime(0, at);
      edge.gain.linearRampToValueAtTime(1, at + 0.004);
      edge.gain.setValueAtTime(1, end - 0.02);
      edge.gain.linearRampToValueAtTime(0, end);
      src.connect(edge).connect(to);
      src.start(at);
    } else if (x.kind === 'bell') {
      for (const [mult, level] of [[1, 0.3], [2.01, 0.12], [3.9, 0.05]]) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = x.hz! * mult + off * 90;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(level, at + 0.004);
        gain.gain.exponentialRampToValueAtTime(0.0008, at + x.dur + 0.35);
        osc.connect(gain).connect(to);
        osc.start(at);
        osc.stop(at + x.dur + 0.4);
      }
    } else if (x.kind === 'buzz') {
      const [osc, gain] = this.tone(x.hz!, at, x.dur, 0.5);
      osc.type = 'sawtooth';
      gain.connect(to);
    } else {
      this.tone(x.hz! + off * 90, at, x.dur, 0.2)[1].connect(to);
    }
  }

  private clip(name: string): AudioBuffer | undefined {
    if (!this.voice || !this.ctx) return undefined;
    let buffer = this.clips.get(name);
    if (!buffer) {
      const [start, length] = VOICE_CLIPS[name];
      buffer = this.ctx.createBuffer(1, length, VOICE_RATE);
      buffer.copyToChannel(this.voice.subarray(start, start + length), 0);
      this.clips.set(name, buffer);
    }
    return buffer;
  }
}
