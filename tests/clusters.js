'use strict';

// Balls that touch while one of them is struck, and the step loop around
// them: frozen combinations, split shots, racks, grazes, landings.
const assert = require('node:assert/strict');
require('./load.js');
const { PhysicsWorld, hertzContact } = BilliardsPhysics;
const near = (a, b, tolerance, message) => assert.ok(Math.abs(a - b) <= tolerance, `${message}: ${a} vs ${b}`);

function table(ids, mode = 'eight') {
  const w = new PhysicsWorld(mode, { silent: true });
  w.balls = ['cue', ...ids].map((id) => w.getBall(id));
  return w;
}
const frictionless = (w) => { w.params.muSlide = w.params.muRoll = 0; return w; };

// The contact law itself.  Pool-ball contacts are measured at 250–300 µs
// (Dr Dave's contact-time FAQ, citing Sorokin) and the restitution must not
// depend on speed.
{
  const w = table(['1']), [a, b] = w.balls, law = hertzContact(a, b, 0.95);
  for (const speed of [3, 5, 9]) assert.ok(law.duration(speed) > 245e-6 && law.duration(speed) < 320e-6, `contact of ${(law.duration(speed) * 1e6).toFixed(0)} µs at ${speed} m/s`);
  for (const speed of [0.3, 1, 3, 9]) {
    const pair = frictionless(table(['1'])), [c, o] = pair.balls;
    o.pos = { x: 0, z: 0 }; c.pos = { x: -2 * c.radius - 1e-9, z: 0 }; c.vel = { x: speed, z: 0 };
    pair.integrateCluster(pair.balls, 0.0009);
    near((o.vel.x - c.vel.x) / speed, 0.95, 0.002, `restitution at ${speed} m/s`);
  }
}

// An isolated collision keeps its closed form; integrating the same hit as a
// spring has to agree, spin, cut and all.
for (const [cut, roll, side, speed] of [[0, 0, 0, 3], [30, 0, 0, 1.5], [30, 1, 0, 1.5], [60, 1, -0.8, 5]]) {
  const hit = (spring) => {
    const w = table(['1']), [c, o] = w.balls, R = c.radius, a = cut * Math.PI / 180;
    o.pos = { x: 0, z: 0 }; c.pos = { x: -2 * R * Math.cos(a), z: -2 * R * Math.sin(a) };
    c.vel = { x: speed, z: 0 }; c.omega = { x: 0, y: side * speed / R, z: -roll * speed / R };
    if (spring) { c.pos.x -= speed * 1e-7; w.integrateCluster(w.balls, 0.0009); } else w.resolvePair(c, o);
    return [c.vel.x, c.vel.z, o.vel.x, o.vel.z, c.omega.y * R, c.omega.z * R, o.omega.y * R, o.omega.z * R].map((v) => v / speed);
  };
  const closed = hit(false);
  hit(true).forEach((v, i) => near(v, closed[i], 0.015, `spring vs impulse at ${cut}°, component ${i}`));
}

// A ball driven into two touching ones BOUNCES BACK.  For elastic Hertz
// spheres the answer is classical: −0.071, 0.076, 0.995.  Pairwise impulses
// make the cue ball follow on instead.  The step size must not matter: a
// slow-motion replay is the same collision.
function line(n, dt, restitution) {
  const w = frictionless(table(['1', '2', '3'].slice(0, n))), [c, ...rest] = w.balls;
  if (restitution) w.params.restitutionBall = restitution;
  rest.forEach((ball, i) => { ball.pos = { x: i * (2 * c.radius + 1e-7), z: 0 }; });
  c.pos = { x: -0.0651234, z: 0 }; c.vel = { x: 3, z: 0 }; c.state = 'sliding';
  for (let t = 0; t < 0.006; t += dt) w.step(dt);
  assert.equal(w.softContacts.size, 0, 'the collision never ended');
  return w.balls.map((ball) => ball.vel.x / 3);
}
line(2, 1e-3, 0.9999999).forEach((v, i) => near(v, [-0.071, 0.076, 0.995][i], 0.002, 'elastic Hertz triple'));
for (const n of [2, 3]) {
  const normal = line(n, 1e-3);
  assert.ok(normal[0] < -0.04, 'the cue ball must rebound from frozen balls');
  for (const dt of [1e-4, 1e-5]) line(n, dt).forEach((v, i) => near(v, normal[i], 5e-4, `frozen line of ${n} at dt=${dt}`));
}

// A split shot leaves symmetrically whatever the order of the ball array,
// conserves momentum and loses energy.
{
  const split = (order) => {
    const w = frictionless(table(['1', '2'])), [c, a, b] = w.balls, R = c.radius;
    w.balls = order.map((id) => w.getBall(id));
    a.pos = { x: 0, z: R + 1e-8 }; b.pos = { x: 0, z: -R - 1e-8 }; c.pos = { x: -0.15, z: 0 }; c.vel = { x: 3, z: 0 }; c.state = 'sliding';
    const energy = w.totalEnergy();
    for (let i = 0; i < 80; i += 1) w.step(0.001);
    assert.ok(w.totalEnergy() < energy);
    near(c.vel.x + a.vel.x + b.vel.x, 3, 1e-12, 'momentum along the shot'); near(c.vel.z + a.vel.z + b.vel.z, 0, 1e-12, 'momentum across it');
    near(a.vel.x, b.vel.x, 1e-9, 'split speed'); near(a.vel.z, -b.vel.z, 1e-9, 'split direction');
    return a.vel.x;
  };
  near(split(['cue', '1', '2']), split(['2', '1', 'cue']), 1e-9, 'split depends on array order');
}

// Breaks: no energy from nowhere, every shot comes to rest, and most of the
// blow gets out of the rack.
for (const mode of ['chineseEight', 'nine', 'snooker']) for (let rackSeed = 1; rackSeed <= 6; rackSeed += 1) {
  const w = new PhysicsWorld(mode, { silent: true, rackSeed }), cue = w.getCueBall(), apex = w.getBall(mode === 'snooker' ? 'red1' : '1').pos;
  if (mode === 'snooker') cue.pos = { x: apex.x - 0.7, z: 0.25 };
  w.strike({ direction: { x: apex.x - cue.pos.x, z: apex.z - cue.pos.z }, speed: 11, tipY: 0.05, elevation: 4 });
  const start = w.totalEnergy(); let peak = start, before = start, kept = 0, steps = 0, struck = false;
  w.onEvent((e) => { if (e.type === 'ball-ball') struck = true; });
  while (w.isMoving() && steps < 30000) {
    if (!struck && !w.softContacts.size) before = w.totalEnergy();
    w.step(0.001); steps += 1; peak = Math.max(peak, w.totalEnergy());
    if (struck && !kept && !w.softContacts.size) kept = w.totalEnergy() / before;
  }
  assert.ok(steps < 30000, `${mode} rack ${rackSeed} never settled`);
  assert.ok(peak <= start * (1 + 1e-9), `${mode} rack ${rackSeed} gained energy`);
  assert.ok(kept > 0.6 && kept < 0.95, `${mode} rack ${rackSeed} kept ${(kept * 100).toFixed(0)} % of the break`);
}

// Dropped from any height a ball comes to rest.  One that ended a step within
// a micrometre of the slate used to be taken for a ball on the cloth, its fall
// frozen in: about 1 jump in 400 never finished.
for (let k = 0; k < 1500; k += 1) {
  const w = table([], 'practice'), [c] = w.balls;
  c.posY = 0.002 + k * 7.3e-6; c.state = 'airborne';
  let steps = 0;
  while (w.isMoving() && steps < 2000) { w.step(0.001); steps += 1; }
  assert.ok(steps < 2000, `a ball dropped from ${(0.002 + k * 7.3e-6) * 1000} mm never settled`);
}

// A ball potted in the middle of a contact takes the contact with it.
{
  const w = table(['1']), [c, o] = w.balls;
  o.pos = { x: 0, z: 0 }; c.pos = { x: -2 * c.radius + 1e-5, z: 0 }; c.vel = { x: 1, z: 0 };
  w.integrateCluster(w.balls, 0);
  assert.equal(w.softContacts.size, 1);
  const copy = w.clone(), snapshot = w.snapshot();
  w.captureBall(o, w.table.pockets[0]);
  w.step(0.001);
  assert.equal(w.softContacts.size, 0, 'a potted ball left a contact behind');
  assert.equal(copy.softContacts.size, 1, 'a clone must own its contacts');
  w.restore(snapshot); assert.equal(w.softContacts.size, 1, 'undo lost a contact in progress');
}

// The faintest touch counts at any speed.  Two balls overlapping by 50 µm at
// 12 m/s share less than a third of a millisecond step; checking only the
// positions between steps let most of them pass.
{
  let missed = 0;
  for (let phase = 0; phase < 40; phase += 1) {
    const w = table(['1']), [c, o] = w.balls;
    o.pos = { x: 0, z: 2 * c.radius - 5e-5 }; c.pos = { x: -0.1 - phase * 0.0003, z: 0 }; c.vel = { x: 12, z: 0 }; c.state = 'sliding';
    let hit = false; w.onEvent((e) => { if (e.type === 'ball-ball') hit = true; });
    for (let i = 0; i < 25; i += 1) w.step(0.001);
    if (!hit) missed += 1;
  }
  assert.equal(missed, 0, `${missed} of 40 feather-thin hits were missed`);
}

// The nap carries a slow ball sideways, towards the end it is combed to, and
// a firm one hardly at all.  Napless pool cloth does nothing of the kind.
{
  const drift = (mode, speed) => {
    const w = new PhysicsWorld(mode, { silent: true }), c = w.getCueBall(), R = c.radius;
    w.balls = [c]; c.pos = { x: 0.3, z: -w.table.height / 2 + 0.1 }; c.vel = { x: 0, z: speed }; c.omega = { x: speed / R, y: 0, z: 0 }; c.state = 'rolling';
    while (w.isMoving() && c.pos.z < w.table.height / 2 - 0.1) w.step(0.001);
    return c.pos.x - 0.3;
  };
  const slow = drift('snooker', 0.42);
  assert.ok(slow > 0.004 && slow < 0.02, `slow roll across the nap drifted ${(slow * 1000).toFixed(1)} mm`);
  assert.ok(drift('snooker', 2) < slow / 10, 'a firm shot should barely feel the nap');
  assert.equal(drift('eight', 0.42), 0);
}

console.log('CueLab cluster physics passed (Hertz contact, frozen lines, split shots, 18 breaks, 1500 landings, grazes, nap drift).');
