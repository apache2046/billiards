'use strict';

// Whole situations played through the real app, without a browser.
const assert = require('node:assert/strict');
const { $, start, frame, settle, playAt, only, key, pointer, fire, toasts, missing, audio, now, advance } = require('./app-harness.js');
const { snookerSpots } = BilliardsPhysics;
const app = start();
const fresh = (mode, rule = {}) => { app.changeMode(mode); frame(); app.rule = { ...app.rule, ...rule }; app.updateAllUI(); return app.world; };

// ---- Where the cue ball is played from
{
  // CBSA: after a foul on the break it is played from behind the line, even
  // if it never left the table.
  const missTheRack = (mode) => {
    const world = fresh(mode);
    playAt(app, { x: 1.0, z: 0.60 }, 0.30);
    assert.equal(app.rule.ballInHand, 'kitchen', toasts.at(-1));
    return world;
  };
  const chinese = missTheRack('chineseEight');
  assert.ok(chinese.getCueBall().pos.x <= chinese.table.cueStart + 1e-9, `the cue ball stayed at x = ${chinese.getCueBall().pos.x.toFixed(2)}`);

  // WPA lets the player take it where it lies, and then a ball behind the
  // line may be played straight at.  Taken behind the line, it may not.
  for (const taken of [false, true]) {
    const world = missTheRack('eight'), cue = world.getCueBall(), line = world.table.cueStart;
    assert.ok(cue.pos.x > line, 'the WPA player lost the choice of position');
    only(app, { cue: { x: 0.2, z: 0 }, 3: { x: line - 0.25, z: 0 }, 8: { x: 1, z: 0.4 }, 9: { x: 1, z: -0.4 } });
    app.setView('top', false); frame();
    const at = (x) => app.renderer.project({ x, y: cue.radius, z: 0.2 }), start = app.renderer.project({ x: 0.2, y: cue.radius, z: 0 });
    app.pointerDown(pointer(start.x, start.y));
    app.pointerMove(pointer(start.x - 6, start.y)); frame();
    assert.deepEqual([cue.pos.x, app.rule.mayStay], [0.2, true], 'a slip of the hand gave up the position');
    if (taken) { app.pointerMove(pointer(at(line - 0.05).x, at(line - 0.05).y)); frame(); }
    app.pointerUp(pointer(start.x, start.y, { buttons: 0 }));
    assert.deepEqual([cue.pos.x <= line, app.rule.mayStay], [taken, !taken]);
    playAt(app, { x: line - 0.25, z: 0 }, 0.45);
    assert.equal(/线后/.test(toasts.at(-1) || ''), taken, `played from ${taken ? 'behind the line' : 'where it lay'}: ${toasts.at(-1)}`);
    app.setView('perspective', false);
  }
}
{
  // The black levels the scores: back on its spot, even though the cue ball
  // stopped right there, and the cue ball in the D.
  const world = fresh('snooker'), spots = snookerSpots(world.table), corner = world.table.pockets.find((p) => p.id === 'tr').throat;
  const dx = corner.x - spots.black.x, dz = corner.z - spots.black.z, length = Math.hypot(dx, dz);
  only(app, { black: spots.black, cue: { x: spots.black.x - dx / length * 0.45, z: spots.black.z - dz / length * 0.45 } });
  app.rule = { ...app.rule, snookerExpected: 'black', ballInHand: null, scores: [53, 60], currentPlayer: 0 };
  const evaluate = app.evaluateRules;
  let onTheSpot = false;
  app.evaluateRules = function () { const { pos } = world.getCueBall(); onTheSpot = Math.hypot(pos.x - spots.black.x, pos.z - spots.black.z) < world.params.radius; evaluate.call(this); };
  playAt(app, spots.black, 0.381, -0.30);
  delete app.evaluateRules;
  assert.ok(onTheSpot, 'this shot should leave the cue ball on the black spot');
  assert.deepEqual([app.shotRecord.potted, app.rule.decider, app.rule.ballInHand], [['black'], true, 'd']);
  const black = world.getBall('black').pos, cue = world.getCueBall().pos;
  assert.ok(Math.hypot(black.x - spots.black.x, black.z) < 1e-9, `the black went to x = ${black.x.toFixed(3)}`);
  assert.ok(cue.x <= spots.baulk + 1e-9 && Math.hypot(cue.x - spots.baulk, cue.z) <= spots.dRadius + 1e-9, 'the cue ball is not in the D');
}

// ---- Layouts set up by hand
{
  const world = fresh('snooker'), spots = snookerSpots(world.table), place = (keep) => {
    app.togglePlacement();
    world.balls.forEach((ball) => { if (ball.id !== 'cue' && !keep[ball.id]) app.sendToTray(ball); });
    Object.entries(keep).forEach(([id, pos]) => { world.getBall(id).pos = { ...pos }; });
    app.togglePlacement();
  };
  const { yellow, green, brown, blue, pink, black } = spots;
  place({ yellow, green, brown, blue, pink, black });
  assert.equal(app.rule.snookerExpected, 'yellow', 'the colours are on, but the game waits for a red');
  fresh('snooker');
  place({ yellow: { x: 0, z: 0.60 }, black });
  world.getCueBall().pos = { x: 0, z: 0.10 };
  playAt(app, { x: 0, z: 0.60 }, 0.3, -0.25);
  assert.deepEqual([app.shotRecord.potted, app.rule.snookerExpected], [['yellow'], 'black'], 'a colour that was never placed is on');
  // With nothing but the cue ball on the table it just comes back.
  fresh('snooker');
  place({});
  assert.match($('#shotHint').textContent, /自由练习/);
  const cue = world.getCueBall(), pocket = world.table.pockets.find((p) => p.id === 'tr').throat;
  playAt(app, pocket, 0.5);
  assert.deepEqual([app.shotRecord.potted, cue.pocketed, toasts, app.rule.scores, app.rule.pendingChoice], [['cue'], false, [], [0, 0], null]);
}

// ---- Around the stroke
{
  // Undo during the back swing takes back the swing, not the shot before it.
  fresh('practice');
  playAt(app, { x: 0, z: 0.4 }, 0.3); playAt(app, { x: 0, z: -0.4 }, 0.3);
  const before = [app.shotNumber, app.undoStack.length];
  app.stroke(); frame(); frame();
  assert.ok(app.swing && !app.world.inShot);
  app.undo();
  assert.deepEqual([app.swing, app.shotNumber, app.undoStack.length], [null, ...before], 'undo in mid-swing lost a finished shot');
}
{
  // After a click on a control Space plays the shot; it presses the control
  // again only for somebody who came to it by keyboard.
  fresh('nine', { breakShot: false, ballInHand: null, pushOut: 'available' });
  const button = $('#pushOutToggle'), space = () => { if (!key(' ').prevented) document.activeElement.click(0); };
  button.click();
  assert.equal(app.rule.pushOut, 'declared');
  space();
  assert.ok(app.rule.pushOut === 'declared' && app.swing, 'Space withdrew the push out');
  settle(app);
  assert.equal(app.rule.pendingChoice?.kind, 'pushOut', toasts.at(-1));
  fresh('nine', { breakShot: false, ballInHand: null, pushOut: 'available' });
  key('Tab'); button.focus();
  space();
  assert.ok(app.rule.pushOut === 'declared' && !app.swing, 'a control cannot be pressed by keyboard');
  document.activeElement.blur();
}
for (const view of ['perspective', 'top', 'player']) {
  // A cue ball in hand stays under a hand that keeps still.
  const world = fresh('nine', { breakShot: false, ballInHand: 'table' }), cue = world.getCueBall();
  only(app, { cue: { x: -0.3, z: 0 }, 9: { x: 1.1, z: 0.5 } });
  app.aimDirection = { x: 1, z: 0 }; app.setView(view, false); frame(); frame();
  const from = app.renderer.project({ x: cue.pos.x, y: cue.radius, z: cue.pos.z });
  app.pointerDown(pointer(from.x, from.y));
  for (let i = 1; i <= 5; i += 1) { app.pointerMove(pointer(from.x + 8 * i, from.y)); frame(); }
  const held = { ...cue.pos };
  for (let i = 0; i < 40; i += 1) { app.pointerMove(pointer(from.x + 40 + i % 2, from.y)); frame(); }
  assert.ok(app.placementDrag && Math.hypot(cue.pos.x - held.x, cue.pos.z - held.z) < 0.02, `${view}: the ball ran ${Math.hypot(cue.pos.x - held.x, cue.pos.z - held.z).toFixed(2)} m from under the pointer`);
  app.pointerUp(pointer(from.x + 40, from.y, { buttons: 0 }));
}
{
  // Pointing above the horizon points at nothing, not behind the player.
  app.setView('player', false); frame();
  assert.equal(app.renderer.screenToTable(600, 2, 0.028), null);
  assert.ok(app.renderer.screenToTable(600, 600, 0.028));
  app.setView('perspective', false);
}

{
  // A label at the edge of the screen moves in to be read in full; one whose
  // ball is out of sight stays out of sight.
  const { renderer } = app, ctx = $('#overlay').getContext(), drawn = [];
  ctx.fillText = (text, x) => drawn.push(x);
  for (const x of [3, 600, renderer.cssWidth - 3, -80]) { renderer.project = () => ({ x, y: 100 }); app.tag(ctx, {}, 10, '自由球'); }
  delete renderer.project; ctx.fillText = () => {};
  const half = (50 + 14) / 2;
  assert.ok(drawn[0] >= half && drawn[1] === 600 && drawn[2] <= renderer.cssWidth - half && drawn[3] === -80, `labels at ${drawn}`);
}

// ---- The loop, the picture and the sound
{
  // An older browser lacks roundRect; one bad frame must not stop the game.
  fresh('chineseEight');
  missing.add('roundRect');
  for (let i = 0; i < 3; i += 1) frame();
  missing.clear();
  const draw = app.drawGuides;
  app.drawGuides = () => { throw new Error('a broken overlay'); };
  assert.throws(() => frame(), /a broken overlay/);
  app.drawGuides = draw;
  frame();
}
{
  // Fewer pixels are only worth it if they buy frames: a display held at
  // 30 Hz keeps its sharp picture, a slow machine gets a faster one, and one
  // that was busy for a while gets the sharp picture back.
  const { renderer } = app, start = () => Object.assign(renderer, { pace: null, resolutionScale: 1, quality: { trial: null, settled: false, calm: 0, patience: 20 } });
  const run = (seconds, gap) => { let changes = 0; for (let t = 0; t < seconds * 1000;) { const scale = renderer.resolutionScale, ms = gap(scale); advance(ms); t += ms; renderer.keepPace(); changes += renderer.resolutionScale !== scale; } return changes; };
  const slow = (scale) => Math.max(1000 / 60, 45 * scale * scale);
  start(); run(20, () => 1000 / 30);
  assert.equal(renderer.resolutionScale, 1, 'a 30 Hz display was given a blurred picture');
  start(); run(10, slow);
  assert.ok(renderer.resolutionScale < 0.8 && renderer.resolutionScale > 0.4, `a slow machine draws at ${renderer.resolutionScale}`);
  start(); run(30, (scale) => 160 * scale * scale);
  assert.ok(renderer.resolutionScale > 0.5, `nothing can be recognised at ${renderer.resolutionScale}`);
  start();
  assert.ok(run(600, slow) < 20, 'the picture pulses on a slow machine');
  run(300, () => 1000 / 60);
  assert.equal(renderer.resolutionScale, 1, 'the picture stays blurred after the load has gone');
}
{
  // Sounds end with the scene they belong to, and none wait for the first
  // click to go off all together.
  const world = fresh('chineseEight');
  app.sound.setEnabled(true);
  const quiet = audio.playing.size, { context } = app.sound;
  context.resume = () => Promise.reject(new Error('no click yet'));
  context.state = 'suspended';
  for (let i = 0; i < 20; i += 1) app.sound.pocketed(2, {});
  assert.equal(audio.playing.size, quiet, 'sounds pile up behind a sleeping context');
  context.state = 'running';
  app.setSlowMotionRate(1 / 100, true);
  const sounds = () => [...audio.playing].filter((node) => !node.loop), gains = audio.gains.length;
  app.sound.pocketed(1, {});
  app.handlePhysicsEvent({ type: 'landed', ballId: '1', pocketId: 'tr', position: { x: 1.2, z: -0.6 } });
  assert.equal(sounds().length, 2, 'a ball lands in the pocket without a sound');
  const longest = () => Math.max(...sounds().map((node) => node.buffer.duration));
  assert.ok(longest() < 1, `a pot in slow motion is one sound of ${longest().toFixed(1)} s`);
  app.sound.dropped(1 / 100, {});
  assert.ok(longest() < 3, `a ball takes ${longest().toFixed(0)} s to reach the floor`);
  app.resetRack();
  assert.equal(audio.playing.size, quiet, 'a new rack still plays the old shot');
  assert.ok(audio.gains.slice(gains).every((node) => node.gain.value === 0), 'the old shot is cut off, not faded');
  // Sounds that have ended make room for others.
  for (let i = 0; i < 120; i += 1) { app.sound.pocketed(1, {}); if (i % 20 === 19) sounds().forEach((node) => node.stop()); }
  app.sound.pocketed(1, {});
  assert.equal(sounds().length, 1, 'the table has fallen silent');
  app.sound.stop();
  app.setSlowMotionRate(1, true);
  app.power = 0.8; app.shoot();
  for (let i = 0; i < 30; i += 1) frame();
  assert.ok(world.isMoving() && app.sound.rolling.gain.value > 0, 'rolling balls are silent');
  document.hidden = true; fire('visibilitychange');
  assert.equal(app.sound.rolling.gain.value, 0, 'balls rumble on behind a hidden tab');
  document.hidden = false; fire('visibilitychange');
  app.undo(); app.sound.setEnabled(false);
}

console.log(`CueLab app passed (cue ball in hand, hand-made layouts, stroke and undo, views, frame loop, pacing, sound; ${Math.round(now() / 1000)} s of play).`);
