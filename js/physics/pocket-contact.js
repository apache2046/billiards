(function (global) {
  'use strict';

  const { V2, Quat } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const { G, pocketCoordinates } = Physics;

  // Slate edge, pocket liner, potting and balls leaving the table.
  class PocketContact {
    // Is the ball at, or within one step of, a pocket mouth?
    nearPocket(ball, dt) {
      if (ball.pocketed) return ball.sinkTarget && ball.sinkDepth < 0.06;
      if (ball.pocketFall) return true;
      const speed = Math.hypot(ball.vel.x, ball.vel.z);
      if (speed < 0.005 && !ball.velY) return false;
      const table = this.table, guard = table.pocketGuard + ball.radius + speed * dt;
      if (Math.abs(ball.pos.x) < table.width / 2 - guard && Math.abs(ball.pos.z) < table.height / 2 - guard) return false;
      return table.pockets.some((pocket) => Math.hypot(ball.pos.x - pocket.x, ball.pos.z - pocket.z)
        < Math.max(pocket.radiusAlong, pocket.radiusAcross) + ball.radius + speed * dt);
    }

    // A potted ball keeps falling through the boot until it is out of sight.
    sinkBall(ball, dt) {
      ball.sinkTime += dt;
      if (!ball.sinkTarget || ball.sinkDepth >= 0.22) return;
      ball.posY += ball.velY * dt - 0.5 * G * dt * dt;
      ball.velY -= G * dt;
      ball.pos.x += ball.vel.x * dt;
      ball.pos.z += ball.vel.z * dt;
      const pocket = this.table.pockets.find((p) => p.id === ball.pocketId);
      if (pocket) this.resolvePocketLiner(ball, pocket);
      const damping = Math.exp(-1.8 * dt);
      ball.vel.x *= damping; ball.vel.z *= damping;
      Quat.integrate(ball.rotation, ball.omega, dt);
      ball.omega.x *= damping; ball.omega.y *= damping; ball.omega.z *= damping;
      ball.sinkDepth = Math.min(0.22, -ball.posY);
      if (ball.sinkDepth >= 0.22) {
        ball.posY = -0.22;
        ball.vel = { x: 0, z: 0 }; ball.velY = 0;
        this.emit({ type: 'landed', ballId: ball.id, pocketId: ball.pocketId, position: { ...ball.pos } });
      }
    }

    // Beyond a cushion line and away from every pocket mouth, a ball can only
    // have got there over the top of the cushion.  Once it has passed the
    // outer edge of the rail, or come down onto the rail cap, it has left the
    // table (CBSA §9.3, §21): out of play, never a pot in the nearest pocket.
    leftPlayingSurface(ball) {
      const t = this.table, R = ball.radius;
      const beyond = Math.max(Math.abs(ball.pos.x) - t.width / 2, Math.abs(ball.pos.z) - t.height / 2);
      if (beyond <= R) return false;
      const nearMouth = t.pockets.some((p) => Math.hypot(ball.pos.x - p.x, ball.pos.z - p.z)
        < Math.max(p.radiusAlong, p.radiusAcross) + 2 * R);
      if (nearMouth) return false;
      return beyond > t.railWidth || ball.posY < t.railTopHeight;
    }

    removeOffTable(ball) {
      ball.pocketed = true;
      ball.offTable = true;
      ball.pocketId = 'off';
      ball.sinkTime = 1; ball.sinkDepth = 0.22; ball.sinkTarget = null;
      ball.pocketFall = null; ball.railContact = null; ball.railTravel = null;
      ball.vel = { x: 0, z: 0 }; ball.velY = 0; ball.omega = { x: 0, y: 0, z: 0 };
      ball.state = 'offTable';
      this.emit({ type: 'offTable', ballId: ball.id, position: { ...ball.pos } });
    }

    captureBall(ball, pocket) {
      ball.pocketed = true;
      ball.pocketId = pocket.id;
      ball.pottedAt = this.time;
      ball.sinkTime = 0;
      ball.sinkDepth = Math.max(0, -ball.posY);
      ball.pocketFall = null;
      ball.railContact = null; ball.railTravel = null; // a mid-compression rattle can drop straight in
      ball.sinkTarget = { x: pocket.x, z: pocket.z };
      ball.state = 'pocketed';
      this.emit({ type: 'pocket', ballId: ball.id, pocketId: pocket.id, speed: ball.lastSpeed, position: { x: pocket.x, z: pocket.z } });
    }

    checkPocket(ball) {
      if (ball.pocketed) return;
      for (const pocket of this.table.pockets) {
        if (Math.abs(ball.pos.x - pocket.x) > 0.15 || Math.abs(ball.pos.z - pocket.z) > 0.15) continue;
        const sample = pocketCoordinates(pocket, ball.pos);
        if (sample.norm < 1) {
          ball.pocketFall = pocket.id;
          if (ball.posY <= -ball.radius) {
            this.captureBall(ball, pocket);
            return;
          }
          // The ball can still contact the slate lip or a jaw while its
          // centre is above the slate. Gravity, rather than proximity to a
          // target point, determines when it is irreversibly pocketed.
          this.resolvePocketLip(ball, pocket);
          this.resolvePocketLiner(ball, pocket);
          ball.state = ball.posY > 0.001 ? 'airborne' : 'falling';
          ball.lastSpeed = Math.hypot(ball.vel.x, ball.vel.z);
          return;
        }
      }

      if (ball.pocketFall) {
        if (ball.posY <= -ball.radius) {
          this.captureBall(ball, this.table.pockets.find((p) => p.id === ball.pocketFall));
          return;
        }
        // A shallow skim can return to the shelf before the centre drops
        // below it. Treat that as a normal cloth landing, not an awarded pot.
        if (ball.posY < 0) this.touchDown(ball);
        ball.pocketFall = null;
      }

      if (this.leftPlayingSurface(ball)) {
        this.removeOffTable(ball);
        return;
      }
      if (ball.posY > 0.05) return;
      // Safety capture below the outer rail near a mouth; physically this
      // region is the pocket liner.
      const hx = this.table.width / 2 + this.table.railWidth * 0.7;
      const hz = this.table.height / 2 + this.table.railWidth * 0.7;
      if (Math.abs(ball.pos.x) > hx || Math.abs(ball.pos.z) > hz) {
        const pocket = this.table.pockets.reduce((best, p) => V2.distance(ball.pos, p) < V2.distance(ball.pos, best) ? p : best, this.table.pockets[0]);
        this.captureBall(ball, pocket);
      }
    }

    resolvePocketLip(ball, pocket) {
      if (ball.posY >= 0 || ball.posY <= -ball.radius) return;
      const { edge } = pocketCoordinates(pocket, ball.pos, true);
      const dx = ball.pos.x - edge.x, dz = ball.pos.z - edge.z;
      const cy = ball.radius + ball.posY;
      const distance = Math.hypot(dx, cy, dz);
      if (distance >= ball.radius || distance < 1e-8) return;
      const nx = dx / distance, ny = cy / distance, nz = dz / distance;
      const correction = ball.radius - distance;
      ball.pos.x += nx * correction; ball.pos.z += nz * correction;
      ball.posY += ny * correction;
      const vn = ball.vel.x * nx + ball.velY * ny + ball.vel.z * nz;
      if (vn < 0) {
        // Inelastic support impulse. At the rounded slate edge its tilted
        // normal lets gravity tip a slow hanger into the opening.
        ball.vel.x -= vn * nx; ball.velY -= vn * ny; ball.vel.z -= vn * nz;
      }
    }

    resolvePocketLiner(ball, pocket) {
      if (ball.posY > this.table.cushionTopHeight) return;
      const sample = pocketCoordinates(pocket, ball.pos);
      // The upper liner is open toward the playing surface. Below the slate
      // it becomes a complete boot, which confines a falling ball naturally.
      if (!ball.pocketed && sample.along < 0) return;
      const { edge } = pocketCoordinates(pocket, ball.pos, true);
      const ex = edge.x - pocket.x, ez = edge.z - pocket.z;
      const n = pocket.outward;
      const u = (ex * n.x + ez * n.z) / (pocket.radiusAlong ** 2);
      const v = (-ex * n.z + ez * n.x) / (pocket.radiusAcross ** 2);
      const gx = n.x * u - n.z * v, gz = n.z * u + n.x * v;
      const length = Math.hypot(gx, gz);
      const nx = -gx / length, nz = -gz / length;
      const separation = (ball.pos.x - edge.x) * nx + (ball.pos.z - edge.z) * nz;
      if (separation >= ball.radius) return;
      const penetration = ball.radius - separation;
      ball.pos.x += nx * penetration; ball.pos.z += nz * penetration;
      // A modest back draft directs a firm entry down the leather/rubber
      // boot. This passive impulse removes energy and never attracts a ball.
      const slope = 12 * Math.PI / 180;
      const cx = nx * Math.cos(slope), cy = -Math.sin(slope), cz = nz * Math.cos(slope);
      const vn = ball.vel.x * cx + ball.velY * cy + ball.vel.z * cz;
      if (vn < 0) {
        const impulse = -(1 + 0.22) * vn;
        ball.vel.x += impulse * cx; ball.velY += impulse * cy; ball.vel.z += impulse * cz;
      }
    }
  }

  Physics.worldParts.push(PocketContact);
})(window);
