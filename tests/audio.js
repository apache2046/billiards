'use strict';

// The sounds are computed from the impacts; check that they behave like them.
const assert = require('node:assert/strict');
require('./load.js');
const { ballClick, cueTock, railThud, pocketDrop, floorDrop, roomImpulse, rollingLoop } = BilliardsSound;
const { hertzContact, PhysicsWorld } = BilliardsPhysics;

const rate = 48000;
let seed = 7;
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
const peak = (samples) => samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const energy = (samples, from = 0, to = samples.length) => { let sum = 0; for (let i = from; i < Math.min(to, samples.length); i += 1) sum += samples[i] ** 2; return sum; };
// Energy-weighted mean frequency from a plain Fourier sum.
function centroid(samples) {
  let top = 0, bottom = 0;
  for (let f = 40; f < 16000; f *= 1.04) {
    let re = 0, im = 0;
    for (let i = 0; i < samples.length; i += 1) { re += samples[i] * Math.cos(2 * Math.PI * f * i / rate); im -= samples[i] * Math.sin(2 * Math.PI * f * i / rate); }
    const power = (re * re + im * im) * f * 0.04;
    top += power * f; bottom += power;
  }
  return top / bottom;
}

const [a, b] = new PhysicsWorld('nine', { silent: true }).balls;
const click = (speed) => ballClick({ speed, duration: hertzContact(a, b, 0.95).duration(speed), facing: 0.6, rate });
{
  const speeds = [0.1, 0.5, 2, 9], clicks = speeds.map(click), loud = clicks.map(peak), pitch = clicks.map(centroid);
  for (let i = 1; i < speeds.length; i += 1) {
    assert.ok(loud[i] > loud[i - 1] && pitch[i] > pitch[i - 1], `harder must be louder and brighter: ${loud} Pa, ${pitch} Hz`);
  }
  // Force grows as v^1.2 and its rate of change as v^1.4: the pressure must
  // lie between, and near 100 dB for a firm shot a metre away.
  const exponent = Math.log(loud[3] / loud[1]) / Math.log(speeds[3] / speeds[1]);
  assert.ok(exponent > 1.15 && exponent < 1.65, `pressure grows as v^${exponent.toFixed(2)}`);
  const level = 20 * Math.log10(loud[2] / 20e-6);
  assert.ok(level > 90 && level < 112, `a 2 m/s contact peaks at ${level.toFixed(0)} dB`);
  assert.ok(pitch[2] > 1500 && pitch[2] < 5000, `a click centred on ${pitch[2].toFixed(0)} Hz`);
  // It is over within two milliseconds, and the air ends where it began.
  assert.ok(clicks.every((c) => energy(c, Math.round(0.0022 * rate)) < 1e-3 * energy(c)), 'a click rings on');
  assert.ok(clicks.every((c) => Math.abs(c.reduce((s, v) => s + v, 0)) < 0.02 * c.reduce((s, v) => s + Math.abs(v), 0)), 'a click carries a net push');
}
{
  // Each kind keeps its place: ball above tip above rubber.
  const ball = click(3), tip = cueTock({ speed: 3, rate, random }), rail = railThud({ speed: 3, contactTime: 0.011, rate, random });
  const [high, middle, low] = [ball, tip, rail].map(centroid);
  assert.ok(high > middle && middle > 2 * low && low < 500, `ball ${high.toFixed(0)}, tip ${middle.toFixed(0)}, rail ${low.toFixed(0)} Hz`);
  assert.ok(centroid(cueTock({ speed: 3, tip: 'hard', rate, random })) > centroid(cueTock({ speed: 3, tip: 'soft', rate, random })), 'a hard tip must sound brighter');
  // A landing in the pocket comes after the fall, and others down there knock.
  const drop = pocketDrop({ speed: 1, rate, random }), full = pocketDrop({ speed: 1, crowd: 2, rate, random }), landing = Math.round(0.17 * rate);
  assert.ok(energy(drop, landing, landing + 4800) > 3 * energy(drop, landing - 2400, landing), 'no landing in the pocket');
  const treble = (samples) => { let sum = 0; for (let i = landing + 2; i < landing + 7200; i += 1) sum += ((samples[i] || 0) - 2 * (samples[i - 1] || 0) + (samples[i - 2] || 0)) ** 2; return sum; };
  assert.ok(treble(full) > 4 * treble(drop), 'balls in the pocket do not knock');
  for (const samples of [ball, tip, rail, drop, full, floorDrop({ rate, random }), cueTock({ speed: 2, miscue: true, rate, random }), railThud({ speed: 0.05, contactTime: 0.03, rate, random })]) {
    assert.ok(samples.every(Number.isFinite) && peak(samples) > 0, 'a silent or broken sound');
  }
}
{
  // The room dies away in about half a second; the rolling loop has no seam.
  const room = roomImpulse(rate, random), decay = 10 * Math.log10(energy(room, 0.1 * rate, 0.15 * rate) / energy(room, 0.4 * rate, 0.45 * rate));
  assert.ok(decay > 25 && decay < 50, `the room loses ${decay.toFixed(0)} dB in 0.3 s`);
  const loop = rollingLoop(rate, random), step = (i) => Math.abs(loop[i] - loop[(i + 1) % loop.length]);
  const usual = Math.sqrt(loop.reduce((s, _, i) => s + step(i) ** 2, 0) / loop.length);
  assert.ok(step(loop.length - 1) < 5 * usual, 'the rolling loop clicks at its seam');
}

console.log('CueLab audio passed (clicks from Hertz contacts, loudness and brightness with speed, tip, rail, pocket, room).');
