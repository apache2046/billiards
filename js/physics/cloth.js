(function (global) {
  'use strict';

  const Physics = global.BilliardsPhysics;
  const { G, SLATE_RESTITUTION, slateFrictionKick } = Physics;

  // Ball on cloth: sliding, rolling, pivoting and touching down.
  class ClothContact {
    // Touchdown after flight: the normal impulse m(1+e)|vy| sets a Coulomb
    // budget for one friction kick at the contact patch.  This is what makes
    // massé shots grab and hook after the hop instead of skidding on rails.
    landBall(ball) {
      const impactSpeed = -ball.velY;
      if (impactSpeed < 0.05) return;
      // A rebound too small to leave the cloth (< 0.3 m/s) is absorbed, so the
      // normal impulse is then just the arrest m·|v_y|.
      const rebound = impactSpeed * SLATE_RESTITUTION;
      slateFrictionKick(ball.vel, ball.omega, ball.radius, ball.mass, ball.inertia, this.params.muSlide,
        ball.mass * (impactSpeed + (rebound < 0.30 ? 0 : rebound)));
      ball.state = 'sliding';
    }

    evolveBall(ball, dt) {
      const R = ball.radius;
      const speed = Math.hypot(ball.vel.x, ball.vel.z);
      const slipX = ball.vel.x + ball.omega.z * R;
      const slipZ = ball.vel.z - ball.omega.x * R;
      const slip = Math.hypot(slipX, slipZ);
      const nap = this.table.clothNap || { x: 1, z: 0 };
      const napProjection = speed > 1e-8 ? (ball.vel.x * nap.x + ball.vel.z * nap.z) / speed : 0;
      const clothResistance = 1 - (this.table.clothNapStrength || 0) * napProjection;

      let rollTime = dt;
      if (slip > 1e-7) {
        // Contact-slip decays 3.5× as fast as the centre velocity because friction also spins the sphere.
        const acceleration = this.params.muSlide * G * clothResistance;
        const slideTime = Math.min(dt, slip / (3.5 * acceleration));
        const ax = -acceleration * slipX / slip;
        const az = -acceleration * slipZ / slip;
        ball.vel.x += ax * slideTime;
        ball.vel.z += az * slideTime;
        ball.omega.x += -(2.5 / R) * az * slideTime;
        ball.omega.z += (2.5 / R) * ax * slideTime;
        rollTime = dt - slideTime;
        ball.state = 'sliding';
      }
      const rollingSpeed = Math.hypot(ball.vel.x, ball.vel.z);
      if (rollTime > 0 && rollingSpeed > 0.004) {
        const deceleration = this.params.muRoll * G * clothResistance;
        const dv = Math.min(rollingSpeed, deceleration * rollTime);
        ball.vel.x -= ball.vel.x / rollingSpeed * dv;
        ball.vel.z -= ball.vel.z / rollingSpeed * dv;
        ball.omega.x = ball.vel.z / R;
        ball.omega.z = -ball.vel.x / R;
        ball.state = 'rolling';
      }

      const spin = Math.abs(ball.omega.y);
      if (spin > 0) {
        // Coulomb pivot friction over the contact patch: a constant torque,
        // so a constant deceleration (≈10.9 rad/s² here). Dr Dave's spin-down
        // videos measure ≈10 rad/s² (range 5–15, TP B.2) with no dependence
        // on spin rate; pooltool uses the same constant. A rate-dependent
        // boost once doubled it at full English and bled running/reverse
        // English away before the ball reached the rail.
        const spinDeceleration = 2.5 * this.params.muSpin * G / R;
        ball.omega.y = Math.sign(ball.omega.y) * Math.max(0, spin - spinDeceleration * dt);
      }

      const newSpeed = Math.hypot(ball.vel.x, ball.vel.z);
      const newSlip = Math.hypot(ball.vel.x + ball.omega.z * R, ball.vel.z - ball.omega.x * R);
      if (newSpeed < 0.0055 && newSlip < 0.016) {
        ball.vel.x = 0; ball.vel.z = 0; ball.omega.x = 0; ball.omega.z = 0;
        if (Math.abs(ball.omega.y) < 0.85) ball.omega.y = 0;
        ball.state = Math.abs(ball.omega.y) > 0 ? 'spinning' : 'stationary';
      }
      ball.lastSpeed = newSpeed;
    }
  }

  Physics.worldParts.push(ClothContact);
})(window);
