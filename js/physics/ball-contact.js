(function (global) {
  'use strict';

  const Physics = global.BilliardsPhysics;
  const { G, ballBallFriction, spatialBall, slateRebound } = Physics;

  // A collision counts as one from this closing speed up; anything slower is
  // a resting contact and only its overlap is relaxed.
  const CLOSING_THRESHOLD = 1e-5;
  // The same two balls touching again within this time make one event: it is
  // one click to the ear and one contact to the referee.
  const EVENT_COOLDOWN = 0.028;

  const pairKey = (a, b) => (a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`);

  // Ball against ball.  An isolated collision has a closed-form answer, taken
  // at the exact moment of touch.  A ball that is struck while it touches (or
  // nearly touches) others does not: that is one shared compression, handled
  // by ball-cluster.js.
  class BallContact {
    // Did a and b touch during the step that has just been taken?  Returns
    // null (always for balls a cluster has moved this step: their contacts
    // are its business until the next one), or the contact with `toi`, the time since first touch, and
    // `closing`, relative velocity times separation at that touch (negative
    // while approaching).  The relative path is traced back only as far as
    // both velocities have been valid, and a pair that brushed past each
    // other between two steps is found as surely as one caught overlapping.
    pairContact(a, b, dt) {
      if (a.clusterStamp === this.time || b.clusterStamp === this.time) return null;
      const dx = b.pos.x - a.pos.x;
      // posY is the underside height, not the centre height. Use the full
      // sphere distance (including unequal radii) in geometry AND in TOI.
      const dy = b.posY + b.radius - a.posY - a.radius;
      const dz = b.pos.z - a.pos.z;
      const reach = a.radius + b.radius;
      const distanceSq = dx * dx + dy * dy + dz * dz;
      const rvx = b.vel.x - a.vel.x, rvy = b.velY - a.velY, rvz = b.vel.z - a.vel.z;
      const relSpeedSq = rvx * rvx + rvy * rvy + rvz * rvz;
      const overlapping = distanceSq < reach * reach;
      if (!overlapping) {
        const swept = reach + Math.sqrt(relSpeedSq) * dt;
        if (distanceSq >= swept * swept) return null;
      }
      const closing = dx * rvx + dy * rvy + dz * rvz;
      // A ball owned by a cushion episode is never moved by this solver: its
      // overlap with the rubber is stored energy.
      const path = a.railContact || b.railContact ? 0 : Math.min(dt, a.free ?? dt, b.free ?? dt);
      if (path > 0 && relSpeedSq > 1e-12) {
        const discriminant = closing * closing - relSpeedSq * (distanceSq - reach * reach);
        if (discriminant > 0) {
          const root = Math.sqrt(discriminant), entry = (closing + root) / relSpeedSq;
          if (entry >= 0 && entry <= path) return { a, b, reach, closing: -root, toi: entry };
          // Already overlapping when these velocities began: resolve at the
          // start of the free path, the best estimate there is.
          if (overlapping && closing < -CLOSING_THRESHOLD * reach) return { a, b, reach, closing, toi: path };
        }
      }
      return overlapping ? { a, b, reach, closing, toi: 0 } : null;
    }

    // Pairs that could possibly meet during this step, as a flat list
    // [a, b, a, b, ...].  Built afresh every step, so nothing goes stale when
    // a ball is picked up and placed somewhere else.
    nearPairs(dt) {
      const near = [], balls = this.balls;
      let fastestSq = 0;
      for (const { pocketed, vel, velY } of balls) {
        if (!pocketed) fastestSq = Math.max(fastestSq, vel.x * vel.x + velY * velY + vel.z * vel.z);
      }
      const margin = 3 * Math.sqrt(fastestSq) * dt + 1e-3;
      for (let i = 0; i < balls.length; i += 1) {
        const a = balls[i];
        if (a.pocketed) continue;
        for (let j = i + 1; j < balls.length; j += 1) {
          const b = balls[j];
          if (b.pocketed) continue;
          const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z, reach = a.radius + b.radius + margin;
          if (dx * dx + dz * dz < reach * reach) near.push(a, b);
        }
      }
      return near;
    }

    // Positional relaxation for overlaps that no rewind will separate (slow
    // squeezes, a layout placed too tight).  It runs as its own sweep so the
    // impulse stage below cannot inherit an order dependence from it.
    relaxBallOverlaps(dt, near) {
      for (let i = 0; i < near.length; i += 2) {
        const a = near[i], b = near[i + 1];
        const contact = this.pairContact(a, b, dt);
        if (!contact || contact.toi > 0) continue;
        const dx = b.pos.x - a.pos.x, dy = b.posY + b.radius - a.posY - a.radius, dz = b.pos.z - a.pos.z;
        const distance = Math.hypot(dx, dy, dz);
        const nx = distance > 1e-8 ? dx / distance : 1;
        const ny = distance > 1e-8 ? dy / distance : 0;
        const nz = distance > 1e-8 ? dz / distance : 0;
        // A ball owned by a cushion episode must not be teleported into the
        // rubber: free compression would become free spring energy.  The
        // slate only prevents downward correction; it cannot pin an
        // airborne ball to a two-dimensional circle or pull a ball down.
        const invA = a.railContact ? 0 : 1 / a.mass, invB = b.railContact ? 0 : 1 / b.mass;
        const yA = !a.pocketFall && a.posY <= 1e-8 && ny > 0 ? 0 : invA;
        const yB = !b.pocketFall && b.posY <= 1e-8 && ny < 0 ? 0 : invB;
        const mobility = (nx * nx + nz * nz) * (invA + invB) + ny * ny * (yA + yB);
        if (mobility < 1e-12) continue;
        const correction = Math.max(0, contact.reach - distance + 1e-5) * 0.76 / mobility;
        a.pos.x -= nx * correction * invA; a.pos.z -= nz * correction * invA;
        b.pos.x += nx * correction * invB; b.pos.z += nz * correction * invB;
        if (Math.abs(ny) > 1e-8) { a.posY -= ny * correction * yA; b.posY += ny * correction * yB; }
      }
    }

    // Collisions run strictly in time order, one at a time, rescanning in
    // between because an impulse re-orders, retires or creates the remaining
    // contacts.
    resolveBallPairs(dt = 1 / 1000, near = this.nearPairs(dt)) {
      if (!near.length) return;
      this.relaxBallOverlaps(dt, near);
      const done = new Set();
      while (done.size < near.length / 2) {
        let first = null, index = 0;
        for (let i = 0; i < near.length; i += 2) {
          if (near[i].pocketed || near[i + 1].pocketed || done.has(i)) continue;
          const contact = this.pairContact(near[i], near[i + 1], dt);
          // Earliest first touch = largest rewind.
          if (contact && contact.closing < 0 && (!first || contact.toi > first.toi)) { first = contact; index = i; }
        }
        if (!first) return;
        if (this.reachesNeighbour(first)) this.strikeCluster(first);
        else this.resolvePair(first.a, first.b, first.toi);
        done.add(index);
      }
    }

    // One isolated collision, solved at the true moment of touch: a fast pair
    // closes millimetres past tangency within one step, and the centre line —
    // which IS the impact normal — turns while they interpenetrate.  Taking
    // the normal at first touch keeps thin-cut angles, and with them throw
    // and potting lines, honest at speed.
    resolvePair(a, b, toi = 0) {
      this.rewindBall(a, toi); this.rewindBall(b, toi);
      const dx = b.pos.x - a.pos.x, dy = b.posY + b.radius - a.posY - a.radius, dz = b.pos.z - a.pos.z;
      const distance = Math.hypot(dx, dy, dz);
      const c = {
        a, b,
        nx: distance > 1e-10 ? dx / distance : 1, ny: distance > 1e-10 ? dy / distance : 0, nz: distance > 1e-10 ? dz / distance : 0,
        incomingA: { ...a.vel, y: a.velY }, incomingB: { ...b.vel, y: b.velY }, impulse: 0,
      };
      c.closing = (b.vel.x - a.vel.x) * c.nx + (b.velY - a.velY) * c.ny + (b.vel.z - a.vel.z) * c.nz;
      if (c.closing < -CLOSING_THRESHOLD) {
        const spatial = spatialBall(a) || spatialBall(b) || Math.abs(a.radius - b.radius) > 1e-8;
        if (spatial) this.applySpatialImpulse(c); else this.applyPlanarImpulse(c);
        a.railTravel = b.railTravel = null;
        this.reportCollision(c, this.time - toi);
      }
      for (const ball of [a, b]) {
        this.replayBall(ball, toi);
        ball.state = spatialBall(ball) ? 'airborne' : 'sliding';
        ball.free = toi;
      }
    }

    rewindBall(ball, time) {
      if (!(time > 0) || ball.railContact) return;
      ball.pos.x -= ball.vel.x * time; ball.pos.z -= ball.vel.z * time;
      if (!spatialBall(ball)) return;
      ball.velY += G * time;
      ball.posY -= ball.velY * time - 0.5 * G * time * time;
      if (!ball.pocketFall) ball.posY = Math.max(0, ball.posY);
    }

    replayBall(ball, time) {
      if (time > 0 && !ball.railContact) {
        ball.pos.x += ball.vel.x * time; ball.pos.z += ball.vel.z * time;
        if (spatialBall(ball)) {
          ball.posY += ball.velY * time - 0.5 * G * time * time;
          ball.velY -= G * time;
        }
      }
      if (!ball.pocketFall && ball.posY < 0) this.touchDown(ball);
    }

    // Two balls on the slate.  The contact normal is horizontal, the slate
    // carries every vertical reaction and vertical rubbing only trades spin.
    applyPlanarImpulse(c) {
      const { a, b, nx, nz } = c, tx = -nz, tz = nx, R = a.radius;
      const invA = 1 / a.mass, invB = 1 / b.mass;
      const j = c.impulse = -(1 + this.params.restitutionBall) * c.closing / (invA + invB);
      a.vel.x -= nx * j * invA; a.vel.z -= nz * j * invA;
      b.vel.x += nx * j * invB; b.vel.z += nz * j * invB;
      // Contact-point slip: an in-plane part (side spin + cut) and a vertical
      // part (follow/draw rubbing).  Solving both in one friction cone is
      // what makes a rolling cue ball throw less than a stun shot and lets
      // follow and draw pass between balls.
      const slipT = (b.vel.x - a.vel.x) * tx + (b.vel.z - a.vel.z) * tz + (a.omega.y + b.omega.y) * R;
      const slipY = -((a.omega.z + b.omega.z) * nx - (a.omega.x + b.omega.x) * nz) * R;
      const spinMobility = R * R / a.inertia + R * R / b.inertia;
      let jt = -slipT / (invA + invB + spinMobility), jy = -slipY / spinMobility;
      const wanted = Math.hypot(jt, jy), limit = ballBallFriction(Math.hypot(slipT, slipY)) * j;
      if (wanted > limit && wanted > 1e-12) { jt *= limit / wanted; jy *= limit / wanted; }
      a.vel.x -= jt * tx * invA; a.vel.z -= jt * tz * invA;
      b.vel.x += jt * tx * invB; b.vel.z += jt * tz * invB;
      // τ = (±R n̂) × f for both balls; the normal impulse adds no torque.
      const crossX = -nz * jy, crossY = nz * jt * tx - nx * jt * tz, crossZ = nx * jy;
      for (const ball of [a, b]) {
        ball.omega.x -= crossX * R / ball.inertia;
        ball.omega.y -= crossY * R / ball.inertia;
        ball.omega.z -= crossZ * R / ball.inertia;
      }
    }

    // A ball in the air (or below the slate lip) meets another: the normal is
    // spatial, and the slate under a supported ball may push but never pull.
    // Contact, friction and slate reactions are iterated to their joint
    // solution.
    applySpatialImpulse(c) {
      const { a, b, nx, ny, nz } = c, e = this.params.restitutionBall;
      const invA = 1 / a.mass, invB = 1 / b.mass;
      const flat = Math.hypot(nx, nz);
      const tx = flat > 1e-8 ? -nz / flat : 1, tz = flat > 1e-8 ? nx / flat : 0;
      const ux = -tz * ny, uy = tz * nx - tx * nz, uz = tx * ny;
      let jt = 0, ju = 0, mu = 0;
      const floors = [a, b].filter((ball) => !ball.pocketFall && ball.posY <= 1e-8).map((ball) => ({ ball, load: 0, jx: 0, jz: 0 }));
      const normal = () => {
        const rel = (b.vel.x - a.vel.x) * nx + (b.velY - a.velY) * ny + (b.vel.z - a.vel.z) * nz;
        const next = Math.max(0, c.impulse - (rel + e * c.closing) / (invA + invB));
        const change = next - c.impulse; c.impulse = next;
        a.vel.x -= nx * change * invA; a.velY -= ny * change * invA; a.vel.z -= nz * change * invA;
        b.vel.x += nx * change * invB; b.velY += ny * change * invB; b.vel.z += nz * change * invB;
        return Math.abs(change);
      };
      const floorNormal = (f) => {
        const next = Math.max(0, f.load - f.ball.mass * f.ball.velY), change = next - f.load;
        f.load = next; f.ball.velY += change / f.ball.mass;
        return Math.abs(change);
      };
      const slip = () => {
        const wx = a.radius * a.omega.x + b.radius * b.omega.x;
        const wy = a.radius * a.omega.y + b.radius * b.omega.y;
        const wz = a.radius * a.omega.z + b.radius * b.omega.z;
        const x = b.vel.x - a.vel.x - (wy * nz - wz * ny);
        const y = b.velY - a.velY - (wz * nx - wx * nz);
        const z = b.vel.z - a.vel.z - (wx * ny - wy * nx);
        return { t: x * tx + z * tz, u: x * ux + y * uy + z * uz };
      };
      const friction = () => {
        const v = slip(), mobility = invA + invB + a.radius ** 2 / a.inertia + b.radius ** 2 / b.inertia;
        let nextT = jt - v.t / mobility, nextU = ju - v.u / mobility;
        const wanted = Math.hypot(nextT, nextU), limit = mu * c.impulse;
        if (wanted > limit && wanted > 0) { nextT *= limit / wanted; nextU *= limit / wanted; }
        const dt = nextT - jt, du = nextU - ju; jt = nextT; ju = nextU;
        const x = dt * tx + du * ux, y = du * uy, z = dt * tz + du * uz;
        a.vel.x -= x * invA; a.velY -= y * invA; a.vel.z -= z * invA;
        b.vel.x += x * invB; b.velY += y * invB; b.vel.z += z * invB;
        const crossX = ny * z - nz * y, crossY = nz * x - nx * z, crossZ = nx * y - ny * x;
        for (const ball of [a, b]) {
          ball.omega.x -= crossX * ball.radius / ball.inertia;
          ball.omega.y -= crossY * ball.radius / ball.inertia;
          ball.omega.z -= crossZ * ball.radius / ball.inertia;
        }
        return Math.hypot(dt, du);
      };
      const floorFriction = (f) => {
        const ball = f.ball, R = ball.radius, mobility = 1 / ball.mass + R * R / ball.inertia;
        let jx = f.jx - (ball.vel.x + ball.omega.z * R) / mobility;
        let jz = f.jz - (ball.vel.z - ball.omega.x * R) / mobility;
        const wanted = Math.hypot(jx, jz), limit = this.params.muSlide * f.load;
        if (wanted > limit && wanted > 0) { jx *= limit / wanted; jz *= limit / wanted; }
        const dx = jx - f.jx, dz = jz - f.jz; f.jx = jx; f.jz = jz;
        ball.vel.x += dx / ball.mass; ball.vel.z += dz / ball.mass;
        ball.omega.x -= R * dz / ball.inertia; ball.omega.z += R * dx / ball.inertia;
        return Math.hypot(dx, dz);
      };
      // Settle the normal state before sampling μ(slip), then couple
      // everything.
      for (let i = 0; i < 60; i += 1) {
        const change = Math.max(normal(), ...floors.map(floorNormal));
        if (change < 1e-12) break;
      }
      const v = slip(); mu = ballBallFriction(Math.hypot(v.t, v.u));
      for (let i = 0; i < 80; i += 1) {
        const change = Math.max(normal(), friction(), ...floors.map((f) => Math.max(floorNormal(f), floorFriction(f))));
        if (change < 1e-11) break;
      }
    }

    // `touchTime` orders contacts that end in a different order than they
    // began, as happens inside a cluster.
    reportCollision(c, touchTime) {
      const key = pairKey(c.a, c.b), previous = this.collisionCooldown.get(key) ?? -1;
      if (this.time - previous <= EVENT_COOLDOWN) return;
      this.collisionCooldown.set(key, this.time);
      this.emit({
        type: 'ball-ball', aId: c.a.id, bId: c.b.id, impulse: c.impulse, speed: Math.abs(c.closing), touchTime,
        position: c.position || { x: c.a.pos.x + c.nx * c.a.radius, y: c.a.posY + c.a.radius + c.ny * c.a.radius, z: c.a.pos.z + c.nz * c.a.radius },
        normal: { x: c.nx, y: c.ny, z: c.nz },
        incomingA: c.incomingA, incomingB: c.incomingB,
      });
    }
  }

  Physics.pairKey = pairKey;
  Physics.CLOSING_THRESHOLD = CLOSING_THRESHOLD;
  Physics.worldParts.push(BallContact);
})(window);
