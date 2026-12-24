(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;

  // Impact sounds are modal-synthesised: each hit excites a small bank of
  // exponentially decaying partials plus a short noise transient.  Phenolic
  // balls ring bright and fast (2–9 kHz, ~10–30 ms), harder hits excite the
  // upper partials more, rubber cushions thump low, and every voice is panned
  // by where on the table it happened.  A master compressor keeps the break
  // from clipping.
  class SoundEngine {
    constructor() { this.context = null; this.enabled = true; this.master = null; }
    ensure() {
      if (!this.enabled) return null;
      if (!this.context) {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) return null;
        this.context = new AudioContext();
        const compressor = this.context.createDynamicsCompressor();
        compressor.threshold.value = -15;
        compressor.knee.value = 18;
        compressor.ratio.value = 7;
        compressor.attack.value = 0.001;
        compressor.release.value = 0.09;
        this.master = this.context.createGain();
        this.master.gain.value = 0.9;
        this.master.connect(compressor);
        compressor.connect(this.context.destination);
      }
      if (this.context.state === 'suspended') this.context.resume().catch(() => {});
      return this.context;
    }
    setEnabled(value) {
      this.enabled = value;
      if (value) this.ensure();
    }
    voice(pan) {
      const ctx = this.context;
      if (!ctx.createStereoPanner) return this.master;
      const panner = ctx.createStereoPanner();
      panner.pan.value = clamp(pan || 0, -0.85, 0.85);
      panner.connect(this.master);
      return panner;
    }
    tone(destination, frequency, amplitude, decay, delay = 0, frequencyEnd = null) {
      const ctx = this.context;
      const start = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(frequency * (1 + (Math.random() - 0.5) * 0.018), start);
      if (frequencyEnd) osc.frequency.exponentialRampToValueAtTime(frequencyEnd, start + decay * 4);
      gain.gain.setValueAtTime(amplitude, start);
      gain.gain.setTargetAtTime(0, start, decay);
      osc.connect(gain);
      gain.connect(destination);
      osc.start(start);
      osc.stop(start + decay * 9 + 0.03);
    }
    burst(destination, duration, amplitude, frequency, q, delay = 0) {
      const ctx = this.context;
      const start = ctx.currentTime + delay;
      const frames = Math.max(8, Math.floor(ctx.sampleRate * duration * 3));
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < frames; i += 1) channel[i] = Math.random() * 2 - 1;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = frequency;
      filter.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(amplitude, start);
      gain.gain.setTargetAtTime(0, start, duration / 2);
      source.connect(filter);
      filter.connect(gain);
      gain.connect(destination);
      source.start(start);
      source.stop(start + duration * 3);
    }
    click(kind, intensity = 0.5, pan = 0) {
      const ctx = this.ensure();
      if (!ctx) return;
      const i = clamp(intensity, 0, 1);
      const out = this.voice(pan);
      if (kind === 'ball') {
        // Phenolic "clack": stiff, bright, very short; velocity tilts the
        // spectrum toward the upper partials.
        const amp = 0.045 + 0.24 * i;
        const bright = 0.35 + 0.65 * i;
        this.burst(out, 0.0035, amp * 0.75, 3800, 0.8);
        this.tone(out, 1180, amp * 0.30, 0.0065);
        this.tone(out, 2090, amp * 0.52, 0.0050);
        this.tone(out, 3170, amp * 0.42 * bright, 0.0040);
        this.tone(out, 4640, amp * 0.30 * bright, 0.0031);
        this.tone(out, 6300, amp * 0.20 * bright * bright, 0.0025);
        this.tone(out, 8600, amp * 0.12 * bright * bright, 0.0019);
      } else if (kind === 'rail') {
        // Rubber cushion: soft low thump with a hint of cloth hiss.
        const amp = 0.05 + 0.20 * i;
        this.burst(out, 0.008, amp * 0.30, 950, 1.1);
        this.tone(out, 118, amp * 0.85, 0.030);
        this.tone(out, 208, amp * 0.60, 0.021);
        this.tone(out, 385, amp * 0.34, 0.014);
        this.tone(out, 760, amp * 0.16, 0.008);
      } else if (kind === 'cue') {
        // Leather tip on the ball: a dry mid "tock".
        const amp = 0.05 + 0.20 * i;
        this.burst(out, 0.003, amp * 0.5, 2300, 1.2);
        this.tone(out, 640, amp * 0.28, 0.010);
        this.tone(out, 1320, amp * 0.45, 0.0065);
        this.tone(out, 2540, amp * 0.30, 0.0045);
        this.tone(out, 4150, amp * 0.14, 0.0032);
      } else if (kind === 'miscue') {
        // Tip skidding off the ball: scratchy, no clean ring.
        const amp = 0.10 + 0.14 * i;
        this.burst(out, 0.030, amp * 0.9, 1500, 0.5);
        this.burst(out, 0.055, amp * 0.5, 620, 0.7, 0.012);
        this.tone(out, 340, amp * 0.30, 0.030);
      } else if (kind === 'pocket') {
        // Drop into the liner: leather flump, falling pitch, then the ball
        // knocking about in the pocket.
        const amp = 0.09 + 0.24 * i;
        this.burst(out, 0.045, amp * 0.55, 330, 0.6);
        this.tone(out, 168, amp * 0.8, 0.05, 0, 76);
        this.tone(out, 1750, amp * 0.16, 0.004, 0.055);
        this.tone(out, 2300, amp * 0.10, 0.003, 0.118);
        this.burst(out, 0.02, amp * 0.2, 700, 0.9, 0.055);
      }
    }
  }

  global.BilliardsSound = { SoundEngine };
})(window);
