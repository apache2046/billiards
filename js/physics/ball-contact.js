(function (global) {
  'use strict';

  const Physics = global.BilliardsPhysics;
  const { SLATE_RESTITUTION, ballBallFriction, spatialBall } = Physics;

  // Ball against ball.
  class BallContact {
    // Contact geometry for a potentially colliding pair on current positions
    // and velocities.  `toi` is the rewind to the true first touch; it stays
    // 0 when the overlap must be handled in place: slow squeezes, degenerate
    // relative speed, or a ball owned by a cushion episode, which position
    // surgery must never move.
    pairContact(a, b, dt) {
      const dx = b.pos.x - a.pos.x;
      // posY is the underside height, not the centre height. Use the full
      // sphere distance (including unequal radii) in geometry AND in TOI.
      const dy = b.posY + b.radius - a.posY - a.radius;
      const dz = b.pos.z - a.pos.z;
      const minDistance = a.radius + b.radius;
      const distanceSq = dx * dx + dy * dy + dz * dz;
      if (distanceSq >= minDistance * minDistance) return null;
      const rvx = b.vel.x - a.vel.x, rvy = b.velY - a.velY, rvz = b.vel.z - a.vel.z;
      const closing = dx * rvx + dy * rvy + dz * rvz;
      const relSpeedSq = rvx * rvx + rvy * rvy + rvz * rvz;
      let toi = 0;
      // The closing gate matches the impulse stage's -1e-5 threshold: a pair
      // creeping together slower than that takes the positional relaxation
      // (toi = 0) instead of parking in a window where a micro-TOI suppresses
      // relaxation yet the impulse stage drops the contact as grazing.
      if (closing < -1e-5 * minDistance && relSpeedSq > 1e-12 && !a.railContact && !b.railContact) {
        const discriminant = closing * closing - relSpeedSq * (distanceSq - minDistance * minDistance);
        if (discriminant > 0) toi = Math.max(0, Math.min(dt, (closing + Math.sqrt(discriminant)) / relSpeedSq));
      }
      return { a, b, minDistance, closing, toi };
    }

    // Positional relaxation for overlaps that no rewind will separate (rack
    // clusters, slow squeezes).  It runs as its own sweep so the impulse
    // stage below cannot inherit an order dependence from where relaxation
    // happened to interleave.
    relaxBallOverlaps(dt) {
      const balls = this.balls;
      for (let i = 0; i < balls.length; i += 1) {
        const a = balls[i];
        if (a.pocketed) continue;
        for (let j = i + 1; j < balls.length; j += 1) {
          const b = balls[j];
          if (b.pocketed) continue;
          const contact = this.pairContact(a, b, dt);
          if (!contact || contact.toi > 0) continue;
          const dx = b.pos.x - a.pos.x, dy = b.posY + b.radius - a.posY - a.radius, dz = b.pos.z - a.pos.z;
          const distance = Math.hypot(dx, dy, dz);
          const nx = distance > 1e-8 ? dx / distance : 1;
          const ny = distance > 1e-8 ? dy / distance : 0;
          const nz = distance > 1e-8 ? dz / distance : 0;
          if (Math.abs(ny) > 1e-8) {
            // The slate only prevents downward correction; it cannot pin an
            // airborne ball to a two-dimensional circle or pull a ball down.
            const invA = a.railContact ? 0 : 1 / a.mass, invB = b.railContact ? 0 : 1 / b.mass;
            const yA = !a.pocketFall && a.posY <= 1e-8 && ny > 0 ? 0 : invA;
            const yB = !b.pocketFall && b.posY <= 1e-8 && ny < 0 ? 0 : invB;
            const mobility = (nx * nx + nz * nz) * (invA + invB) + ny * ny * (yA + yB);
            if (mobility > 1e-12) {
              const correction = Math.max(0, contact.minDistance - distance + 1e-5) * 0.76 / mobility;
              a.pos.x -= nx * correction * invA; a.pos.z -= nz * correction * invA;
              b.pos.x += nx * correction * invB; b.pos.z += nz * correction * invB;
              a.posY -= ny * correction * yA; b.posY += ny * correction * yB;
            }
            continue;
          }
          const invA = 1 / a.mass, invB = 1 / b.mass;
          // A ball owned by a cushion episode must not be teleported into the
          // rubber: free compression would become free spring energy.
          const correction = Math.max(0, contact.minDistance - distance + 1e-5) / (invA + invB) * 0.76;
          const shiftA = a.railContact ? 0 : (b.railContact ? correction * (invA + invB) : correction * invA);
          const shiftB = b.railContact ? 0 : (a.railContact ? correction * (invA + invB) : correction * invB);
          a.pos.x -= nx * shiftA; a.pos.z -= nz * shiftA;
          b.pos.x += nx * shiftB; b.pos.z += nz * shiftB;
        }
      }
    }

    resolveBallPairs(dt = 1 / 1000) {
      this.relaxBallOverlaps(dt);
      // Impulses run strictly in time-of-impact order, one contact (or one
      // simultaneous cluster) at a time, rescanning in between because an
      // applied impulse re-orders, retires or creates the remaining contacts.
      // The legacy single sweep resolved pairs in ball-array order, which
      // handed the first-scanned pair the shared ball's full momentum: a
      // perfectly symmetric split shot came out 2:1 lopsided.
      const balls = this.balls;
      let done = null;
      for (let round = 0; round < balls.length * balls.length; round += 1) {
        const contacts = [];
        for (let i = 0; i < balls.length; i += 1) {
          const a = balls[i];
          if (a.pocketed) continue;
          for (let j = i + 1; j < balls.length; j += 1) {
            const b = balls[j];
            if (b.pocketed || (done && done.has(i * balls.length + j))) continue;
            const contact = this.pairContact(a, b, dt);
            if (contact && contact.closing < 0) {
              contact.key = i * balls.length + j;
              contacts.push(contact);
            }
          }
        }
        if (!contacts.length) return;
        // Earliest first touch = largest rewind.
        let first = contacts[0];
        for (const c of contacts) if (c.toi > first.toi) first = c;
        // Contacts that share a ball and tie with the earliest one in touch
        // time are genuinely simultaneous: they must share one impulse system
        // instead of feeding whichever contact the scan reached first.
        const cluster = [first];
        const bodies = new Set([first.a, first.b]);
        for (let grew = true; grew;) {
          grew = false;
          for (const c of contacts) {
            if (cluster.includes(c) || Math.abs(c.toi - first.toi) > 1e-7) continue;
            if (bodies.has(c.a) || bodies.has(c.b)) {
              cluster.push(c); bodies.add(c.a); bodies.add(c.b); grew = true;
            }
          }
        }
        this.resolveContactCluster(cluster, [...bodies], first.toi);
        done ||= new Set();
        for (const c of cluster) done.add(c.key);
      }
    }

    resolveContactCluster(cluster, bodies, toi) {
      if (bodies.some(spatialBall) || cluster.some(c => Math.abs(c.a.radius - c.b.radius) > 1e-8)) {
        this.resolveSpatialContactCluster(cluster, bodies, toi);
        return;
      }
      // Rewind to the true time of impact: a fast pair closes millimetres
      // past tangency within one step, and the centre line — which IS the
      // impact normal — rotates while they interpenetrate.  Taking the normal
      // at first touch keeps thin-cut contact angles, and with them throw and
      // potting lines, honest at speed.  Every ball of the cluster rewinds
      // once, even when it appears in several contacts.
      if (toi > 0) {
        for (const ball of bodies) {
          // A ball owned by a cushion episode joins a cluster only through
          // the tie window, and its position belongs to the episode
          // integrator — never to pair-solver surgery.
          if (ball.railContact) continue;
          ball.pos.x -= ball.vel.x * toi;
          ball.pos.z -= ball.vel.z * toi;
        }
      }
      const live = [];
      for (const contact of cluster) {
        const { a, b } = contact;
        const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z;
        const distance = Math.hypot(dx, dz);
        const nx = distance > 1e-8 ? dx / distance : 1;
        const nz = distance > 1e-8 ? dz / distance : 0;
        const preRelN = (b.vel.x - a.vel.x) * nx + (b.vel.z - a.vel.z) * nz;
        if (preRelN >= -1e-5) continue;
        live.push({
          a, b, nx, nz, tx: -nz, tz: nx, preRelN,
          incomingA: { ...a.vel, y: a.velY }, incomingB: { ...b.vel, y: b.velY },
          invA: 1 / a.mass, invB: 1 / b.mass, lambda: 0,
        });
      }
      if (live.length) {
        // Simultaneous normal impulses: projected Gauss-Seidel with every
        // restitution target taken from the shared pre-impact velocities.
        // A single contact converges on the first sweep to the closed-form
        // pair impulse, so isolated collisions keep their calibrated maths
        // bit for bit; ties iterate to the joint solution, and alternating
        // the sweep direction keeps a symmetric cluster from inheriting
        // scan-order bias.
        const e = this.params.restitutionBall;
        for (let iter = 0; iter < 60; iter += 1) {
          let applied = 0;
          for (let s = 0; s < live.length; s += 1) {
            const c = live[iter % 2 ? live.length - 1 - s : s];
            const relN = (c.b.vel.x - c.a.vel.x) * c.nx + (c.b.vel.z - c.a.vel.z) * c.nz;
            const delta = -(relN + e * c.preRelN) / (c.invA + c.invB);
            const next = Math.max(0, c.lambda + delta);
            const change = next - c.lambda;
            c.lambda = next;
            c.a.vel.x -= c.nx * change * c.invA; c.a.vel.z -= c.nz * change * c.invA;
            c.b.vel.x += c.nx * change * c.invB; c.b.vel.z += c.nz * change * c.invB;
            applied = Math.max(applied, Math.abs(change));
          }
          if (applied < 1e-12) break;
        }
        // Full contact-point slip: the equator contact arms are ±R·n̂, so the
        // relative surface velocity has an in-plane part (side spin + cut)
        // and a vertical part (follow/draw rubbing).  Solving both in one
        // friction cone is what makes a rolling cue ball throw less than a
        // stun shot and lets follow/draw transfer between balls.  The slip is
        // measured AFTER the normal stage: in a multi-contact cluster the
        // OTHER contacts' normal impulses change this contact's tangential
        // relative velocity, and friction built from stale pre-cluster slip
        // can end up pointing along the true slip and pumping energy.  A
        // contact's own normal impulse is tangent-orthogonal and torque-free,
        // so for a single contact both measurements are identical and
        // isolated collisions stay bit-exact.  All slips are snapshotted
        // before any friction is applied, keeping symmetric clusters exact.
        for (const c of live) {
          const { a, b } = c;
          const rA = a.radius, rB = b.radius;
          const surfAX = a.vel.x + a.omega.y * c.nz * rA;
          const surfAZ = a.vel.z - a.omega.y * c.nx * rA;
          const surfAY = (a.omega.z * c.nx - a.omega.x * c.nz) * rA;
          const surfBX = b.vel.x - b.omega.y * c.nz * rB;
          const surfBZ = b.vel.z + b.omega.y * c.nx * rB;
          const surfBY = -(b.omega.z * c.nx - b.omega.x * c.nz) * rB;
          c.slipT = (surfBX - surfAX) * c.tx + (surfBZ - surfAZ) * c.tz;
          c.slipY = surfBY - surfAY;
        }
        for (const c of live) {
          const { a, b } = c;
          const rA = a.radius, rB = b.radius;
          const mu = ballBallFriction(Math.hypot(c.slipT, c.slipY));
          a.railTravel = b.railTravel = null;
          const denomT = c.invA + c.invB + rA * rA / a.inertia + rB * rB / b.inertia;
          // The slate carries the vertical linear reaction, so vertical
          // rubbing only exchanges spin (same approximation as the cushion
          // solver).
          const denomY = rA * rA / a.inertia + rB * rB / b.inertia;
          let impulseT = -c.slipT / denomT;
          let impulseY = -c.slipY / denomY;
          const rawFriction = Math.hypot(impulseT, impulseY);
          const frictionLimit = mu * c.lambda;
          if (rawFriction > frictionLimit && rawFriction > 1e-12) {
            const scale = frictionLimit / rawFriction;
            impulseT *= scale; impulseY *= scale;
          }
          a.vel.x -= impulseT * c.tx * c.invA; a.vel.z -= impulseT * c.tz * c.invA;
          b.vel.x += impulseT * c.tx * c.invB; b.vel.z += impulseT * c.tz * c.invB;
          // τ = (±R n̂) × f with friction f = (impulseT·t̂ + impulseY·ŷ); the
          // normal impulse passes through both centres and adds no torque.
          const fX = impulseT * c.tx, fY = impulseY, fZ = impulseT * c.tz;
          const crossX = -c.nz * fY, crossY = c.nz * fX - c.nx * fZ, crossZ = c.nx * fY;
          a.omega.x -= crossX * rA / a.inertia;
          a.omega.y -= crossY * rA / a.inertia;
          a.omega.z -= crossZ * rA / a.inertia;
          b.omega.x -= crossX * rB / b.inertia;
          b.omega.y -= crossY * rB / b.inertia;
          b.omega.z -= crossZ * rB / b.inertia;
          a.state = b.state = 'sliding';
          const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
          const previous = this.collisionCooldown.get(key) || -1;
          if (this.time - previous > 0.028) {
            this.collisionCooldown.set(key, this.time);
            this.emit({
              type: 'ball-ball', aId: a.id, bId: b.id, impulse: c.lambda,
              speed: Math.abs(c.preRelN), position: { x: a.pos.x + c.nx * a.radius, z: a.pos.z + c.nz * a.radius },
              normal: { x: c.nx, z: c.nz },
              incomingA: c.incomingA, incomingB: c.incomingB,
            });
          }
        }
      }
      // Replay the rewound time with the post-impact velocities.
      if (toi > 0) {
        for (const ball of bodies) {
          if (ball.railContact) continue;
          ball.pos.x += ball.vel.x * toi;
          ball.pos.z += ball.vel.z * toi;
        }
      }
    }

    // Airborne pairs need spatial normals, translational vertical impulses
    // and a unilateral slate reaction. Keep the established planar solver
    // for ordinary shots; only genuinely spatial clusters take this path.
    resolveSpatialContactCluster(cluster, bodies, toi) {
      for (const ball of bodies) {
        if (ball.railContact || !(toi > 0)) continue;
        ball.pos.x -= ball.vel.x * toi; ball.pos.z -= ball.vel.z * toi;
        ball.posY -= ball.velY * toi;
        if (!ball.pocketFall) ball.posY = Math.max(0, ball.posY);
      }
      const live = [];
      for (const { a, b } of cluster) {
        const dx = b.pos.x - a.pos.x, dy = b.posY + b.radius - a.posY - a.radius, dz = b.pos.z - a.pos.z;
        const distance = Math.hypot(dx, dy, dz);
        const nx = distance > 1e-10 ? dx / distance : 1;
        const ny = distance > 1e-10 ? dy / distance : 0;
        const nz = distance > 1e-10 ? dz / distance : 0;
        const preRelN = (b.vel.x - a.vel.x) * nx + (b.velY - a.velY) * ny + (b.vel.z - a.vel.z) * nz;
        if (preRelN >= -1e-5) continue;
        const flat = Math.hypot(nx, nz);
        const tx = flat > 1e-8 ? -nz / flat : 1, tz = flat > 1e-8 ? nx / flat : 0;
        const ux = -tz * ny, uy = tz * nx - tx * nz, uz = tx * ny;
        live.push({ a, b, nx, ny, nz, tx, tz, ux, uy, uz, preRelN,
          incomingA: { ...a.vel, y: a.velY }, incomingB: { ...b.vel, y: b.velY },
          invA: 1 / a.mass, invB: 1 / b.mass, lambda: 0, jt: 0, ju: 0, mu: 0 });
      }
      const floors = bodies.filter(b => !b.pocketFall && b.posY <= 1e-8)
        .map(ball => ({ ball, lambda: 0, jx: 0, jz: 0 }));
      const normal = c => {
        const rel = (c.b.vel.x - c.a.vel.x) * c.nx + (c.b.velY - c.a.velY) * c.ny + (c.b.vel.z - c.a.vel.z) * c.nz;
        const next = Math.max(0, c.lambda - (rel + this.params.restitutionBall * c.preRelN) / (c.invA + c.invB));
        const change = next - c.lambda; c.lambda = next;
        c.a.vel.x -= c.nx * change * c.invA; c.a.velY -= c.ny * change * c.invA; c.a.vel.z -= c.nz * change * c.invA;
        c.b.vel.x += c.nx * change * c.invB; c.b.velY += c.ny * change * c.invB; c.b.vel.z += c.nz * change * c.invB;
        return Math.abs(change);
      };
      const floorNormal = f => {
        const next = Math.max(0, f.lambda - f.ball.mass * f.ball.velY);
        const change = next - f.lambda; f.lambda = next;
        f.ball.velY += change / f.ball.mass;
        return Math.abs(change);
      };
      const slip = c => {
        const wx = c.a.radius * c.a.omega.x + c.b.radius * c.b.omega.x;
        const wy = c.a.radius * c.a.omega.y + c.b.radius * c.b.omega.y;
        const wz = c.a.radius * c.a.omega.z + c.b.radius * c.b.omega.z;
        const x = c.b.vel.x - c.a.vel.x - (wy * c.nz - wz * c.ny);
        const y = c.b.velY - c.a.velY - (wz * c.nx - wx * c.nz);
        const z = c.b.vel.z - c.a.vel.z - (wx * c.ny - wy * c.nx);
        return { t: x * c.tx + z * c.tz, u: x * c.ux + y * c.uy + z * c.uz };
      };
      const friction = c => {
        const v = slip(c), { a, b } = c;
        const mobility = c.invA + c.invB + a.radius ** 2 / a.inertia + b.radius ** 2 / b.inertia;
        let jt = c.jt - v.t / mobility, ju = c.ju - v.u / mobility;
        const magnitude = Math.hypot(jt, ju), limit = c.mu * c.lambda;
        if (magnitude > limit && magnitude > 0) { jt *= limit / magnitude; ju *= limit / magnitude; }
        const dt = jt - c.jt, du = ju - c.ju; c.jt = jt; c.ju = ju;
        const x = dt * c.tx + du * c.ux, y = du * c.uy, z = dt * c.tz + du * c.uz;
        a.vel.x -= x * c.invA; a.velY -= y * c.invA; a.vel.z -= z * c.invA;
        b.vel.x += x * c.invB; b.velY += y * c.invB; b.vel.z += z * c.invB;
        const crossX = c.ny * z - c.nz * y, crossY = c.nz * x - c.nx * z, crossZ = c.nx * y - c.ny * x;
        for (const ball of [a, b]) {
          ball.omega.x -= crossX * ball.radius / ball.inertia;
          ball.omega.y -= crossY * ball.radius / ball.inertia;
          ball.omega.z -= crossZ * ball.radius / ball.inertia;
        }
        return Math.hypot(dt, du);
      };
      const floorFriction = f => {
        const b = f.ball, R = b.radius, mobility = 1 / b.mass + R * R / b.inertia;
        let jx = f.jx - (b.vel.x + b.omega.z * R) / mobility;
        let jz = f.jz - (b.vel.z - b.omega.x * R) / mobility;
        const magnitude = Math.hypot(jx, jz), limit = this.params.muSlide * f.lambda;
        if (magnitude > limit && magnitude > 0) { jx *= limit / magnitude; jz *= limit / magnitude; }
        const dx = jx - f.jx, dz = jz - f.jz; f.jx = jx; f.jz = jz;
        b.vel.x += dx / b.mass; b.vel.z += dz / b.mass;
        b.omega.x -= R * dz / b.inertia; b.omega.z += R * dx / b.inertia;
        return Math.hypot(dx, dz);
      };
      // Establish the shared post-normal state before sampling μ(slip), then
      // couple normal/friction/slate impulses. The floor may push, never pull;
      // an upward impact is therefore free to launch a formerly resting ball.
      for (let iter = 0; iter < 60; iter += 1) {
        let change = 0;
        for (let i = 0; i < live.length; i += 1) change = Math.max(change, normal(live[iter % 2 ? live.length - 1 - i : i]));
        for (const floor of floors) change = Math.max(change, floorNormal(floor));
        if (change < 1e-12) break;
      }
      for (const c of live) { const v = slip(c); c.mu = ballBallFriction(Math.hypot(v.t, v.u)); }
      for (let iter = 0; iter < 80; iter += 1) {
        let change = 0;
        for (let i = 0; i < live.length; i += 1) {
          const c = live[iter % 2 ? live.length - 1 - i : i];
          change = Math.max(change, normal(c), friction(c));
        }
        for (const floor of floors) change = Math.max(change, floorNormal(floor), floorFriction(floor));
        if (change < 1e-11) break;
      }
      for (const c of live) {
        const { a, b } = c;
        a.railTravel = b.railTravel = null;
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        const previous = this.collisionCooldown.get(key) || -1;
        if (this.time - previous > 0.028) {
          this.collisionCooldown.set(key, this.time);
          this.emit({ type: 'ball-ball', aId: a.id, bId: b.id, impulse: c.lambda,
            speed: Math.abs(c.preRelN),
            position: { x: a.pos.x + c.nx * a.radius, y: a.posY + a.radius + c.ny * a.radius, z: a.pos.z + c.nz * a.radius },
            normal: { x: c.nx, y: c.ny, z: c.nz },
            incomingA: c.incomingA, incomingB: c.incomingB });
        }
      }
      for (const ball of bodies) {
        if (!ball.railContact && toi > 0) {
          ball.pos.x += ball.vel.x * toi; ball.pos.z += ball.vel.z * toi;
          ball.posY += ball.velY * toi;
        }
        if (!ball.pocketFall && ball.posY < 0) {
          ball.posY = 0;
          this.landBall(ball);
          ball.velY = Math.max(0, -ball.velY * SLATE_RESTITUTION);
          if (ball.velY < 0.30) ball.velY = 0;
        }
        ball.state = spatialBall(ball) ? 'airborne' : 'sliding';
      }
    }
  }

  Physics.worldParts.push(BallContact);
})(window);
