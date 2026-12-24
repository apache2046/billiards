(function (global) {
  'use strict';

  const { Quat } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const { POOL_COLORS, SNOOKER_COLORS, snookerSpots } = Physics;

  function initialBallRotation(id) {
    const text = String(id);
    let seed = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      seed ^= text.charCodeAt(i);
      seed = Math.imul(seed, 16777619);
    }
    const unit = (shift) => (((seed >>> shift) ^ Math.imul(seed, 2654435761 + shift * 97)) >>> 0) / 4294967295;
    const ax = unit(1) * Math.PI * 2, ay = unit(7) * Math.PI * 2, az = unit(13) * Math.PI * 2;
    const sx = Math.sin(ax / 2), cx = Math.cos(ax / 2);
    const sy = Math.sin(ay / 2), cy = Math.cos(ay / 2);
    const sz = Math.sin(az / 2), cz = Math.cos(az / 2);
    return Quat.normalize([
      sx * cy * cz - cx * sy * sz,
      cx * sy * cz + sx * cy * sz,
      cx * cy * sz - sx * sy * cz,
      cx * cy * cz + sx * sy * sz,
    ]);
  }

  function makeBall(spec, params) {
    return {
      id: spec.id,
      number: spec.number ?? null,
      label: spec.label || String(spec.number ?? ''),
      kind: spec.kind || 'solid',
      color: spec.color || '#eeeeea',
      value: spec.value || 0,
      pos: { x: spec.x || 0, z: spec.z || 0 },
      vel: { x: 0, z: 0 },
      posY: 0,
      velY: 0,
      omega: { x: 0, y: 0, z: 0 },
      rotation: initialBallRotation(spec.id),
      radius: params.radius,
      mass: params.mass,
      inertia: (2 / 5) * params.mass * params.radius * params.radius,
      state: 'stationary',
      pocketed: false,
      pocketId: null,
      pottedAt: 0,
      sinkTime: 0,
      sinkDepth: 0,
      sinkTarget: null,
      pocketFall: null,
      railContact: null,
      railTravel: null,
      // Cushions the ball was frozen to when the stroke began, until it
      // leaves them (CBSA §13.2, WPA §2.7).
      frozenRails: null,
      leaning: null,
      lastSpeed: 0,
      offTable: false,
    };
  }

  // A real rack is frozen — CBSA §3 requires the balls to touch (彼此紧贴) —
  // but never a perfect lattice: diameters vary by ±0.05 mm and a racked set
  // settles a few hundredths of a millimetre out of true.  A mathematically
  // perfect lattice with equal gaps passes a head-on break straight through
  // to the two back corners like a Newton's cradle and leaves the rest of
  // the rack dead, so each rack gets a small seeded disorder, then is relaxed
  // until no pair overlaps.
  const RACK_GAP = 0.00002;
  const RACK_DISORDER = 0.00005;

  function rackRandom(seed) {
    let state = (seed >>> 0) || 1;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function disorderRack(balls, seed) {
    const random = rackRandom(seed);
    for (const ball of balls) {
      ball.pos.x += (random() - 0.5) * 2 * RACK_DISORDER;
      ball.pos.z += (random() - 0.5) * 2 * RACK_DISORDER;
    }
    for (let pass = 0; pass < 200; pass += 1) {
      let moved = false;
      for (let i = 0; i < balls.length; i += 1) {
        for (let j = i + 1; j < balls.length; j += 1) {
          const a = balls[i], b = balls[j];
          const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z;
          const distance = Math.hypot(dx, dz), touching = a.radius + b.radius + 1e-6;
          if (distance >= touching) continue;
          const push = (touching - distance) / 2 + 1e-9;
          a.pos.x -= dx / distance * push; a.pos.z -= dz / distance * push;
          b.pos.x += dx / distance * push; b.pos.z += dz / distance * push;
          moved = true;
        }
      }
      if (!moved) break;
    }
    return balls;
  }

  function rackPool(mode, params, table, seed = 1) {
    const balls = [makeBall({ id: 'cue', label: '母球', kind: 'cue', color: '#f0f3eb', x: table.cueStart, z: 0 }, params)];
    const R = params.radius;
    const spacing = 2 * R + RACK_GAP;
    if (mode === 'practice') {
      const setup = [
        [1, 0.10, 0.00], [2, 0.52, -0.27], [3, 0.61, 0.28],
        [8, 0.91, 0.02], [9, 0.25, 0.36], [11, 0.92, -0.36],
      ];
      setup.forEach(([number, x, z]) => balls.push(makeBall({
        id: String(number), number, kind: number > 8 ? 'stripe' : 'solid', color: POOL_COLORS[number], x, z,
      }, params)));
      return balls;
    }

    if (mode === 'nine') {
      // WPA (2025) §5.2: the 9 sits in the middle of the diamond ON the foot
      // spot, the 1 at the apex toward the head string, two rows ahead.
      const order = [1, 2, 3, 4, 9, 5, 6, 7, 8];
      const counts = [1, 2, 3, 2, 1];
      const apex = table.rackApex - Math.sqrt(3) * spacing;
      let index = 0;
      counts.forEach((count, row) => {
        const x = apex + row * Math.sqrt(3) * (spacing / 2);
        for (let j = 0; j < count; j += 1) {
          const number = order[index++];
          const z = (j - (count - 1) / 2) * spacing;
          balls.push(makeBall({ id: String(number), number, kind: number > 8 ? 'stripe' : 'solid', color: POOL_COLORS[number], x, z }, params));
        }
      });
      disorderRack(balls.slice(1), seed);
      return balls;
    }

    // 8 ball in the centre; the two rear corners are one solid and one stripe.
    const order = [1, 9, 2, 10, 8, 3, 11, 4, 12, 5, 13, 6, 14, 15, 7];
    const apex = table.rackApex;
    let index = 0;
    for (let row = 0; row < 5; row += 1) {
      const x = apex + row * Math.sqrt(3) * (spacing / 2);
      for (let j = 0; j <= row; j += 1) {
        const number = order[index++];
        const z = (j - row / 2) * spacing;
        balls.push(makeBall({ id: String(number), number, kind: number > 8 ? 'stripe' : 'solid', color: POOL_COLORS[number], x, z }, params));
      }
    }
    disorderRack(balls.slice(1), seed);
    return balls;
  }

  function rackSnooker(params, table, seed = 1) {
    const balls = [];
    const R = params.radius;
    const spacing = 2 * R + RACK_GAP;
    const spots = snookerSpots(table);
    balls.push(makeBall({ id: 'cue', label: '母球', kind: 'cue', color: SNOOKER_COLORS.cue, x: spots.cue.x, z: spots.cue.z }, params));
    const colors = [
      ['yellow', '黄球', 2], ['green', '绿球', 3], ['brown', '棕球', 4],
      ['blue', '蓝球', 5], ['pink', '粉球', 6], ['black', '黑球', 7],
    ];
    colors.forEach(([id, label, value]) => balls.push(makeBall({ id, label, value, kind: 'snooker', color: SNOOKER_COLORS[id], x: spots[id].x, z: spots[id].z }, params)));
    // The apex red as close behind the pink as possible without touching it.
    const apex = spots.pink.x + 2 * R + 0.002;
    let red = 1;
    for (let row = 0; row < 5; row += 1) {
      const x = apex + row * Math.sqrt(3) * (spacing / 2);
      for (let j = 0; j <= row; j += 1) {
        balls.push(makeBall({ id: `red${red}`, label: `红球 ${red}`, value: 1, kind: 'snooker', color: SNOOKER_COLORS.red, x, z: (j - row / 2) * spacing }, params));
        red += 1;
      }
    }
    disorderRack(balls.filter((ball) => ball.value === 1), seed);
    return balls;
  }

  function cloneBall(ball) {
    return {
      ...ball,
      pos: { ...ball.pos }, vel: { ...ball.vel }, omega: { ...ball.omega }, rotation: [...ball.rotation],
      sinkTarget: ball.sinkTarget ? { ...ball.sinkTarget } : null,
      railContact: ball.railContact ? {
        ...ball.railContact,
        grip: Object.fromEntries(Object.entries(ball.railContact.grip).map(([id, grip]) => [id, { ...grip }])),
      } : null,
      railTravel: ball.railTravel ? { ...ball.railTravel } : null,
      frozenRails: ball.frozenRails ? [...ball.frozenRails] : null,
    };
  }

  Object.assign(Physics, { makeBall, rackPool, rackSnooker, cloneBall });
})(window);
