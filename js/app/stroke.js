(function (global) {
  'use strict';

  const { clamp, smoothstep, lerp } = global.BilliardsMath;
  const App = global.CueLab;

  // How far a stroke of this power draws the stick back, in metres.
  const drawback = (power) => 0.035 + 0.16 * power;
  const BACK_MS = 230, PAUSE_MS = 55, LEAVE_MS = 460, ADDRESS_MS = 300;
  // Just after impact a stick of 515 g that drove a 170 g ball with e = 0.75
  // still has this share of its speed, and the ball 1.32 times it.
  const KEEPS = 0.57, BALL_GAIN = 1.32;

  // What the stick does around a shot.  The strike itself is one instant of
  // the physics (play.js); this is the arm's part before and after it.
  //   swing:  back, a short pause, and forward under constant acceleration so
  //           that the tip arrives at the speed the shot needs
  //   follow: carried on by what the impact left it, then lifted away
  class Stroke {
    // Play the shot with a full stroke.  Anything that must have the balls
    // moving at once calls shoot() instead.
    stroke() {
      if (this.swing || !this.readyToShoot()) return;
      const options = this.shotOptions(), depth = Math.max(this.pullback, drawback(this.power));
      const still = this.renderer.softwareRenderer || global.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (still) { this.shoot(options); return; }
      this.sound.ensure();
      const arrival = options.speed / BALL_GAIN;
      this.swing = { options, from: this.pullback, depth, started: performance.now(),
        back: BACK_MS * (1 - this.pullback / depth), forward: clamp(2000 * depth / arrival, 55, 340) };
    }

    // Strike now, whatever the arm was doing.
    finishSwing() {
      if (!this.swing) return;
      const { options } = this.swing;
      this.swing = null; this.pullback = 0;
      this.shoot(options);
    }

    cancelSwing() {
      if (this.swing) this.pullback = 0;
      this.swing = null; this.follow = null;
    }

    advanceSwing(now) {
      if (!this.swing) return;
      const { from, depth, back, forward, started } = this.swing;
      const t = now - started, pause = back > 0 ? PAUSE_MS : 0;
      if (t < back) this.pullback = lerp(from, depth, smoothstep(0, 1, t / back));
      else if (t < back + pause) this.pullback = depth;
      else if (t < back + pause + forward) this.pullback = depth * (1 - ((t - back - pause) / forward) ** 2);
      else this.finishSwing();
    }

    // Called at the moment of impact.
    beginFollow(options, ball) {
      const speed = options.speed / BALL_GAIN * KEEPS;
      this.addressed = null;
      this.follow = { ball: { ...ball }, direction: { ...options.direction }, elevation: options.elevation, tipX: options.tipX, tipY: options.tipY,
        speed, reach: clamp(0.045 + 0.032 * options.speed, 0.05, 0.24), leaving: 0, at: 0 };
    }

    // How far the tip is past the contact point, never into a ball: the stick
    // stops short of whatever lies ahead and gives way to a ball coming back.
    followThrough() {
      const f = this.follow, { speed, reach, ball, direction: d } = f;
      let ahead = reach * (1 - Math.exp(-speed * this.world.shotTime / reach));
      for (const other of this.world.balls) {
        if (other.pocketed) continue;
        const dx = other.pos.x - ball.x, dz = other.pos.z - ball.z, along = dx * d.x + dz * d.z;
        if (along > -other.radius && Math.abs(dx * d.z - dz * d.x) < other.radius + 0.006) ahead = Math.min(ahead, Math.max(0, along - 0.002));
      }
      return ahead;
    }

    // The stick to draw this frame, or null.  `dt` is real time in seconds.
    stickView(now, dt, addressing) {
      if (this.follow) {
        const f = this.follow;
        if (!this.world.inShot && !this.world.isMoving()) this.follow = null;
        else {
          if (!f.leaving) f.at = this.followThrough();
          const spent = f.speed * this.world.shotTime > 2.6 * f.reach || this.world.shotTime > 0.55;
          if ((spent || f.leaving) && !this.paused) f.leaving += dt * 1000 / LEAVE_MS;
          if (f.leaving < 1) {
            const away = smoothstep(0, 1, f.leaving);
            return { ball: f.ball, direction: f.direction, tipX: f.tipX, tipY: f.tipY, elevation: f.elevation + 9 * away, pullback: lerp(-f.at, 0.62, away) };
          }
          this.follow = null;
        }
      }
      if (!addressing) { this.addressed = null; return null; }
      const cue = this.world.getCueBall();
      if (!cue || cue.pocketed) return null;
      // Balls at rest: the player steps up to the new shot.
      if (this.addressed == null) this.addressed = this.renderer.softwareRenderer ? -Infinity : now;
      const step = 1 - clamp((now - this.addressed) / ADDRESS_MS, 0, 1);
      const { elevation, tipX, tipY } = this.swing ? this.swing.options : this.strokeGeometry();
      const direction = this.swing ? this.swing.options.direction : this.aimDirection;
      return { ball: cue.pos, direction, elevation, tipX, tipY, pullback: this.pullback + 0.30 * step * step * step };
    }
  }

  App.drawback = drawback;
  App.parts.push(Stroke);
})(window);
