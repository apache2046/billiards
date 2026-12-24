'use strict';

// The laws of each game, played out on paper: no page, no physics.
const assert = require('node:assert/strict');
require('./load.js');
const { createGame, createPractice, judge, choose, choiceFor, togglePushOut, hint } = BilliardsRules;
const { ShotRecord, summarise, spotBall, spotBalls, clampInHand, placeCueInHand, isSnookered } = BilliardsReferee;
const { PhysicsWorld, snookerSpots } = BilliardsPhysics;

const ball = (number) => ({ id: String(number), number, kind: number > 8 ? 'stripe' : 'solid', value: 0 });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// A stroke described by exceptions to "hit `first`, a ball reached a rail".
function shot(before, { first, potted = [], offTable = [], ...rest } = {}) {
  const make = before.length && before[0].number != null ? ball : colour;
  const gone = [...potted, ...offTable];
  return { first: first == null ? null : make(first), potted: potted.map(make), offTable: offTable.map(make), cuePotted: false, cueOff: false,
    railAfterContact: true, railBalls: [], before, after: before.filter((b) => !gone.some((id) => b.id === String(id))), illegalKitchen: false, snookered: false, lot: 0, ...rest };
}
const play = (game, stroke) => judge(Object.freeze(game), stroke);

// ---- Eight-ball
const full = range(1, 15).map(ball);
const open = (mode = 'chineseEight') => createPractice(mode);
const grouped = (mode = 'chineseEight') => ({ ...open(mode), groups: ['solid', 'stripe'] });
{
  // The break: four balls to a cushion or a pot; the 8 is only spotted.
  let r = play(createGame('chineseEight'), shot(full, { first: 1, railBalls: ['1', '2', '3', '4'] }));
  assert.deepEqual([r.game.currentPlayer, r.game.ballInHand, r.game.winner], [1, null, null]);
  r = play(createGame('chineseEight'), shot(full, { first: 1, potted: [8], railBalls: ['1'] }));
  assert.deepEqual([r.spots, r.game.winner, r.game.currentPlayer, r.game.groups], [[{ id: '8', spot: 'foot' }], null, 0, [null, null]]);
  r = play(createGame('chineseEight'), shot(full, { first: 1, potted: [3], cuePotted: true }));
  assert.deepEqual([r.game.currentPlayer, r.game.ballInHand], [1, 'kitchen']);
  // An illegal break is the opponent's to answer, a second one is fatal.
  r = play(createGame('chineseEight'), shot(full, { first: 1, railBalls: ['1', '2', '3'] }));
  assert.deepEqual(r.game.pendingChoice, { kind: 'illegalBreak', chooser: 1, breaker: 0 });
  assert.equal(choiceFor(r.game).options.length, 3);
  assert.equal(choose(r.game, 'nonsense'), null);
  assert.deepEqual([choose(r.game, 'accept').game.currentPlayer, choose(r.game, 'accept').game.ballInHand], [1, 'table']);
  const self = choose(r.game, 'rebreak-self');
  assert.ok(self.rerack && self.game.currentPlayer === 1 && self.game.breakShot && self.game.breakWarning == null);
  const again = choose(r.game, 'rebreak-breaker');
  assert.ok(again.rerack && again.game.currentPlayer === 0 && again.game.breakWarning === 0);
  assert.equal(play(again.game, shot(full, { first: 1, railBalls: ['1'] })).game.winner, 1);
}
{
  // WPA: an illegal break may be accepted as the balls lie, and breaking
  // badly again costs nothing but another choice.
  const weak = shot(full, { first: 1, railBalls: ['1', '2'] }), taken = choose(play(createGame('eight'), weak).game, 'accept').game;
  assert.deepEqual([taken.currentPlayer, taken.ballInHand], [1, null]);
  const again = choose(play(createGame('eight'), weak).game, 'rebreak-breaker').game, second = play(again, weak).game;
  assert.deepEqual([second.winner, second.pendingChoice?.kind], [null, 'illegalBreak']);
  // Fouling on the break: CBSA lifts the cue ball behind the line, WPA lets
  // it be played where it lies.
  const foul = shot(full, { first: null, railAfterContact: false });
  const cbsa = play(createGame('chineseEight'), foul), wpa = play(createGame('eight'), foul), scratch = play(createGame('eight'), { ...foul, cuePotted: true });
  assert.deepEqual([cbsa, wpa, scratch].map((r) => [r.lift, r.game.mayStay]), [[true, false], [false, true], [true, false]]);
  assert.equal(play(wpa.game, shot(full, { first: 1 })).game.mayStay, false, 'the choice of position outlives the stroke');
}
{
  // An open table: CBSA wants the group struck first, WPA any legal pot.
  assert.deepEqual(play(open(), shot(full, { first: 3, potted: [10] })).game.groups, [null, null]);
  assert.equal(play(open(), shot(full, { first: 3, potted: [10] })).game.currentPlayer, 1);
  assert.deepEqual(play(open(), shot(full, { first: 3, potted: [10, 2] })).game.groups, ['solid', 'stripe']);
  assert.deepEqual(play(open('eight'), shot(full, { first: 3, potted: [10] })).game.groups, ['stripe', 'solid']);
  assert.match(play(open(), shot(full, { first: 8 })).message, /开放球局先碰 8 号球/);
}
{
  // Fouls hand over the table with ball in hand; plain misses do not.
  for (const [stroke, reason] of [
    [{ first: 10 }, /先碰了对方球组/], [{ first: 8 }, /提前先碰 8 号球/], [{ first: null, railAfterContact: false }, /未碰到/],
    [{ first: 2, railAfterContact: false }, /没有球碰库/], [{ first: 2, offTable: [5] }, /目标球飞出/], [{ first: 2, cuePotted: true }, /母球落袋/], [{ first: 2, cueOff: true }, /母球飞出/],
    [{ first: 2, illegalKitchen: true }, /线后/],
  ]) {
    const r = play(grouped(), shot(full, stroke));
    assert.match(r.message, reason); assert.deepEqual([r.game.currentPlayer, r.game.ballInHand], [1, 'table']);
  }
  const miss = play(grouped(), shot(full, { first: 2 }));
  assert.deepEqual([miss.game.currentPlayer, miss.game.ballInHand, miss.message], [1, null, '']);
  assert.equal(play(grouped(), shot(full, { first: 2, potted: [2], railAfterContact: false })).game.currentPlayer, 0, 'a pot needs no cushion');
}
{
  // The 8: only alone, only cleanly.
  const last = [ball(5), ball(8), ball(12)], only = [ball(8), ball(12)];
  assert.equal(play(grouped(), shot(only, { first: 8, potted: [8] })).game.winner, 0);
  assert.equal(play(grouped(), shot(only, { first: 8, potted: [8], cuePotted: true })).game.winner, 1);
  assert.equal(play(grouped(), shot(last, { first: 5, potted: [5, 8] })).game.winner, 1, 'the 8 together with the last ball of the group loses');
  assert.equal(play(grouped(), shot(only, { first: 8, offTable: [8] })).game.winner, 1);
  assert.equal(play(grouped(), shot(only, { first: 12 })).game.ballInHand, 'table');
}

// ---- Nine-ball (WPA)
{
  const rack = range(1, 9).map(ball), later = { ...createGame('nine'), breakShot: false, ballInHand: null };
  let r = play(createGame('nine'), shot(rack, { first: 1, railBalls: ['1', '2'] }));
  assert.match(r.message, /只有 2 颗/); assert.equal(r.game.ballInHand, 'table');
  assert.equal(play(createGame('nine'), shot(rack, { first: 1, potted: [9] })).game.winner, 0, 'the 9 on a legal break wins');
  assert.match(play(later, shot(rack, { first: 1, railAfterContact: false })).message, /没有球碰库/);
  assert.match(play(later, shot(rack, { first: 4 })).message, /应先碰 1 号球/);
  assert.equal(play(later, shot(rack, { first: 1, potted: [9] })).game.winner, 0, 'a combination on the 9 wins');
  r = play(later, shot(rack, { first: 4, potted: [9] }));
  assert.deepEqual([r.game.winner, r.spots], [null, [{ id: '9', spot: 'foot' }]]);

  // The push out: announced right after the break, then the opponent picks.
  r = play(createGame('nine'), shot(rack, { first: 1, railBalls: ['1', '2', '3', '4'] }));
  assert.deepEqual([r.game.pushOut, r.game.currentPlayer], ['available', 1]);
  const declared = togglePushOut(r.game);
  assert.equal(declared.pushOut, 'declared'); assert.equal(togglePushOut(declared).pushOut, 'available');
  assert.equal(togglePushOut(later), later, 'no push out later in the rack');
  const pushed = play(declared, shot(rack, { first: null, railAfterContact: false }));
  assert.deepEqual(pushed.game.pendingChoice, { kind: 'pushOut', chooser: 0, shooter: 1 });
  assert.equal(choose(pushed.game, 'take').game.currentPlayer, 0); assert.equal(choose(pushed.game, 'return').game.currentPlayer, 1);
  assert.deepEqual(play(declared, shot(rack, { first: 5, potted: [9] })).game.winner, null, 'a 9 pushed in does not win');
  assert.equal(play(declared, shot(rack, { first: 5, cuePotted: true })).game.ballInHand, 'table', 'a scratch is still a foul');
  assert.equal(play(r.game, shot(rack, { first: 1 })).game.pushOut, null, 'the chance passes with the stroke');

  // Three fouls in a row, counted per player; a legal stroke clears them.
  let game = later;
  const foul = () => { game = play({ ...game, currentPlayer: 0 }, shot(rack, { first: 4 })).game; };
  foul(); foul(); assert.equal(game.winner, null); assert.equal(game.fouls[0], 2);
  assert.equal(play({ ...game, currentPlayer: 1 }, shot(rack, { first: 1 })).game.fouls[0], 2, 'the opponent does not clear them');
  assert.equal(play({ ...game, currentPlayer: 0 }, shot(rack, { first: 1 })).game.fouls[0], 0);
  foul(); assert.equal(game.winner, 1);
}

// ---- Snooker (WPBSA)
function colour(id) {
  const value = { yellow: 2, green: 3, brown: 4, blue: 5, pink: 6, black: 7 }[id] || 1;
  return { id: String(id), number: null, kind: 'snooker', value };
}
const colours = ['yellow', 'green', 'brown', 'blue', 'pink', 'black'].map(colour);
const reds = (n) => range(1, n).map((i) => colour(`red${i}`));
const on = (snookerExpected, extra = {}) => ({ ...createGame('snooker'), ballInHand: null, snookerExpected, ...extra });
{
  assert.equal(createGame('snooker').ballInHand, 'd', 'the break-off is played from the D');
  const table = [...reds(3), ...colours];
  let r = play(on('red'), shot(table, { first: 'red1', potted: ['red1', 'red2'] }));
  assert.deepEqual([r.game.scores, r.game.snookerExpected, r.spots], [[2, 0], 'color', []]);
  r = play(on('color'), shot(table, { first: 'pink', potted: ['pink'] }));
  assert.deepEqual([r.game.scores, r.game.snookerExpected, r.spots], [[6, 0], 'red', [{ id: 'pink', spot: 'own' }]]);
  r = play(on('color'), shot(colours, { first: 'black', potted: ['black'] }));
  assert.deepEqual([r.game.scores[0], r.game.snookerExpected, r.spots.length], [7, 'yellow', 1], 'the colour after the last red comes back');
  r = play(on('color'), shot(table, { first: 'blue' }));
  assert.deepEqual([r.game.currentPlayer, r.game.snookerExpected], [1, 'red'], 'a miss never passes on "any colour"');
  r = play(on('yellow'), shot(colours, { first: 'yellow', potted: ['yellow'] }));
  assert.deepEqual([r.game.scores[0], r.game.snookerExpected, r.spots], [2, 'green', []]);
}
{
  // Penalties: at least 4, else the dearest ball involved.
  const table = [...reds(3), ...colours], cost = (state, stroke) => play(state, shot(table, stroke)).game.scores[1];
  assert.equal(cost(on('red'), { first: null }), 4);
  assert.equal(cost(on('red'), { first: 'black' }), 7);
  assert.equal(cost(on('red'), { first: 'red1', potted: ['pink'] }), 6);
  assert.equal(cost(on('color'), { first: 'blue', potted: ['red1'] }), 5);
  assert.equal(cost(on('color'), { first: 'blue', potted: ['black'] }), 7, 'only the nominated colour may be potted');
  assert.equal(cost(on('red'), { first: 'red1', offTable: ['blue'] }), 5);
  let r = play(on('red'), shot(table, { first: 'red1', cuePotted: true }));
  assert.deepEqual([r.game.ballInHand, r.game.pendingChoice], ['d', { kind: 'snookerFoul', chooser: 1, offender: 0 }], 'an in-off is played from the D');
  assert.equal(choose(r.game, 'return').game.currentPlayer, 0); assert.equal(choose(r.game, 'return').game.ballInHand, 'd');
  r = play(on('red'), shot(table, { first: 'pink', potted: ['pink', 'black'] }));
  assert.deepEqual(r.spots.map((s) => s.id), ['black', 'pink'], 'the highest colour is spotted first');
}
{
  // A free ball stands in for the ball on, at its value, and comes back.
  const table = [...reds(3), ...colours];
  let r = play(on('red'), shot(table, { first: null, snookered: true }));
  assert.equal(r.game.freeBall, true); assert.match(hint(choose(r.game, 'take').game, table), /自由球/);
  assert.equal(choose(r.game, 'return').game.freeBall, false, 'the offender gets no free ball');
  const free = choose(r.game, 'take').game;
  r = play(free, shot(table, { first: 'black', potted: ['black', 'red1'] }));
  assert.deepEqual([r.game.scores[1], r.game.snookerExpected, r.spots, r.game.freeBall], [4 + 2, 'color', [{ id: 'black', spot: 'own' }], false]);
  // It is worth the ball on in a foul too: going in off a "red" costs four.
  assert.equal(play(on('red', { freeBall: true }), shot(table, { first: 'black', cuePotted: true })).game.scores[1], 4);
  assert.equal(play(on('blue', { freeBall: true }), shot(colours, { first: 'black', cuePotted: true })).game.scores[1], 5);
  assert.equal(play(on('red', { freeBall: true }), shot(table, { first: 'black', potted: ['pink'] })).game.scores[1], 6, 'another colour keeps its own value');
  r = play(on('yellow', { freeBall: true }), shot(colours, { first: 'pink', potted: ['pink'] }));
  assert.deepEqual([r.game.scores[0], r.game.snookerExpected, r.spots], [2, 'yellow', [{ id: 'pink', spot: 'own' }]]);
}
{
  // The end of the frame, and the re-spotted black.
  const black = [colour('black')], potBlack = shot(black, { first: 'black', potted: ['black'] });
  assert.equal(play(on('black', { scores: [50, 60] }), potBlack).game.winner, 1, 'potting the black does not win a lost frame');
  let r = play(on('black', { scores: [53, 60] }), { ...potBlack, lot: 1 });
  assert.deepEqual([r.game.winner, r.game.decider, r.game.currentPlayer, r.game.ballInHand, r.spots], [null, true, 1, 'd', [{ id: 'black', spot: 'own' }]]);
  assert.equal(play(r.game, shot(black, { first: null })).game.winner, 0, 'a foul on the re-spotted black loses the frame');
  assert.equal(play(on('black', { scores: [60, 50] }), shot(black, { first: null })).game.winner, 0, 'the first foul on the last black ends the frame');
  assert.equal(r.lift, true, 'the re-spotted black is played from the D');
  // The cue ball alone on the table is practice, whatever becomes of it.
  for (const mode of ['chineseEight', 'eight', 'nine', 'snooker']) {
    for (const cuePotted of [false, true]) {
      const { game, lift } = play(createPractice(mode, []), shot([], { first: null, cuePotted, railAfterContact: false }));
      assert.deepEqual([game.currentPlayer, game.scores, game.fouls, game.pendingChoice, game.winner, lift], [0, [0, 0], [0, 0], null, null, false], `${mode}: a stroke on the empty table was judged`);
    }
  }
  // A layout set up by hand may lack any ball: the next one there is on.
  const some = ['yellow', 'blue'].map(colour);
  assert.equal(createPractice('snooker', some).snookerExpected, 'yellow');
  r = play(createPractice('snooker', some), shot(some, { first: 'yellow', potted: ['yellow'] }));
  assert.equal(r.game.snookerExpected, 'blue');
  assert.equal(play(r.game, shot([colour('blue')], { first: 'blue', potted: ['blue'] })).game.winner, 0, 'an empty table ends the frame');
  assert.equal(play(createPractice('snooker', reds(3)), shot(reds(3), { first: 'red1', potted: ['red1'] })).game.snookerExpected, 'red', 'no colours on the table, but one is on');
  // The colour that follows the last red comes back and is the first to clear.
  assert.equal(play(on('color'), shot(colours, { first: 'yellow', potted: ['yellow'] })).game.snookerExpected, 'yellow');
}

// ---- The referee on a real table
{
  const w = new PhysicsWorld('snooker', { silent: true }), spots = snookerSpots(w.table);
  w.getBall('pink').pocketed = true;
  Object.assign(w.getBall('red1').pos, spots.pink);
  assert.ok(spotBall(w, 'pink', 'own'));
  assert.ok(w.getBall('pink').pos.x > spots.pink.x + 2 * w.params.radius && Math.abs(w.getBall('pink').pos.z) < 1e-9, 'a covered colour goes behind its spot');
  w.getBall('yellow').pocketed = true; w.getBall('blue').pocketed = true;
  Object.assign(w.getBall('red2').pos, spots.yellow);
  assert.ok(spotBall(w, 'yellow', 'own'));
  assert.deepEqual(w.getBall('yellow').pos, spots.blue, 'then the highest free spot');
}
{
  // Two colours to spot: one whose own spot is free goes there before a
  // dearer one may take that spot (WPBSA 3.7).
  const w = new PhysicsWorld('snooker', { silent: true }), spots = snookerSpots(w.table), R = w.params.radius;
  w.balls.forEach((b) => { if (b.value === 1 && b.id !== 'red1') b.pocketed = true; });
  w.getBall('red1').pos = { ...spots.black }; w.getBall('pink').pocketed = true; w.getBall('black').pocketed = true;
  spotBalls(w, [{ id: 'black', spot: 'own' }, { id: 'pink', spot: 'own' }]);
  assert.deepEqual(w.getBall('pink').pos, spots.pink, 'the pink lost its own free spot to the black');
  assert.ok(w.getBall('black').pos.x > spots.black.x + 2 * R - 1e-9 && w.getBall('black').pos.z === 0);
}
for (const mode of ['chineseEight', 'nine']) {
  const w = new PhysicsWorld(mode, { silent: true }), id = mode === 'nine' ? '9' : '8', R = w.params.radius;
  const target = w.getBall(id); target.pocketed = true;
  assert.ok(spotBall(w, id, 'foot'));
  assert.ok(w.balls.every((b) => b === target || b.pocketed || Math.hypot(b.pos.x - target.pos.x, b.pos.z - target.pos.z) >= 2 * R), 'spotted into another ball');
  assert.ok(target.pos.z === 0 && target.pos.x >= w.table.rackApex, 'spotting runs along the long string towards the foot rail');
}
{
  const w = new PhysicsWorld('snooker', { silent: true }), { baulk, dRadius } = snookerSpots(w.table);
  for (const point of [{ x: 1, z: 0 }, { x: -9, z: 0 }, { x: baulk - 0.1, z: 0.8 }]) {
    const p = clampInHand(w, 'd', point);
    assert.ok(p.x <= baulk + 1e-9 && Math.hypot(p.x - baulk, p.z) <= dRadius + 1e-9, 'outside the D');
  }
  const pool = new PhysicsWorld('nine', { silent: true });
  assert.equal(clampInHand(pool, 'kitchen', { x: 0.5, z: 0.1 }).x, pool.table.cueStart);
  pool.getBall('1').pos = { x: pool.table.cueStart, z: 0 };
  assert.ok(placeCueInHand(pool, 'kitchen'));
  assert.ok(Math.hypot(pool.getCueBall().pos.x - pool.table.cueStart, pool.getCueBall().pos.z) >= 2 * pool.params.radius, 'placed onto a ball');
}
{
  // Snookered: even one hidden edge counts, but a red cannot hide a red.
  const w = new PhysicsWorld('snooker', { silent: true }), R = w.params.radius;
  w.balls.forEach((b) => { b.pocketed = !['cue', 'red1', 'red2', 'black'].includes(b.id); });
  const set = (id, x, z) => Object.assign(w.getBall(id), { pos: { x, z }, pocketed: false });
  set('cue', -0.5, 0); set('red1', 0.5, 0); set('red2', 1.2, 0.6); w.getBall('red2').pocketed = true; set('black', 0, 1.5 * R);
  assert.equal(isSnookered(w, 'red', false), true, 'half a red showing is still a snooker');
  set('black', 0, 5 * R); assert.equal(isSnookered(w, 'red', false), false);
  set('black', 0, 0); set('red2', 0.5, 0.6); assert.equal(isSnookered(w, 'red', false), false, 'another red is in full view');
  w.getBall('red2').pocketed = true; assert.equal(isSnookered(w, 'red', true), false, 'from the D there is a way round the black');
  // Two touching reds each cover one edge of the other: still no snooker.
  w.getBall('black').pocketed = true; set('red1', 0.5, R + 1e-4); set('red2', 0.5, -R - 1e-4);
  assert.equal(isSnookered(w, 'red', false), false, 'a red cannot hide a red');
}
{
  // A stroke from behind the line: straight onto a ball behind it is a foul,
  // down the table and back is not, and a ball on the line is fair game.
  const w = new PhysicsWorld('chineseEight', { silent: true }), line = w.table.cueStart, game = { ballInHand: 'kitchen' };
  const contact = { type: 'ball-ball', aId: 'cue', bId: '3', touchTime: 1 };
  const judgeAt = (x, events) => { const record = new ShotRecord(); events.forEach((e) => record.observe(e)); w.getBall('3').pos.x = x; return summarise(record, w, w.balls, game).illegalKitchen; };
  const rail = (x) => ({ type: 'cushion', ballId: 'cue', cushionId: 'right', position: { x, z: 0 } });
  assert.equal(judgeAt(line - 0.1, [contact]), true);
  assert.equal(judgeAt(line - 0.1, [rail(line - 0.3), contact]), true, 'off a side rail that is itself behind the line');
  assert.equal(judgeAt(line - 0.1, [rail(1.2), contact]), false);
  assert.equal(judgeAt(line, [contact]), false); assert.equal(judgeAt(line + 0.1, [contact]), false);
  // A ball that only leans on a cushion has reached it all the same.
  const quiet = new ShotRecord();
  [contact, { type: 'railTouch', ballId: '3', cushionId: 'right', position: { x: 1, z: 0 } }].forEach((e) => quiet.observe(e));
  assert.deepEqual([quiet.railAfterContact, quiet.railBalls], [true, ['3']]);
  // The cue ball's own quiet touch has no angles to show and turns nothing back.
  quiet.observe({ type: 'railTouch', ballId: 'cue', cushionId: 'right', position: { x: 1.2, z: 0 } });
  assert.deepEqual([quiet.cueRail, quiet.cueReach], [null, -Infinity]);
  // Played from where it lies (WPA), a ball behind the line may be hit.
  game.mayStay = true; assert.equal(judgeAt(line - 0.1, [contact]), false); game.mayStay = false;
  // Contacts may be reported out of order: the first to begin counts.
  const record = new ShotRecord();
  record.observe({ ...contact, bId: '5', touchTime: 2 }); record.observe(contact);
  assert.equal(record.firstContact, '3');
}

console.log('CueLab rules passed (Chinese and WPA eight-ball, nine-ball with push out and three fouls, snooker with free ball and re-spotted black, spotting, ball in hand, snooker test).');
