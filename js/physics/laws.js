(function (global) {
  'use strict';

  const Physics = global.BilliardsPhysics;
  const { BALL_YOUNG, BALL_POISSON, SLATE_RESTITUTION, CLOTH_CUSHIONING, HOP_FLOOR } = Physics;

  // Alciatore's measured ball-ball sliding friction falls off exponentially with
  // contact slip speed; this is what makes soft-speed shots throw the most.
  function ballBallFriction(slipSpeed) {
    return 0.009951 + 0.108 * Math.exp(-1.088 * slipSpeed);
  }

  // A raised nose has TWO tangents: along the rail and up its sloping face.
  // World-up is not tangent to the sphere/nose contact. Keep the basis shared
  // with the regression tests so normal work cannot leak into friction.
  function cushionFrame(nx, nz, vertical) {
    const horizontal = Math.sqrt(Math.max(0, 1 - vertical * vertical));
    return {
      normal: { x: nx * horizontal, y: vertical, z: nz * horizontal },
      tangent: { x: -nz, y: 0, z: nx },
      up: { x: -nx * vertical, y: horizontal, z: -nz * vertical },
    };
  }

  // At rest in every degree of freedom: evolveBall would leave it unchanged.
  function restingBall(ball) {
    return ball.state === 'stationary' && ball.lastSpeed === 0 && ball.posY === 0 && ball.velY === 0
      && ball.vel.x === 0 && ball.vel.z === 0 && ball.omega.x === 0 && ball.omega.y === 0 && ball.omega.z === 0;
  }

  function spatialBall(ball) {
    return Math.abs(ball.posY) > 1e-8 || Math.abs(ball.velY) > 1e-8;
  }

  // One Coulomb friction kick at the bottom patch from a slate normal
  // impulse, capped at 2/7·m·slip — the impulse that leaves the patch in
  // pure roll.  Shared by touchdowns and by the stroke itself.
  function slateFrictionKick(vel, omega, R, mass, inertia, mu, normalImpulse) {
    const slipX = vel.x + omega.z * R;
    const slipZ = vel.z - omega.x * R;
    const slip = Math.hypot(slipX, slipZ);
    if (slip < 1e-4 || !(normalImpulse > 0)) return;
    const friction = Math.min(mu * normalImpulse, slip * mass * (2 / 7));
    const fx = -friction * slipX / slip, fz = -friction * slipZ / slip;
    vel.x += fx / mass;
    vel.z += fz / mass;
    omega.x += (-R * fz) / inertia;
    omega.z += (R * fx) / inertia;
  }

  // Rebound speed of a ball that comes down on the cloth at `speed`.
  function slateRebound(speed) {
    const rebound = speed * SLATE_RESTITUTION * (1 - Math.exp(-speed / CLOTH_CUSHIONING));
    return rebound > HOP_FLOOR ? rebound : 0;
  }

  // Two resin balls pressed together are a Hertz spring, F = k·δ^{3/2}.  The
  // loss term grows with δ^{1/4} (Tsuji 1992), which makes the restitution of
  // a collision independent of its speed; its coefficient follows from the
  // restitution in closed form (Antypov & Elliott 2011).
  function hertzContact(a, b, restitution) {
    const mass = a.mass * b.mass / (a.mass + b.mass);
    const radius = a.radius * b.radius / (a.radius + b.radius);
    const modulus = BALL_YOUNG / (2 * (1 - BALL_POISSON * BALL_POISSON));
    const stiffness = 4 / 3 * modulus * Math.sqrt(radius);
    const loss = Math.log(restitution);
    return {
      stiffness,
      damping: -Math.sqrt(5) * loss / Math.hypot(loss, Math.PI) * Math.sqrt(mass * stiffness),
      reducedMass: mass,
      // How long the pair stays in contact after closing at `speed`.
      duration: (speed) => 2.87 * Math.pow(mass * mass / (radius * modulus * modulus * Math.max(speed, 1e-4)), 0.2),
    };
  }

  Object.assign(Physics, { slateRebound, hertzContact, ballBallFriction, cushionFrame, restingBall, spatialBall, slateFrictionKick });
})(window);
