(function (global) {
  'use strict';

  const Physics = global.BilliardsPhysics = global.BilliardsPhysics || {};

  // Everything that describes a material or a piece of equipment lives here,
  // in SI units.  The solvers read these numbers; none of them define any.
  const G = 9.81;
  const POCKET_STEP = 1 / 10000;

  // Baseline values are aligned with Pooltool's generic pool-ball parameters.
  // See README for papers and exact sources. Units are SI throughout this file.
  // Cushion rubber: frictionCushion is the ball/cloth-covered-nose Coulomb
  // coefficient; cushionHysteresis (χ, s/m) is the Hunt-Crossley loss that
  // grows with impact speed, and cushionViscosity (N·s/m) the cloth/rubber
  // viscous loss that dominates soft and glancing contacts.  Pool is fitted to
  // Dr Dave & Bob Jewett's measured slow rolling-ball rebound angles (TP B.11)
  // and the rolling-in rail COR ≈ 0.7 of TP B.6 / HSV B.15; snooker to
  // Mathavan et al.'s high-speed-video rebound speeds for a rolling ball
  // driven straight in (AJP 2009: ≈0.9 at 0.5–1.5 m/s falling to ≈0.83 at
  // 3.5 m/s) with their fitted μw = 0.14 (IMechE 2010).  Chinese tables use snooker-type steel-block cushions, so
  // they take the snooker losses (scaled to the heavier ball) with pool-ball
  // cloth friction; no direct measurement of a Chinese cushion exists.
  const POOL_PARAMS = Object.freeze({
    radius: 0.028575,
    mass: 0.170097,
    muSlide: 0.20,
    muRoll: 0.010,
    muSpin: 0.0127,
    restitutionBall: 0.95,
    frictionCushion: 0.20,
    cushionHysteresis: 0.049,
    cushionViscosity: 40,
  });

  const CHINESE_PARAMS = Object.freeze({
    radius: 0.028575,
    mass: 0.1695,
    muSlide: 0.205,
    muRoll: 0.0095,
    muSpin: 0.0127,
    restitutionBall: 0.95,
    frictionCushion: 0.20,
    cushionHysteresis: 0.055,
    cushionViscosity: 8.5,
  });

  const SNOOKER_PARAMS = Object.freeze({
    radius: 0.02619375,
    mass: 0.140,
    muSlide: 0.20,
    muRoll: 0.008,
    muSpin: 0.0115,
    restitutionBall: 0.94,
    frictionCushion: 0.14,
    cushionHysteresis: 0.055,
    cushionViscosity: 7,
  });

  // Cast phenolic resin.  With these constants Hertz's theory gives contacts of
  // 310 µs at 3 m/s and 250 µs at 9 m/s, against the 250–300 µs measured for
  // pool balls (Dr Dave's contact-time FAQ, citing Sorokin).
  const BALL_YOUNG = 5.84e9;     // Pa
  const BALL_POISSON = 0.34;
  // Sub-step while several balls are pressed together: about 60 steps per
  // contact, which holds the restitution of a pair to 0.1 %.
  const CLUSTER_STEP = 4e-6;     // s

  // Tip diameter and effective front-end mass are kept separate: tip size changes
  // usable contact geometry, while front-end mass is the dominant squirt control.
  // maxOffset is the tip-separation bound of TP A-30 (x/R ≈ 0.45–0.55, tighter
  // for the heavier cue); the chalk-friction cone usually binds first.
  const CUE_SPECS = Object.freeze({
    small: Object.freeze({
      id: 'small', label: '小头杆', detail: '中式低偏移木前节', tipDiameter: 0.010, shaftRadius: 0.0061,
      cueMass: 0.515, effectiveEndMass: 0.0052, spinEfficiency: 0.98,
      maxOffset: 0.54, powerEfficiency: 0.985,
    }),
    large: Object.freeze({
      id: 'large', label: '大头杆', detail: '美式大头枫木前节', tipDiameter: 0.0125, shaftRadius: 0.0073,
      cueMass: 0.535, effectiveEndMass: 0.0064, spinEfficiency: 0.96,
      maxOffset: 0.52, powerEfficiency: 1.0,
    }),
  });

  // Rubber-nose compliance: F = k·δ^{3/2}·(1 + χ·δ̇) + c·δ̇ (Hunt-Crossley
  // plus a viscous term; χ and c are per-table parameters above).  The
  // stiffness sets the ~1–2 ms contact and millimetre-scale compression.
  // Hunt-Crossley alone returns nearly all energy at low speed (e → 1),
  // which made soft and glancing contacts — jaw rattles, slow kicks — far
  // bouncier than measured; the viscous term keeps them lossy.
  const CUSHION_STIFFNESS = 1.5e7;   // N·m^-1.5
  // Contact sub-grid ceiling; the effective grid is min(this, dt), so the
  // refined steps used in slow motion sharpen the contact integration too.
  const CUSHION_SUBSTEP = 1 / 14400;

  // Ball–slate restitution for hops, jump landings and elevated strokes
  // (Dr Dave TP B.10 uses 0.6; his measured range is 0.5–0.7).  Below about
  // CLOTH_CUSHIONING the cloth, not the slate, stops the ball and returns
  // less and less of the landing: hops die away instead of ending at a
  // threshold.  Rebounds under HOP_FLOOR (20 µm high) are treated as rest.
  const SLATE_RESTITUTION = 0.6;
  const CLOTH_CUSHIONING = 0.15; // m/s, a modelling choice: no data below 0.4 m/s
  const HOP_FLOOR = 0.02;        // m/s

  // Tip curvature radius (nickel-dome leather, ~10 mm).  The tip is a curved
  // surface: a cue axis aimed at offset h on the ball face lands its contact
  // point at only b = h·R/(R+ρ), and the miscue limit is a property of b.
  const TIP_CURVATURE_RADIUS = 0.0102;

  // safeOffset is the tip-shape/hold bound; combined with the chalk-friction
  // cone it puts the miscue limit at b/R ≈ 0.50–0.54, matching Dr Dave's
  // measured "about half the radius" boundary (robust across chalk brands).
  const TIP_PRESETS = Object.freeze({
    soft: Object.freeze({
      id: 'soft', label: '软皮头', friction: 0.72,
      energyEfficiency: 0.982, spinTransfer: 1.015, safeOffset: 0.55,
    }),
    medium: Object.freeze({
      id: 'medium', label: '中等皮头', friction: 0.68,
      energyEfficiency: 0.990, spinTransfer: 1.0, safeOffset: 0.53,
    }),
    hard: Object.freeze({
      id: 'hard', label: '硬皮头', friction: 0.63,
      energyEfficiency: 0.996, spinTransfer: 0.975, safeOffset: 0.50,
    }),
  });

  const POOL_COLORS = {
    1: '#edc83d', 2: '#2c69ce', 3: '#d54842', 4: '#7a4da5',
    5: '#ed812d', 6: '#278459', 7: '#873b38', 8: '#141817',
    9: '#edc83d', 10: '#2c69ce', 11: '#d54842', 12: '#7a4da5',
    13: '#ed812d', 14: '#278459', 15: '#873b38',
  };

  // Dynaspheres Palladium-inspired palette, sampled from the manufacturer's
  // product photography: golden amber, azure, lavender, vermilion, spruce
  // teal and caramel brown on warm ivory resin.
  const PALLADIUM_COLORS = {
    1: '#f2ae2c', 2: '#1263a6', 3: '#df3339', 4: '#8a5b94',
    5: '#e0522b', 6: '#0e5a4a', 7: '#7c3a1b', 8: '#131114',
    9: '#f2ae2c', 10: '#1263a6', 11: '#df3339', 12: '#8a5b94',
    13: '#e0522b', 14: '#0e5a4a', 15: '#7c3a1b',
  };

  const SNOOKER_COLORS = {
    red: '#bd2f35', yellow: '#e3c83a', green: '#28744d', brown: '#6e3828',
    blue: '#2867a3', pink: '#e5a0ad', black: '#171b1a', cue: '#f2f4ec',
  };

  Object.assign(Physics, {
    G, POCKET_STEP, POOL_PARAMS, CHINESE_PARAMS, SNOOKER_PARAMS, CUE_SPECS, TIP_PRESETS, TIP_CURVATURE_RADIUS,
    CUSHION_STIFFNESS, CUSHION_SUBSTEP, SLATE_RESTITUTION, CLOTH_CUSHIONING, HOP_FLOOR,
    BALL_YOUNG, BALL_POISSON, CLUSTER_STEP,
    POOL_COLORS, PALLADIUM_COLORS, SNOOKER_COLORS,
    // Method groups installed on PhysicsWorld by world.js.
    worldParts: [],
  });
})(window);
