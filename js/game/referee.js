(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const { snookerSpots } = global.BilliardsPhysics;

  // The referee's eyes and hands: watches one stroke, puts balls back on
  // their spots, judges whether a player is snookered and where a cue ball in
  // hand may go.  The laws themselves are in rules.js.

  class ShotRecord {
    constructor() {
      this.firstContact = null;
      this.firstTouch = null;
      this.potted = [];
      this.offTable = [];
      this.railAfterContact = false;
      this.railBalls = [];
      this.cueRail = null;
      this.returnedCueRail = null;
      // How far down the table the cue ball was seen before its first
      // contact; only cushions can turn it back towards the head string.
      this.cueReach = -Infinity;
    }

    observe(event) {
      if (event.type === 'ball-ball') {
        // Contacts are reported when they end; what counts is which began
        // first.
        if ((event.aId === 'cue' || event.bId === 'cue') && (this.firstTouch == null || event.touchTime < this.firstTouch)) {
          this.firstContact = event.aId === 'cue' ? event.bId : event.aId;
          this.firstTouch = event.touchTime;
        }
      } else if (event.type === 'cushion' || event.type === 'railTouch') {
        // CBSA §9.2 counts cushion contacts made after the cue ball has
        // touched an object ball; §5.1 counts object balls reaching a cushion.
        // A ball frozen to that cushion only counts once it has left it and
        // come back (CBSA §13.2, WPA §2.7).
        if (!event.frozen) {
          if (this.firstContact) this.railAfterContact = true;
          if (event.ballId !== 'cue' && !this.railBalls.includes(event.ballId)) this.railBalls.push(event.ballId);
        }
        if (event.ballId === 'cue' && event.type === 'cushion') {
          if (!this.firstContact) this.cueReach = Math.max(this.cueReach, event.position.x);
          // Keep the FIRST cue-ball rail: that is what the prediction's
          // “首库效应” reads and what the English drills compare.
          if (!this.cueRail) this.cueRail = event;
          if (event.returned) this.returnedCueRail = event;
        }
      } else if (event.type === 'pocket') this.potted.push(event.ballId);
      else if (event.type === 'offTable') {
        // A ball that leaves the table has necessarily crossed a cushion.
        this.offTable.push(event.ballId);
        if (this.firstContact) this.railAfterContact = true;
      }
    }
  }

  const describe = ({ id, number, kind, value }) => ({ id, number, kind, value });

  // Everything judge() needs to know about a finished stroke.  `before` is
  // the list of balls in the snapshot taken before it.
  function summarise(record, world, before, game) {
    const ball = (id) => world.getBall(id), objects = (ids) => ids.filter((id) => id !== 'cue').map(ball).filter(Boolean).map(describe);
    const first = record.firstContact ? ball(record.firstContact) : null;
    const line = world.table.cueStart;
    const firstBefore = first && before.find((b) => b.id === first.id);
    const cuePotted = record.potted.includes('cue'), cueOff = record.offTable.includes('cue');
    return {
      first: first && describe(first),
      potted: objects(record.potted), offTable: objects(record.offTable), cuePotted, cueOff,
      railAfterContact: record.railAfterContact, railBalls: record.railBalls,
      before: before.filter((b) => b.id !== 'cue' && !b.pocketed).map(describe),
      after: world.balls.filter((b) => b.id !== 'cue' && !b.pocketed).map(describe),
      // A ball exactly on the head string may be played.
      illegalKitchen: game.ballInHand === 'kitchen' && !game.mayStay && Boolean(firstBefore) && firstBefore.pos.x < line - 1e-6 && record.cueReach <= line,
      snookered: false, lot: Math.random() < 0.5 ? 0 : 1,
    };
  }

  const TOUCH = 5e-5;
  const free = (world, ball, position) => world.balls.every((other) => other === ball || other.pocketed
    || V2.distance(position, other.pos) >= ball.radius + other.radius + TOUCH);

  function put(world, ball, position) {
    Object.assign(ball, {
      pos: { ...position }, vel: { x: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 }, posY: 0, velY: 0,
      railContact: null, railTravel: null, frozenRails: null, pocketFall: null, pocketed: false, offTable: false, pocketId: null,
      sinkTime: 0, sinkDepth: 0, sinkTarget: null, lastSpeed: 0, state: 'stationary',
    });
    return true;
  }

  // The free position nearest to `spot` along the table, in the direction
  // `sign` (+1 towards the foot or top cushion).
  function alongLine(world, ball, spot, sign) {
    const limit = world.table.width / 2 - ball.radius - TOUCH;
    let x = spot.x;
    for (let guard = 0; guard <= world.balls.length; guard += 1) {
      if (Math.abs(x) > limit) return null;
      const blocker = world.balls.find((other) => other !== ball && !other.pocketed && Math.hypot(other.pos.x - x, other.pos.z - spot.z) < ball.radius + other.radius + TOUCH);
      if (!blocker) return { x, z: spot.z };
      // Step to where the two balls would just clear each other.
      const reach = ball.radius + blocker.radius + 1.01 * TOUCH;
      x = blocker.pos.x + sign * Math.sqrt(Math.max(0, reach * reach - (blocker.pos.z - spot.z) ** 2));
    }
    return null;
  }

  // Put a ball back into play.  'foot': on the foot spot, else on the long
  // string as close behind it as possible (WPA 1.4).  'own': a snooker colour
  // on its own spot, else on the highest free one, else as near as possible
  // to its own towards the top cushion (WPBSA 3.7).
  function spotBall(world, id, spot) {
    const ball = world.getBall(id);
    if (!ball) return false;
    let place = null;
    if (spot === 'own') {
      const spots = snookerSpots(world.table), order = [id, 'black', 'pink', 'blue', 'brown', 'green', 'yellow'];
      const open = order.find((name) => free(world, ball, spots[name]));
      place = open ? spots[open] : alongLine(world, ball, spots[id], 1) || alongLine(world, ball, spots[id], -1);
    } else {
      const foot = { x: world.table.rackApex, z: 0 };
      place = alongLine(world, ball, foot, 1) || alongLine(world, ball, foot, -1);
    }
    return Boolean(place) && put(world, ball, { x: place.x, z: place.z });
  }

  // Put several balls back.  Colours whose own spots are free go there first;
  // then the rest, the dearest first (WPBSA 3.7).
  function spotBalls(world, spots) {
    const home = ({ id, spot }) => spot === 'own' && free(world, world.getBall(id), snookerSpots(world.table)[id]);
    const first = spots.filter(home);
    [...first, ...spots.filter((item) => !first.includes(item))].forEach(({ id, spot }) => spotBall(world, id, spot));
  }

  // Where a cue ball in hand ends up when it is asked to go to `point`:
  // inside the zone the laws allow, never touching another ball.
  function clampInHand(world, zone, point) {
    const t = world.table, R = world.params.radius;
    let x = clamp(point.x, -t.width / 2 + R, t.width / 2 - R), z = clamp(point.z, -t.height / 2 + R, t.height / 2 - R);
    if (zone === 'kitchen') x = Math.min(x, t.cueStart);
    if (zone === 'd') {
      const { baulk, dRadius } = snookerSpots(t);
      x = Math.min(x, baulk);
      const reach = Math.hypot(x - baulk, z);
      if (reach > dRadius) { x = baulk + (x - baulk) * dRadius / reach; z *= dRadius / reach; }
    }
    return { x, z };
  }

  // The usual place for the zone, or the nearest free one to it.
  function placeCueInHand(world, zone) {
    const cue = world.getCueBall(), home = zone === 'd' ? snookerSpots(world.table).cue : { x: world.table.cueStart, z: 0 };
    for (let ring = 0; ring < 40; ring += 1) {
      for (let i = 0; i < Math.max(1, ring * 6); i += 1) {
        const angle = i / Math.max(1, ring * 6) * Math.PI * 2, reach = ring * cue.radius * 0.5;
        const spot = clampInHand(world, zone, { x: home.x + Math.cos(angle) * reach, z: home.z + Math.sin(angle) * reach });
        if (free(world, cue, spot)) return put(world, cue, spot);
      }
    }
    return false;
  }

  // Can a straight stroke from `from` reach both edges of `target`?
  function seesWhole(world, from, target, ignore) {
    const R = world.params.radius, dx = target.pos.x - from.x, dz = target.pos.z - from.z, distance = Math.hypot(dx, dz);
    if (distance <= 2 * R) return true;
    const spread = Math.asin(Math.min(1, 2 * R / distance)) * 0.9995, heading = Math.atan2(dz, dx), travel = Math.sqrt(Math.max(0, distance * distance - 4 * R * R));
    return [-1, 1].every((side) => {
      const d = { x: Math.cos(heading + side * spread), z: Math.sin(heading + side * spread) };
      return world.balls.every((other) => {
        if (other.pocketed || other.id === 'cue' || other === target || ignore(other)) return true;
        const ox = other.pos.x - from.x, oz = other.pos.z - from.z, along = clamp(ox * d.x + oz * d.z, 0, travel);
        return Math.hypot(ox - d.x * along, oz - d.z * along) >= 2 * R - 1e-6;
      });
    });
  }

  // WPBSA 2.17: snookered when a straight stroke to every ball on is wholly
  // or partly blocked by balls not on.  A cue ball in hand is snookered only
  // if that holds from everywhere in the D.
  function isSnookered(world, ballOn, inHand) {
    const isOn = (ball) => (ballOn === 'red' ? ball.value === 1 : ball.id === ballOn);
    const targets = world.balls.filter((ball) => !ball.pocketed && ball.id !== 'cue' && isOn(ball));
    if (!targets.length) return false;
    const { baulk, dRadius } = snookerSpots(world.table), from = [];
    if (!inHand) from.push(world.getCueBall().pos);
    else for (let ring = 0; ring <= 4; ring += 1) for (let i = 0; i <= 12; i += 1) {
      const angle = Math.PI / 2 + i / 12 * Math.PI, reach = dRadius * ring / 4;
      from.push({ x: baulk + Math.cos(angle) * reach, z: Math.sin(angle) * reach });
    }
    return !from.some((point) => targets.some((target) => seesWhole(world, point, target, isOn)));
  }

  global.BilliardsReferee = { ShotRecord, summarise, spotBall, spotBalls, clampInHand, placeCueInHand, isSnookered };
})(window);
