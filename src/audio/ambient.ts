/**
 * Generative ambience: a slow pad that drifts through a few gentle chords,
 * plus a soft filtered city hum. Everything is synthesised; no audio files.
 */
const CHORDS = [
  [196.0, 246.94, 293.66, 369.99], // Gmaj7
  [174.61, 220.0, 261.63, 329.63], // Fmaj7
  [164.81, 207.65, 246.94, 311.13], // Emaj7-ish colour
  [146.83, 185.0, 220.0, 277.18], // Dmaj7
];

export class Ambience {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private pad: { osc: OscillatorNode[]; gain: GainNode } | null = null;
  private hum: GainNode | null = null;
  private chord = 0;
  private timer = 0;
  private volume = 0.5;

  setVolume(v: number) {
    this.volume = v;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(v * 0.5, this.ctx.currentTime, 0.4);
    if (v > 0) this.start();
  }

  /** Must be called from a user gesture the first time. */
  start() {
    if (this.volume <= 0) return;
    if (this.ctx) { void this.ctx.resume(); return; }
    const ctx = new AudioContext();
    this.ctx = ctx;
    const master = ctx.createGain();
    master.gain.value = 0;
    master.gain.setTargetAtTime(this.volume * 0.5, ctx.currentTime, 1.5);
    const comp = ctx.createDynamicsCompressor();
    master.connect(comp).connect(ctx.destination);
    this.master = master;

    // a little feedback-delay "room"
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.43;
    const fb = ctx.createGain();
    fb.gain.value = 0.38;
    const wet = ctx.createGain();
    wet.gain.value = 0.35;
    delay.connect(fb).connect(delay);
    delay.connect(wet).connect(master);

    const padGain = ctx.createGain();
    padGain.gain.value = 0.0;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    lp.Q.value = 0.3;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.05;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 350;
    lfo.connect(lfoGain).connect(lp.frequency);
    lfo.start();
    padGain.connect(lp);
    lp.connect(master);
    lp.connect(delay);
    const osc: OscillatorNode[] = [];
    for (let i = 0; i < 8; i++) {
      const o = ctx.createOscillator();
      o.type = i % 2 ? 'triangle' : 'sine';
      o.detune.value = (i % 2 ? 7 : -7);
      o.frequency.value = CHORDS[0][i % 4] * (i >= 4 ? 0.5 : 1);
      o.connect(padGain);
      o.start();
      osc.push(o);
    }
    padGain.gain.setTargetAtTime(0.05, ctx.currentTime, 3);
    this.pad = { osc, gain: padGain };

    // city hum: pink-ish noise through a band-pass
    const len = ctx.sampleRate * 4;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.997 * b0 + w * 0.029591; b1 = 0.985 * b1 + w * 0.032534; b2 = 0.95 * b2 + w * 0.048056;
      d[i] = (b0 + b1 + b2 + w * 0.05) * 0.5;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 420;
    bp.Q.value = 0.6;
    const hum = ctx.createGain();
    hum.gain.value = 0.05;
    src.connect(bp).connect(hum).connect(master);
    src.start();
    this.hum = hum;

    this.timer = window.setInterval(() => this.nextChord(), 9000);
  }

  private nextChord() {
    if (!this.ctx || !this.pad) return;
    this.chord = (this.chord + 1) % CHORDS.length;
    const t = this.ctx.currentTime;
    this.pad.osc.forEach((o, i) => o.frequency.setTargetAtTime(CHORDS[this.chord][i % 4] * (i >= 4 ? 0.5 : 1), t, 2.5));
  }

  /** Busier hum by day, quieter at night; 0..1. */
  setActivity(a: number) {
    if (this.hum && this.ctx) this.hum.gain.setTargetAtTime(0.015 + 0.06 * a, this.ctx.currentTime, 2);
  }

  /** A soft two-note chime for builds and notices. */
  chime(kind: 'build' | 'error' | 'notice') {
    const ctx = this.ctx, master = this.master;
    if (!ctx || !master || this.volume <= 0) return;
    const notes = kind === 'build' ? [659.25, 987.77] : kind === 'error' ? [233.08, 196.0] : [783.99, 1046.5];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t = ctx.currentTime + i * 0.09;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(kind === 'error' ? 0.06 : 0.045, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
      o.connect(g).connect(master);
      o.start(t);
      o.stop(t + 0.75);
    });
  }

  dispose() {
    clearInterval(this.timer);
    void this.ctx?.close();
    this.ctx = null;
  }
}
