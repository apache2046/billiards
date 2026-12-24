(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const { hertzContact } = global.BilliardsPhysics;
  const Sound = global.BilliardsSound = global.BilliardsSound || {};

  // Real contacts span 60 dB and more, far beyond what a laptop's speakers or
  // a quiet room allow: pressures are drawn together before they are played.
  const LOUDNESS = 0.62, REFERENCE = 9;   // pascals that play at full scale
  const MOST_VOICES = 48;
  // Straight up to 0.6, then bending towards 0.97.
  const roundOff = (x) => { const a = Math.abs(x); return Math.sign(x) * (a < 0.6 ? a : 0.6 + 0.37 * Math.tanh((a - 0.6) / 0.37)); };

  // Plays the impacts the physics reports, where they happen.
  class SoundEngine {
    constructor() { this.enabled = true; this.context = null; this.voices = new Map(); }

    ensure() {
      if (!this.enabled) return null;
      if (!this.context) {
        const AudioContext = global.AudioContext || global.webkitAudioContext;
        if (!AudioContext) return null;
        this.build(new AudioContext());
      }
      if (this.context.state === 'suspended') this.context.resume().catch(() => {});
      return this.context;
    }

    // dry + room -> limiter -> out.  Takes any context, so a test can render
    // the same chain offline.
    build(context) {
      const { sampleRate } = context;
      this.context = context;
      this.dry = context.createGain();
      const limiter = context.createDynamicsCompressor(), room = context.createConvolver(), wet = context.createGain();
      Object.entries({ threshold: -8, knee: 6, ratio: 12, attack: 0.0008, release: 0.08 }).forEach(([name, value]) => { limiter[name].value = value; });
      const impulse = context.createBuffer(2, Math.ceil(0.75 * sampleRate), sampleRate);
      [0, 1].forEach((channel) => impulse.copyToChannel(Sound.roomImpulse(sampleRate, Math.random, channel), channel));
      room.normalize = false; room.buffer = impulse;
      wet.gain.value = 0.55;
      this.dry.connect(limiter);
      this.dry.connect(room); room.connect(wet); wet.connect(limiter);
      // Clicks are over before a compressor has noticed them; what is left
      // above full scale is rounded off instead of clipped.
      const half = context.createGain(), rounding = context.createWaveShaper();
      half.gain.value = 0.25;
      rounding.curve = Float32Array.from({ length: 2049 }, (_, i) => roundOff((i / 1024 - 1) * 4));
      rounding.oversample = '2x';
      limiter.connect(half); half.connect(rounding); rounding.connect(context.destination);
      const loop = Sound.rollingLoop(sampleRate, Math.random), buffer = context.createBuffer(1, loop.length, sampleRate);
      buffer.copyToChannel(loop, 0);
      this.rolling = context.createGain(); this.rolling.gain.value = 0;
      const source = context.createBufferSource();
      source.buffer = buffer; source.loop = true;
      source.connect(this.rolling); this.rolling.connect(limiter);
      source.start();
    }

    setEnabled(value) {
      this.enabled = value;
      if (value) this.ensure();
      else if (this.rolling) this.rolling.gain.setTargetAtTime(0, this.context.currentTime, 0.02);
    }

    // at: { pan: -1..1, gain } from the listener's point of view.
    play(make, { pan = 0, gain = 1 } = {}) {
      const context = this.ensure();
      // Until the first click the browser holds the context, and its clock
      // stands still: whatever starts now would all sound at once later.
      if (context?.state !== 'running' || this.voices.size >= MOST_VOICES) return;
      const samples = make(context.sampleRate);
      let peak = 0;
      for (const v of samples) peak = Math.max(peak, Math.abs(v));
      if (peak < 1e-4) return;
      const buffer = context.createBuffer(1, samples.length, context.sampleRate), source = context.createBufferSource(), level = context.createGain();
      buffer.copyToChannel(samples, 0);
      source.buffer = buffer;
      level.gain.value = gain * (peak / REFERENCE) ** LOUDNESS / peak;
      source.connect(level);
      if (context.createStereoPanner) {
        const panner = context.createStereoPanner();
        panner.pan.value = clamp(pan, -0.85, 0.85);
        level.connect(panner); panner.connect(this.dry);
      } else level.connect(this.dry);
      this.voices.set(source, level.gain);
      source.onended = () => this.voices.delete(source);
      source.start();
    }

    // The scene these sounds belonged to is gone.  Faded out: cut off, they
    // would click.
    stop() {
      this.voices.forEach((gain, source) => {
        gain.setTargetAtTime(0, this.context.currentTime, 0.006);
        source.stop(this.context.currentTime + 0.04);
      });
      this.voices.clear();
      this.roll(0);
    }

    ballHit(a, b, speed, restitution, at) {
      if (speed < 0.015) return;
      const duration = hertzContact(a, b, restitution).duration(speed), radius = (a.radius + b.radius) / 2;
      this.play((rate) => Sound.ballClick({ speed, duration, radius, restitution, facing: 0.35 + 0.6 * Math.random(), rate }), at);
    }

    cueHit(speed, tip, miscue, at) { this.play((rate) => Sound.cueTock({ speed, tip, miscue, rate }), at); }

    railHit(speed, contactTime, at) {
      if (speed > 0.03) this.play((rate) => Sound.railThud({ speed, contactTime, rate }), at);
    }

    pocketed(speed, at) { if (speed > 0.05) this.play((rate) => Sound.pocketSlap({ speed, rate }), at); }

    // `crowd`: how many balls it lands on.
    landed(crowd, at) { this.play((rate) => Sound.pocketLanding({ crowd, rate }), at); }

    // Nothing follows a ball past the rail, so its fall is only guessed at.
    dropped(slow, at) { this.play((rate) => Sound.floorDrop({ fall: 0.42 / Math.max(slow, 0.25), rate }), at); }

    // Called every frame with the summed squared speed of the rolling balls.
    roll(energy) {
      if (!this.rolling) return;
      const level = this.enabled ? 0.030 * clamp(energy / 6, 0, 1) ** 0.6 : 0;
      if (Math.abs(level - (this.rollLevel || 0)) < 1e-5) return;
      this.rollLevel = level;
      this.rolling.gain.setTargetAtTime(level, this.context.currentTime, level ? 0.06 : 0.01);
    }
  }

  Object.assign(Sound, { SoundEngine });
})(window);
