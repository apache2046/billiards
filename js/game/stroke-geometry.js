(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;

  // The stick is a solid tapered rod: it has to pass over the cushion, the
  // rail cap and any ball lying behind the cue ball.  Find the lowest
  // elevation (at least the player's own, and at most 45° — a raised bridge
  // on the rail) at which the whole stick clears.  A ball frozen to or tucked
  // under the cushion cannot be struck low at all, because the tip would have
  // to pass through the rubber; the contact is then lifted to the lowest point
  // the stick can actually reach.  Drawing, preview and strike all use this
  // answer, so the stick never dives through the rail and the picture matches
  // the physics.
  //   wanted: { direction, elevation, tipX, tipY }
  function solveStroke(world, wanted) {
    const base = { elevation: clamp(wanted.elevation, 0, 60), tipX: wanted.tipX, tipY: wanted.tipY, raised: false, liftedTip: false, blocked: false };
    const cue = world.getCueBall();
    if (!cue || cue.pocketed) return base;
    const clears = (elevation, tipY) => stickClears(world, cue, wanted.direction, elevation, base.tipX, tipY);
    const ceiling = Math.max(45, base.elevation);
    const lowestClear = (tipY) => {
      if (clears(base.elevation, tipY)) return base.elevation;
      let clearAt = null;
      for (let e = Math.floor(base.elevation * 2 + 1) / 2; e <= ceiling + 1e-9; e += 0.5) {
        if (clears(e, tipY)) { clearAt = e; break; }
      }
      if (clearAt == null) return null;
      let low = Math.max(base.elevation, clearAt - 0.5), high = clearAt;
      for (let i = 0; i < 6; i += 1) {
        const mid = (low + high) / 2;
        if (clears(mid, tipY)) high = mid; else low = mid;
      }
      return high;
    };
    const elevation = lowestClear(base.tipY);
    if (elevation != null) return { ...base, elevation, raised: elevation > base.elevation + 1e-6 };
    for (let tipY = base.tipY + 0.02; tipY <= 0.9 + 1e-9; tipY += 0.02) {
      const lifted = lowestClear(tipY);
      if (lifted != null) return { ...base, tipY, elevation: lifted, raised: lifted > base.elevation + 1e-6, liftedTip: true };
    }
    return { ...base, elevation: ceiling, raised: ceiling > base.elevation, blocked: true };
  }

  // Whether the stick, exactly as the renderer draws it, stays clear of the
  // cushion and rail profile and of every other ball.
  function stickClears(world, cue, d, elevationDegrees, tipX, tipY) {
    const t = world.table, R = cue.radius;
    const tipR = world.getCueSpec().tipDiameter / 2;
    const el = elevationDegrees * Math.PI / 180, c = Math.cos(el), s = Math.sin(el);
    const reach = 0.82 * R, offset = Math.hypot(tipX, tipY) * 0.82;
    const depth = R * Math.sqrt(Math.max(0.2, 1 - offset * offset));
    const px = cue.pos.x - d.z * tipX * reach + d.x * s * tipY * reach - d.x * c * depth;
    const pz = cue.pos.z + d.x * tipX * reach + d.z * s * tipY * reach - d.z * c * depth;
    const py = R + c * tipY * reach + s * depth;
    // Stick radius from the tip back: tip, ferrule, tapered shaft, butt.
    const radius = (u) => (u < 0.0125 ? tipR : u < 0.0325 ? tipR * 1.02
      : u < 0.7325 ? tipR * (1.05 + (u - 0.0325) / 0.7 * 0.9975)
        : tipR * (2.0475 + Math.min(1, (u - 0.7435) / 0.6) * 0.86));
    const margin = 0.0005, length = 1.35;
    const nose = t.cushionContactHeight || 0.037, top = t.cushionTopHeight || 0.042, railTop = top + 0.017;
    const chinese = t.style === 'chinese';
    const ramp = chinese ? 0.0035 : 0.006;
    const obstacle = (beyond) => {
      if (beyond < 0) return 0;
      if (beyond < ramp) return nose + (top - nose) * beyond / ramp;
      if (beyond < 0.056) return chinese ? top + 0.014 * (beyond - 0.0035) / (0.058 - 0.0035) : top;
      return railTop;
    };
    for (let u = 0.005; u <= length; u += 0.003) {
      const x = px - d.x * c * u, z = pz - d.z * c * u, y = py + s * u;
      const beyond = Math.max(Math.abs(x) - t.width / 2, Math.abs(z) - t.height / 2);
      if (beyond > t.railWidth) break;
      if (y - radius(u) / c < obstacle(beyond) + margin) return false;
    }
    // Other balls: shortest distance from each centre to the stick's axis.
    const ax = -d.x * c, ay = s, az = -d.z * c;
    for (const ball of world.balls) {
      if (ball === cue || ball.pocketed) continue;
      const bx = ball.pos.x - px, by = ball.radius + (ball.posY || 0) - py, bz = ball.pos.z - pz;
      const u = clamp(bx * ax + by * ay + bz * az, 0.005, length);
      const gap = Math.hypot(bx - ax * u, by - ay * u, bz - az * u);
      if (gap < ball.radius + radius(u) + margin) return false;
    }
    return true;
  }

  global.BilliardsStroke = { solveStroke };
})(window);
