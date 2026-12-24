(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const { CUE_SPECS, TIP_PRESETS, TIP_CURVATURE_RADIUS, slateRebound, slateFrictionKick } = Physics;

  // The cue strike: a rigid off-centre impulse with end-mass squirt, the
  // miscue limit and the slate's reaction to an elevated stick.
  class Stroke {
    cueImpactMetrics(options = {}) {
      const cue = this.getCueBall();
      const R = cue?.radius || this.params.radius;
      const spec = CUE_SPECS[options.cueType] || this.getCueSpec();
      const tipSpec = TIP_PRESETS[options.tipType] || this.getTipSpec();
      let direction = V2.normalize(options.direction || { x: 1, z: 0 });
      // Top professional breaks reach 25–30 mph, 11–13 m/s.
      const speedInput = clamp(options.speed || 1, 0.05, 13);
      const requestedTipX = options.tipX || 0;
      const requestedTipY = options.tipY || 0;
      // The chalked tip grips only while the contact normal stays inside the
      // friction cone: at offset b the normal is tilted by asin(b/R), so the
      // no-slip boundary is b/R = μ/√(1+μ²) — 0.53–0.58 for chalked leather
      // (Cross 2008: μ ≈ 0.577 needed at b/R = 0.5).  Together with the tip
      // shape/separation bounds this puts the miscue limit near the measured
      // "half the radius", instead of the ~0.9R a pure geometry cap allows.
      const frictionContactLimit = tipSpec.friction / Math.sqrt(1 + tipSpec.friction * tipSpec.friction);
      // Those limits live at the CONTACT point b, but tipX/tipY — the UI
      // marker, the presets and the URL params — are AIM units: where the cue
      // axis points on the ball face.  The curved tip lands its contact at
      // b = h·R/(R+ρ), so the aim-unit boundary is the contact limit divided
      // by that compression: ≈ 0.68–0.75 R before the tip skids off, exactly
      // while keeping the reference b/R ≈ 0.5 boundary.  Speed, spin and
      // squirt below all use the contact offsets (contactX/contactY).
      const contactScale = R / (R + TIP_CURVATURE_RADIUS);
      const safeOffset = Math.min(0.88, Math.min(spec.maxOffset, tipSpec.safeOffset, frictionContactLimit) / contactScale);
      let tipX = clamp(requestedTipX, -safeOffset, safeOffset);
      let tipY = clamp(requestedTipY, -safeOffset, safeOffset);
      const offsetMagnitude = Math.hypot(tipX, tipY);
      if (offsetMagnitude > safeOffset) {
        const scale = safeOffset / offsetMagnitude;
        tipX *= scale; tipY *= scale;
      }
      const elevation = clamp(options.elevation || 0, 0, 62) * Math.PI / 180;
      const offset = Math.hypot(tipX, tipY);
      // Where the curved tip actually meets the ball, as a fraction of R.
      const contactX = tipX * contactScale, contactY = tipY * contactScale;
      const contactOffset = offset * contactScale;
      const ballMass = cue?.mass || this.params.mass;
      const cueRestitution = 0.73;
      const transfer = (1 + cueRestitution) * spec.cueMass / (spec.cueMass + ballMass);
      const referenceTransfer = (1 + cueRestitution) * 0.525 / (0.525 + 0.1695);
      // Beyond the chalk-friction envelope the tip skids off: a deterministic
      // miscue keeps prediction honest — most momentum and nearly all
      // controlled spin are lost and the deflection roughly doubles.
      const requestedOffsetEarly = Math.hypot(requestedTipX, requestedTipY);
      const miscue = requestedOffsetEarly > safeOffset + 1e-9;
      // Rigid tip impulse (Alciatore TP A.30): an off-centre hit spends part
      // of the same stroke on spin, so for a given cue speed the ball leaves
      // slower by (1 + m_b/m_s) / (1 + m_b/m_s + 2.5 (b/R)²) — about 0.66 at
      // the miscue limit, where the old 1 - 0.082·offset² kept 0.96 and a
      // maximum-English ball carried more energy than a centre hit.
      const massShare = ballMass / spec.cueMass;
      const offCentre = (1 + massShare) / (1 + massShare + 2.5 * contactOffset * contactOffset);
      let efficiency = transfer / referenceTransfer * spec.powerEfficiency * tipSpec.energyEfficiency * offCentre;
      if (miscue) efficiency *= 0.30;
      const speed = speedInput * efficiency;
      // Rigid-impulse squirt (Cross 2008): the gripping tip must accelerate
      // sideways with the contact point, and the shaft's effective end mass
      // resists that, deflecting the ball opposite to the English:
      //   tan α = (5/2)(b/R)c / (1 + (5/2)c² + M/mₑ),  c = √(1 − (b/R)²).
      // Squirt is nearly speed-independent, matching Dr. Dave's measurements.
      const contactCos = Math.sqrt(Math.max(0.14, 1 - contactOffset * contactOffset));
      const massRatio = ballMass / spec.effectiveEndMass;
      let squirt = -Math.atan(
        (2.5 * contactX * contactCos) / (1 + 2.5 * contactCos * contactCos + massRatio),
      );
      if (miscue) squirt *= 1.8;
      const cs = Math.cos(squirt), ss = Math.sin(squirt);
      direction = { x: direction.x * cs - direction.z * ss, z: direction.x * ss + direction.z * cs };
      // Spin is ω = (5/2)·v·b/R² for the contact offset b, never more: a
      // ball cannot leave a level cue with ωR/v above 2.5·b/R.  Squirt turns
      // the ball away from the English, shortening the side lever arm to
      // R·sin(asin(b/R) − α) (TP B.7), so the practical maximum is ωR/v ≈
      // 1.2 — Dr Dave's measured range, where the old tuning reached 1.44.
      const sideLever = Math.sign(contactX) * Math.sin(Math.max(0, Math.asin(Math.min(1, Math.abs(contactX))) - Math.abs(squirt)));
      const angularScale = 2.5 * speed * (miscue ? 0.25 : 1) * spec.spinEfficiency * tipSpec.spinTransfer / R;
      const sideTorque = sideLever * angularScale;
      // Vertical tip offset always torques about the horizontal side axis, so
      // follow/draw take no cos(elevation) factor; the side-spin axis tilts
      // with the cue, which is what later bends elevated-English shots.
      const omega = {
        x: direction.z * contactY * angularScale + direction.x * sideTorque * Math.sin(elevation),
        y: sideTorque * Math.cos(elevation),
        z: -direction.x * contactY * angularScale + direction.z * sideTorque * Math.sin(elevation),
      };
      // The impulse points forward-and-down along the cue.  The slate stops
      // the downward part and returns some of it as a hop, the legal jump and
      // massé mechanism, and the reason a firm draw stroke leaves the bed.
      const downSpeed = speed * Math.sin(elevation);
      const launchSpeed = slateRebound(downSpeed);
      // That slate reaction is itself a sliding friction contact (TP B.10):
      // an elevated stroke loses some speed and draw at once, and a massé
      // starts to turn before it even leaves the slate.
      const kicked = { x: direction.x * speed * Math.cos(elevation), z: direction.z * speed * Math.cos(elevation) };
      slateFrictionKick(kicked, omega, R, ballMass, cue?.inertia || 0.4 * ballMass * R * R,
        this.params.muSlide, ballMass * (downSpeed + launchSpeed));
      const horizontalSpeed = Math.hypot(kicked.x, kicked.z);
      if (horizontalSpeed > 1e-9) direction = { x: kicked.x / horizontalSpeed, z: kicked.z / horizontalSpeed };
      const miscueMargin = safeOffset - requestedOffsetEarly;
      const aimAllowancePerMetre = Math.tan(Math.abs(squirt));
      return {
        spec, tipSpec, direction, speed, speedInput, horizontalSpeed, launchSpeed, tipX, tipY,
        elevation, squirt, omega, miscue,
        safeOffset, frictionContactLimit, miscueMargin, aimAllowancePerMetre,
      };
    }

    strike(options) {
      const cue = this.getCueBall();
      if (!cue || cue.pocketed || this.isMoving()) return false;
      this.collisionCooldown.clear();
      for (const ball of this.balls) {
        ball.railTravel = null;
        ball.leaning = null;
        // A ball resting against a cushion has not been "driven to" it until
        // it leaves and comes back; its contacts with it are marked frozen.
        const touching = ball.pocketed ? [] : this.railsTouching(ball, 0.0005);
        ball.frozenRails = touching.length ? touching : null;
      }
      const impact = this.cueImpactMetrics(options);
      cue.vel.x = impact.direction.x * impact.horizontalSpeed;
      cue.vel.z = impact.direction.z * impact.horizontalSpeed;
      cue.velY = impact.launchSpeed;
      cue.posY = 0;
      cue.omega.x += impact.omega.x;
      cue.omega.y += impact.omega.y;
      cue.omega.z += impact.omega.z;
      // Elevation tilts the side-spin axis in cueImpactMetrics.  The normal
      // cloth-slip solver then produces swerve directly, so no scripted curve
      // force is needed for ordinary elevated-English shots.
      cue.state = 'sliding';
      cue.lastSpeed = impact.horizontalSpeed;
      this.inShot = true;
      this.shotTime = 0;
      this.lastCueMetrics = {
        ...impact, spec: { ...impact.spec }, tipSpec: { ...impact.tipSpec },
        omega: { ...impact.omega }, direction: { ...impact.direction },
      };
      this.emit({
        type: 'cue', ballId: cue.id, position: { ...cue.pos }, speed: impact.horizontalSpeed,
        tipX: impact.tipX, tipY: impact.tipY, elevation: impact.elevation, miscue: impact.miscue,
        cueType: impact.spec.id, tipType: impact.tipSpec.id, squirt: impact.squirt,
      });
      return true;
    }
  }

  Physics.worldParts.push(Stroke);
})(window);
