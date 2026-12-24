(function (global) {
  'use strict';

  const { Quat } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const { G, CLUSTER_STEP, CLOSING_THRESHOLD, ballBallFriction, hertzContact, pairKey, slateRebound, slateFrictionKick, spatialBall } = Physics;

  // Balls that touch while one of them is struck: racks, frozen combinations,
  // split shots.  A collision between resin balls lasts about 0.3 ms, and
  // whatever each ball touches during that time shares the compression.  No
  // rule about impulses gets that right: billiard-ball restitution pair by
  // pair makes a cue ball follow on into two frozen balls, where a real one
  // bounces back, and it drains a break inside the rack.  So the contacts are
  // integrated as what they are, Hertz springs with friction, in steps of
  // CLUSTER_STEP.
  //
  // A contact in progress is kept in world.softContacts under its pair key
  // and continues from step to step, so slow motion shows the same
  // collision, only in finer slices.
  class BallCluster {
    // Would the collision described by `contact` still be under way when one
    // of its balls meets a neighbour?  Neighbours are judged at the moment of
    // touch, by how fast each ball moves toward them before or after it.
    reachesNeighbour(contact) {
      const { a, b, toi } = contact;
      const at = (ball) => {
        const back = Math.min(toi, ball.free ?? toi);
        return { x: ball.pos.x - ball.vel.x * back, y: ball.posY + ball.radius - ball.velY * back, z: ball.pos.z - ball.vel.z * back };
      };
      const pa = at(a), pb = at(b);
      const length = Math.hypot(pb.x - pa.x, pb.y - pa.y, pb.z - pa.z) || 1;
      const n = { x: (pb.x - pa.x) / length, y: (pb.y - pa.y) / length, z: (pb.z - pa.z) / length };
      const speed = Math.max(0, -((b.vel.x - a.vel.x) * n.x + (b.velY - a.velY) * n.y + (b.vel.z - a.vel.z) * n.z));
      if (speed < CLOSING_THRESHOLD) return false;
      const law = hertzContact(a, b, this.params.restitutionBall), duration = law.duration(speed);
      const impulse = (1 + this.params.restitutionBall) * law.reducedMass * speed;
      const furthest = (Math.hypot(a.vel.x, a.velY, a.vel.z) + Math.hypot(b.vel.x, b.velY, b.vel.z)) * duration;
      for (const other of this.balls) {
        if (other === a || other === b || other.pocketed) continue;
        const po = at(other), otherSpeed = Math.hypot(other.vel.x, other.velY, other.vel.z);
        for (const [ball, from, push] of [[a, pa, -impulse / a.mass], [b, pb, impulse / b.mass]]) {
          const dx = po.x - from.x, dy = po.y - from.y, dz = po.z - from.z, distance = Math.hypot(dx, dy, dz);
          const gap = Math.max(1e-7, distance - ball.radius - other.radius);
          if (gap > furthest + otherSpeed * duration) continue;
          const before = ((ball.vel.x - other.vel.x) * dx + (ball.velY - other.velY) * dy + (ball.vel.z - other.vel.z) * dz) / distance;
          const after = before + push * (n.x * dx + n.y * dy + n.z * dz) / distance;
          if (Math.max(before, after) * duration > gap) return true;
        }
      }
      return false;
    }

    // A new collision joins or creates a cluster: put its balls back to the
    // moment of touch and integrate the rest of the step from there.
    strikeCluster(contact) {
      const left = contact.toi, bodies = this.clusterBodies([contact.a, contact.b], left);
      for (const ball of bodies) this.rewindBall(ball, Math.min(left, ball.free ?? left));
      this.integrateCluster(bodies, left);
    }

    // Contacts still compressed at the end of the last step own their balls
    // for this one.  Cloth friction acts first, on velocities only.
    continueClusters(dt) {
      if (!this.softContacts.size) return;
      const held = new Set();
      for (const [key, { aId, bId }] of this.softContacts) {
        // A ball that dropped or left the table takes its contacts with it.
        if (this.getBall(aId).pocketed || this.getBall(bId).pocketed) this.softContacts.delete(key);
        else { held.add(aId); held.add(bId); }
      }
      if (!held.size) return;
      const bodies = this.clusterBodies(this.balls.filter((ball) => held.has(ball.id)), dt);
      for (const ball of bodies) {
        if (!spatialBall(ball) && !ball.pocketFall && !ball.railContact) this.evolveBall(ball, dt, false);
      }
      this.integrateCluster(bodies, dt);
      for (const ball of bodies) Quat.integrate(ball.rotation, ball.omega, dt);
    }

    // Everything that could be drawn in within `time`: a flood fill over
    // gaps no larger than the fastest ball can cross.
    clusterBodies(seeds, time) {
      let fastest = 0;
      for (const ball of this.balls) if (!ball.pocketed) fastest = Math.max(fastest, Math.hypot(ball.vel.x, ball.velY, ball.vel.z));
      const reach = 2 * fastest * time + 2e-4;
      const bodies = [...seeds], rest = this.balls.filter((ball) => !ball.pocketed && !seeds.includes(ball));
      for (let i = 0; i < bodies.length; i += 1) {
        for (let j = rest.length - 1; j >= 0; j -= 1) {
          const a = bodies[i], b = rest[j], gap = a.radius + b.radius + reach;
          const dx = b.pos.x - a.pos.x, dy = b.posY + b.radius - a.posY - a.radius, dz = b.pos.z - a.pos.z;
          if (dx * dx + dy * dy + dz * dz < gap * gap) bodies.push(...rest.splice(j, 1));
        }
      }
      // World order, so a cluster never depends on where the fill started.
      return this.balls.filter((ball) => bodies.includes(ball));
    }

    integrateCluster(bodies, duration) {
      const n = bodies.length, e = this.params.restitutionBall, muSlide = this.params.muSlide;
      const reach = duration > 0 ? 2 * Math.max(...bodies.map((ball) => Math.hypot(ball.vel.x, ball.velY, ball.vel.z))) * duration + 2e-4 : 0;
      const pairs = [];
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          const a = bodies[i], b = bodies[j], touch = a.radius + b.radius;
          const distance = Math.hypot(b.pos.x - a.pos.x, b.posY + b.radius - a.posY - a.radius, b.pos.z - a.pos.z);
          if (distance > touch + reach) continue;
          const key = pairKey(a, b), law = hertzContact(a, b, e);
          pairs.push({
            i, j, a, b, key, touch, stiffness: law.stiffness, damping: law.damping,
            mobility: 1 / a.mass + 1 / b.mass + a.radius ** 2 / a.inertia + b.radius ** 2 / b.inertia,
            soft: this.softContacts.get(key) || null,
          });
        }
      }

      // State in flat arrays: centre (x, y, z), velocity, spin, and the
      // forces and torques of the current sub-step.
      const p = new Float64Array(3 * n), v = new Float64Array(3 * n), w = new Float64Array(3 * n);
      const f = new Float64Array(3 * n), q = new Float64Array(3 * n);
      const load = (i) => {
        const ball = bodies[i], k = 3 * i;
        p[k] = ball.pos.x; p[k + 1] = ball.posY; p[k + 2] = ball.pos.z;
        v[k] = ball.vel.x; v[k + 1] = ball.velY; v[k + 2] = ball.vel.z;
        w[k] = ball.omega.x; w[k + 1] = ball.omega.y; w[k + 2] = ball.omega.z;
      };
      const store = (i) => {
        const ball = bodies[i], k = 3 * i;
        ball.pos.x = p[k]; ball.posY = p[k + 1]; ball.pos.z = p[k + 2];
        ball.vel.x = v[k]; ball.velY = v[k + 1]; ball.vel.z = v[k + 2];
        ball.omega.x = w[k]; ball.omega.y = w[k + 1]; ball.omega.z = w[k + 2];
      };
      for (let i = 0; i < n; i += 1) load(i);
      // Balls close enough to a cushion to press into it meanwhile.
      const railMargin = Math.max(...bodies.map((ball) => ball.radius)) + reach;
      const nearRail = bodies.map((ball) => Boolean(ball.railContact)
        || Math.abs(ball.pos.x) > this.table.width / 2 - railMargin || Math.abs(ball.pos.z) > this.table.height / 2 - railMargin);

      const steps = duration > 0 ? Math.max(1, Math.ceil(duration / CLUSTER_STEP - 1e-9)) : 0, h = steps ? duration / steps : 0;
      const start = this.time - duration;
      // The pass after the last sub-step only registers contacts that have
      // just closed or opened, so the next step carries on where this ended.
      for (let step = 0; step <= steps; step += 1) {
        const now = start + step * h, moving = step < steps;
        f.fill(0); q.fill(0);
        for (const pair of pairs) {
          const i = 3 * pair.i, j = 3 * pair.j, ra = pair.a.radius, rb = pair.b.radius;
          const dx = p[j] - p[i], dy = p[j + 1] + rb - p[i + 1] - ra, dz = p[j + 2] - p[i + 2];
          const distanceSq = dx * dx + dy * dy + dz * dz, limit = pair.soft ? pair.soft.limit : pair.touch;
          if (distanceSq >= limit * limit) {
            if (pair.soft) { this.releaseContact(pair); pair.soft = null; }
            continue;
          }
          const distance = Math.sqrt(distanceSq);
          const nx = dx / distance, ny = dy / distance, nz = dz / distance;
          const rx = v[j] - v[i], ry = v[j + 1] - v[i + 1], rz = v[j + 2] - v[i + 2];
          const rate = rx * nx + ry * ny + rz * nz;
          // Surface slip at the contact, b relative to a.
          const wx = ra * w[i] + rb * w[j], wy = ra * w[i + 1] + rb * w[j + 1], wz = ra * w[i + 2] + rb * w[j + 2];
          const sx = rx - rate * nx - (wy * nz - wz * ny), sy = ry - rate * ny - (wz * nx - wx * nz), sz = rz - rate * nz - (wx * ny - wy * nx);
          const slip = Math.sqrt(sx * sx + sy * sy + sz * sz);
          if (!pair.soft) {
            // An overlap deeper than one sub-step of approach was never paid
            // for by compressing this spring (a ball held by a cushion can be
            // found that way): it is left out of the contact, not cashed in.
            const deepest = Math.max(1e-6, -1.5 * rate * h);
            pair.soft = this.beginContact(pair, now, Math.min(pair.touch, distance + deepest), rate, slip, { x: nx, y: ny, z: nz },
              { x: p[i] + nx * ra, y: p[i + 1] + ra + ny * ra, z: p[i + 2] + nz * ra },
              { x: v[i], y: v[i + 1], z: v[i + 2] }, { x: v[j], y: v[j + 1], z: v[j + 2] });
          }
          if (!moving) continue;
          const depth = pair.soft.limit - distance, root = Math.sqrt(depth), push = pair.stiffness * depth * root - pair.damping * Math.sqrt(root) * rate;
          if (push <= 0) continue;
          pair.soft.impulse += push * h;
          // Coulomb friction at the first-touch coefficient, the convention
          // the measured μ(v) was fitted with, never reversing the slip.
          const drag = slip > 1e-9 ? Math.min(pair.soft.mu * push, slip / (h * pair.mobility)) / slip : 0;
          const gx = -drag * sx, gy = -drag * sy, gz = -drag * sz;
          const fx = push * nx + gx, fy = push * ny + gy, fz = push * nz + gz;
          f[i] -= fx; f[i + 1] -= fy; f[i + 2] -= fz; f[j] += fx; f[j + 1] += fy; f[j + 2] += fz;
          const cx = ny * gz - nz * gy, cy = nz * gx - nx * gz, cz = nx * gy - ny * gx;
          q[i] -= ra * cx; q[i + 1] -= ra * cy; q[i + 2] -= ra * cz;
          q[j] -= rb * cx; q[j + 1] -= rb * cy; q[j + 2] -= rb * cz;
        }
        if (!moving) break;
        for (let i = 0; i < n; i += 1) {
          const ball = bodies[i], k = 3 * i, m = ball.mass, R = ball.radius;
          const supported = !ball.pocketFall && p[k + 1] <= 1e-9;
          if (nearRail[i]) {
            store(i);
            const contacts = ball.posY > this.table.cushionTopHeight ? [] : this.scanCushionContacts(ball);
            if (!contacts.length) {
              if (ball.railContact) { this.finishRailContact(ball); load(i); }
            } else if (ball.railContact || !this.restsOnCushion(ball, contacts)) {
              if (!ball.railContact) this.beginRailContact(ball, contacts);
              const rail = this.railLoad(ball, contacts, h);
              ball.railContact.contactTime += h;
              if (supported && rail.fy < 0) ball.railContact.downImpulse -= rail.fy * h;
              f[k] += rail.fx; f[k + 1] += rail.fy; f[k + 2] += rail.fz;
              q[k] += rail.torqueX; q[k + 1] += rail.torqueY; q[k + 2] += rail.torqueZ;
            }
          }
          if (supported) {
            // The slate takes any downward force and answers with friction of
            // its own; a net upward one lifts the ball off.
            const pressed = Math.max(0, -f[k + 1]);
            if (pressed > 0 && !ball.railContact) {
              const bx = v[k] + w[k + 2] * R, bz = v[k + 2] - w[k] * R, slip = Math.hypot(bx, bz);
              if (slip > 1e-9) {
                const drag = Math.min(muSlide * pressed, slip / (h * (1 / m + R * R / ball.inertia))) / slip;
                f[k] -= drag * bx; f[k + 2] -= drag * bz;
                q[k] += R * drag * bz; q[k + 2] -= R * drag * bx;
              }
            }
            f[k + 1] = Math.max(0, f[k + 1] - m * G);
          } else f[k + 1] -= m * G;
          for (let d = 0; d < 3; d += 1) { v[k + d] += f[k + d] / m * h; w[k + d] += q[k + d] / ball.inertia * h; }
          for (let d = 0; d < 3; d += 1) p[k + d] += v[k + d] * h;
          if (!ball.pocketFall && p[k + 1] < 0) {
            // Touchdown, or a ball driven into the slate by another.
            const speed = Math.max(0, -v[k + 1]), rebound = supported ? 0 : slateRebound(speed);
            p[k + 1] = 0; v[k + 1] = rebound;
            store(i);
            slateFrictionKick(ball.vel, ball.omega, R, m, ball.inertia, muSlide, m * (speed + rebound));
            load(i);
          }
        }
      }
      for (let i = 0; i < n; i += 1) {
        const ball = bodies[i];
        store(i);
        ball.clusterStamp = this.time; ball.free = 0;
        if (ball.railContact) ball.railContact.stepStamp = this.time;
        if (!ball.pocketFall) ball.state = spatialBall(ball) ? 'airborne' : 'sliding';
      }
    }

    // `limit` is the centre distance at which this contact lets go.
    beginContact(pair, now, limit, rate, slip, normal, position, incomingA, incomingB) {
      const soft = {
        aId: pair.a.id, bId: pair.b.id, limit, touchTime: now, closing: rate, impulse: 0, mu: ballBallFriction(slip),
        normal, position, incomingA, incomingB,
      };
      pair.a.railTravel = pair.b.railTravel = null;
      this.softContacts.set(pair.key, soft);
      return soft;
    }

    // Report a contact once it is over.  Inside a cluster most contacts begin
    // at zero closing speed, so what is heard follows from the impulse: the
    // closing speed at which an isolated pair would have exchanged it.
    releaseContact(pair) {
      const { soft, a, b } = pair;
      this.softContacts.delete(pair.key);
      const mass = a.mass * b.mass / (a.mass + b.mass);
      const equivalent = soft.impulse / (mass * (1 + this.params.restitutionBall));
      if (equivalent < 1e-3) return;
      this.reportCollision({
        a, b, impulse: soft.impulse, closing: Math.max(equivalent, -soft.closing),
        nx: soft.normal.x, ny: soft.normal.y, nz: soft.normal.z, position: soft.position,
        incomingA: soft.incomingA, incomingB: soft.incomingB,
      }, soft.touchTime);
    }
  }

  Physics.worldParts.push(BallCluster);
})(window);
