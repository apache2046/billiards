(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const Sound = global.BilliardsSound = global.BilliardsSound || {};

  // What each impact sounds like, computed from the impact itself.  Pure
  // functions returning samples in pascals at one metre, or thereabouts for
  // the wooden parts, whose loudness is set by ear against the clicks.
  //
  // Billiard balls do not ring: their lowest mode lies near 17 kHz.  What we
  // hear is "acceleration noise": each ball is thrown from one speed to
  // another within the 0.25-0.6 ms of a Hertz contact and pushes the air
  // aside as it goes.  Koss and Alfredson (1973) showed that a dipole driven
  // by the Hertz force reproduces measured pressure traces.  Harder shots are
  // louder and, because the contact is shorter, brighter; nothing here has to
  // be told so.
  const SOUND_SPEED = 343, AIR = 1.2;

  // Pressure from a rigid sphere of radius a accelerated by the pulse
  // `force(t)` (integral 1 over 0..duration) through dv, heard along its line
  // of motion: a dipole, p = rho a^3 / (r c) * s A / (2 + 2 s' + s'^2) with
  // s' = s a / c, integrated in time.
  function dipole({ dv, duration, radius, rate, tail = 0.0012 }, force) {
    const fine = 8, dt = 1 / (rate * fine), tau = radius / SOUND_SPEED;
    const out = new Float32Array(Math.ceil((duration + tail) * rate));
    const gain = AIR * radius ** 3 / SOUND_SPEED;
    let y = 0, speed = 0, before = 0;
    for (let i = 0; i < out.length * fine; i += 1) {
      const t = (i + 1) * dt, a = t < duration ? dv * force(t / duration) / duration : 0;
      speed += (((a - before) / dt - 2 * y) / (tau * tau) - 2 * speed / tau) * dt;
      y += speed * dt;
      before = a;
      out[Math.floor(i / fine)] += gain * y / fine;
    }
    return out;
  }

  // Hertz force over a contact, and a rounder pulse for leather and rubber.
  const hertz = (x) => 1.7974 * Math.sin(Math.PI * x) ** 1.5;
  const soft = (x) => 2 * Math.sin(Math.PI * x) ** 2;

  // Two balls meeting: equal and opposite dipoles two radii apart.  `facing`
  // is the cosine between their line of centres and the way to the listener.
  function ballClick({ speed, duration, radius = 0.028575, restitution = 0.95, facing = 0.6, rate = 48000 }) {
    const one = dipole({ dv: (1 + restitution) / 2 * speed, duration, radius, rate }, hertz);
    const lag = 2 * radius * clamp(Math.abs(facing), 0.25, 1) / SOUND_SPEED * rate, whole = Math.floor(lag), part = lag - whole;
    const out = new Float32Array(one.length + whole + 1);
    for (let i = 0; i < out.length; i += 1) {
      const late = (one[i - whole] || 0) * (1 - part) + (one[i - whole - 1] || 0) * part;
      out[i] = ((one[i] || 0) - late) * clamp(Math.abs(facing), 0.25, 1);
    }
    return out;
  }

  // Decaying partials struck by a pulse of the given duration: a slow push
  // cannot excite what vibrates faster than it.  modes: [hertz, decay s, level]
  function struck(modes, duration, length, rate) {
    const out = new Float32Array(Math.ceil(length * rate));
    modes.forEach(([frequency, decay, level]) => {
      const x = 2 * frequency * duration, reach = Math.abs(x - 1) < 1e-3 ? Math.PI / 4 : Math.abs(Math.cos(Math.PI * x / 2) / (1 - x * x));
      const w = 2 * Math.PI * frequency / rate, fall = Math.exp(-1 / (decay * rate));
      let envelope = level * Math.max(reach, 0.04 / (1 + x));
      for (let i = 0; i < out.length; i += 1) { out[i] += envelope * Math.sin(w * i); envelope *= fall; }
    });
    return out;
  }

  // Band-limited noise with a soft attack: cloth, leather, a skidding tip.
  function rustle({ low, high, decay, length, level, rate, random }) {
    const out = new Float32Array(Math.ceil(length * rate));
    const a = 1 - Math.exp(-2 * Math.PI * high / rate), b = 1 - Math.exp(-2 * Math.PI * low / rate);
    let first = 0, second = 0, dark = 0;
    for (let i = 0; i < out.length; i += 1) {
      first += a * (random() * 2 - 1 - first); second += a * (first - second); dark += b * (second - dark);
      const t = i / rate;
      out[i] = 1.6 * level * (second - dark) * Math.exp(-t / decay) * (1 - Math.exp(-t / 0.0008));
    }
    return out;
  }

  function mix(...layers) {
    const out = new Float32Array(Math.max(...layers.map(({ samples, delay = 0 }) => delay + samples.length)));
    layers.forEach(({ samples, delay = 0, level = 1 }) => { for (let i = 0; i < samples.length; i += 1) out[delay + i] += samples[i] * level; });
    return out;
  }

  // Leather holds the ball for about a millisecond, so the ball itself only
  // thuds; the "tock" is the stick, ringing along its length (4.6 km/s over
  // 1.45 m: 1.6 kHz) and in its bending modes.
  const TIP_TIME = { soft: 0.00125, medium: 0.00105, hard: 0.00085 };
  const STICK = [[1586, 0.011, 1.0], [3172, 0.006, 0.55], [4760, 0.004, 0.25], [410, 0.022, 0.32], [735, 0.016, 0.38], [1130, 0.012, 0.30]];
  function cueTock({ speed, tip = 'medium', radius = 0.028575, miscue = false, rate = 48000, random = Math.random }) {
    const duration = TIP_TIME[tip] || TIP_TIME.medium, drive = speed ** 1.1;
    const layers = [
      { samples: dipole({ dv: speed, duration, radius, rate }, soft) },
      { samples: struck(STICK, duration * 0.55, 0.06, rate), level: 0.16 * drive },
    ];
    if (miscue) {
      // The tip skids off: a scrape, and far less of the clean note.
      layers[1].level *= 0.5;
      layers.push({ samples: rustle({ low: 700, high: 4200, decay: 0.022, length: 0.12, level: 1, rate, random }), level: 0.9 * drive });
    }
    return mix(...layers);
  }

  // Rubber holds the ball for ten milliseconds or so.  That is far too slow to
  // click; it pushes the rail and slate, and the cloth hisses under the ball.
  const RAIL = [[88, 0.050, 1.0], [142, 0.042, 0.85], [214, 0.032, 0.60], [325, 0.022, 0.42], [505, 0.014, 0.28], [790, 0.008, 0.16]];
  function railThud({ speed, contactTime = 0.010, rate = 48000, random = Math.random }) {
    const duration = clamp(contactTime, 0.002, 0.03), drive = speed ** 1.15;
    return mix(
      { samples: struck(RAIL, duration * 0.4, 0.26, rate), level: 0.28 * drive },
      { samples: rustle({ low: 350, high: 2300, decay: 0.55 * duration, length: 0.05, level: 1, rate, random }), level: 0.14 * drive },
    );
  }

  // A ball going down: a slap against the leather if it arrives with speed;
  // then, a fall later, a soft landing and a knock if others lie there.
  const BOOT = [[72, 0.045, 1.0], [118, 0.036, 0.8], [176, 0.026, 0.5], [262, 0.016, 0.3]];
  function pocketSlap({ speed, rate = 48000, random = Math.random }) {
    const slap = Math.min(speed, 6);
    return mix(
      { samples: struck(BOOT, 0.003, 0.2, rate), level: 0.60 * slap },
      { samples: rustle({ low: 250, high: 1500, decay: 0.012, length: 0.06, level: 1, rate, random }), level: 0.55 * slap },
    );
  }

  function pocketLanding({ crowd = 0, radius = 0.028575, rate = 48000, random = Math.random }) {
    const layers = [
      { samples: struck(BOOT, 0.005, 0.2, rate), level: 0.62 },
      { samples: rustle({ low: 180, high: 900, decay: 0.03, length: 0.12, level: 1, rate, random }), level: 0.55 },
    ];
    for (let i = 0; i < Math.min(crowd, 3); i += 1) {
      const knock = 1.5 - 0.4 * i;
      layers.push({ samples: ballClick({ speed: knock, duration: 0.00036 * knock ** -0.2, radius, facing: 0.5, rate }), delay: Math.round((0.012 + 0.07 * i + 0.03 * random()) * rate), level: 0.8 });
    }
    return mix(...layers);
  }

  // Off the table: phenolic on carpet over a hard floor, twice.
  function floorDrop({ fall = 0.42, rate = 48000, random = Math.random }) {
    const body = [[58, 0.06, 1.0], [97, 0.05, 0.9], [160, 0.03, 0.6], [310, 0.015, 0.3]];
    const land = (delay, level) => [
      { samples: struck(body, 0.0025, 0.3, rate), delay, level: 2.4 * level },
      { samples: rustle({ low: 200, high: 1600, decay: 0.018, length: 0.09, level: 1, rate, random }), delay, level: 1.5 * level },
    ];
    return mix(...land(Math.round(fall * rate), 1), ...land(Math.round((fall + 0.29) * rate), 0.4));
  }

  // The hall: a handful of early reflections (slate and lamp first), then a
  // tail that dies in about half a second, faster at the top.
  function roomImpulse(rate, random, channel = 0) {
    const out = new Float32Array(Math.ceil(0.75 * rate));
    [[0.0021, 0.50], [0.0058, 0.36], [0.0093, 0.27], [0.0147, 0.24], [0.0212, 0.18], [0.0318, 0.13]].forEach(([time, level], i) => {
      out[Math.round((time + 0.0004 * channel * (i + 1)) * rate)] += level * (i % 2 ? -1 : 1);
    });
    let smooth = 0;
    for (let i = Math.round(0.012 * rate); i < out.length; i += 1) {
      const t = i / rate, open = 0.75 * Math.exp(-t / 0.16) + 0.10;
      smooth += open * (random() * 2 - 1 - smooth);
      out[i] += 0.085 * smooth * Math.exp(-6.9 * t / 0.55) * Math.min(1, (t - 0.012) / 0.02);
    }
    return out;
  }

  // Balls rolling on slate through cloth: a quiet low rumble, looped.
  function rollingLoop(rate, random) {
    const out = rustle({ low: 70, high: 420, decay: 1e9, length: 2.2, level: 1, rate, random });
    const fade = Math.round(0.2 * rate), length = out.length - fade;
    // Fold the end over the start so that the loop has no seam.
    for (let i = 0; i < fade; i += 1) { const t = i / fade; out[i] = out[i] * Math.sqrt(t) + out[length + i] * Math.sqrt(1 - t); }
    return out.subarray(0, length);
  }

  Object.assign(Sound, { dipole, ballClick, cueTock, railThud, pocketSlap, pocketLanding, floorDrop, roomImpulse, rollingLoop });
})(window);
