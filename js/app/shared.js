(function (global) {
  'use strict';

  const { POOL_COLORS, PALLADIUM_COLORS } = global.BilliardsPhysics;

  // What the parts of the app share.  Each file in js/app adds one group of
  // methods to `parts`; main.js assembles them into the CueLabApp class.
  global.CueLab = {
    parts: [],
    $: (selector) => document.querySelector(selector),
    $$: (selector) => [...document.querySelectorAll(selector)],
    BALL_SKINS: {
      tv: { label: 'TV 高清经典', colors: POOL_COLORS, cueColor: '#f0f3eb' },
      palladium: { label: 'Palladium 三叶徽章', colors: PALLADIUM_COLORS, cueColor: '#f2e9d2' },
    },
    // Slow motion trades nothing away: the physics step is BASE_STEP scaled by
    // the playback rate, so every gear costs the same ~1000 steps per real
    // second while the temporal resolution grows as the playback slows — at
    // 1/100 the world integrates on a 10 µs grid and the cushion rubber can be
    // watched compressing frame by frame.
    BASE_STEP: 1 / 1000,
    SLOW_MOTION_RATES: [1, 1 / 4, 1 / 20, 1 / 50, 1 / 100],
    SLOW_MOTION_LABELS: ['1×', '1/4', '1/20', '1/50', '1/100'],
    // How far a stroke of this power draws the stick back, in metres.
    drawback: (power) => 0.035 + 0.16 * power,
  };
})(window);
