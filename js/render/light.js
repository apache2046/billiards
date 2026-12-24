(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { UniformBlock } = Render;

  // Everything is lit by the one fixture a professional table has: a canopy of
  // diffuser panels hung about a metre above the bed.  Its irradiance is that
  // of an area light, balls and stick shade it with true penumbrae, and glossy
  // surfaces mirror the panels, the cloth and the neighbouring balls.  Light is
  // linear throughout; 1.0 is what a white card at the bed's centre returns.

  const MAX_BALLS = 24;
  const FLOOR = -0.84;
  const HALL = [0.0042, 0.0050, 0.0058];

  // What every program can see: constant over a frame.
  const FRAME = [
    ['uViewProjection', 'mat4'],
    ['uCamera', 'vec4'],              // xyz: eye
    ['uBed', 'vec4'],                 // half length, half width, rail width, rail height
    ['uPocket', 'vec4', 6],           // centre x z, radius along and across its axis
    ['uPocketAxis', 'vec4', 6],       // outward x z
    ['uLamp', 'vec4'],                // height, radiance, normalisation, panels
    ['uLampOutline', 'vec4'],         // min x z, max x z
    ['uLampPanel', 'vec4', 4],
    ['uLampSpread', 'vec4'],          // optics towards the ends and the sides
    ['uHallLamp', 'vec4', 4],
    ['uHall', 'vec4'],                // the dark room
    ['uCloth', 'vec4'],               // albedo
    ['uWood', 'vec4'],
    ['uCarpet', 'vec4'],
    ['uGrid', 'vec4'],                // occluder grid: origin x z, cells per metre
    ['uCount', 'vec4'],               // balls, slot of the cue ball, how fast pockets darken
    ['uBall', 'vec4', MAX_BALLS],     // centre, radius
    ['uBallBody', 'vec4', MAX_BALLS], // colour; sine of the stripe edge's latitude, < 0 for caps
    ['uBallBand', 'vec4', MAX_BALLS], // ivory; layer of its marks, -1 for none
    ['uBallTurn', 'vec4', MAX_BALLS], // orientation quaternion
    ['uCueInk', 'vec4'],              // colour of the cue ball's marks
    ['uCueAxis', 'vec4', 6],          // where they sit
    ['uCueTip', 'vec4'],              // stick: tip centre and radius
    ['uCueButt', 'vec4'],
    ['uMarkLine', 'vec4'],            // head string or baulk line: x, half length, half width, strength
    ['uMarkArc', 'vec4'],             // the D: centre x, radius, half width, strength
    ['uMarkSpot', 'vec4', 7],         // x, z, radius, strength
  ];

  const PRELUDE = `
    precision highp float;
    precision highp int;
    precision highp sampler2D;
    precision highp sampler2DArray;
    precision highp usampler2D;
    ${UniformBlock.source('Frame', FRAME)}
    const float PI = 3.14159265;
    const float FLOOR = ${FLOOR.toFixed(3)};
  `;

  const LIGHT = `
    uniform highp usampler2D uOccluders;
    uniform highp sampler2DArray uMarks;
    const uint CUE_BIT = 0x80000000u;

    // ---- The canopy as an area light

    // theta * normalize(cross(a, b)) / 2pi for the arc between unit vectors
    // a, b (the fitted form of Heitz et al. 2016, stable near 0 and pi).
    vec3 edgeIntegral(vec3 a, vec3 b) {
      float x = dot(a, b), y = abs(x);
      float v = (0.8543985 + (0.4965155 + 0.0145206 * y) * y) / (3.4175940 + (4.1616724 + y) * y);
      float thetaOverSin = x > 0.0 ? v : 0.5 * inversesqrt(max(1.0 - x * x, 1e-7)) - v;
      return cross(a, b) * thetaOverSin;
    }

    // Form factor of a horizontal rectangle h above p, facing down, for the
    // normal n: Lambert's polygon formula with the sphere fit of Hill and
    // Heitz (2016) for the part below the horizon.
    float rectangle(vec4 r, float h, vec3 p, vec3 n) {
      if (h <= 0.001) return 0.0;
      vec3 a = normalize(vec3(r.x - p.x, h, r.y - p.z)), b = normalize(vec3(r.z - p.x, h, r.y - p.z));
      vec3 c = normalize(vec3(r.z - p.x, h, r.w - p.z)), d = normalize(vec3(r.x - p.x, h, r.w - p.z));
      vec3 f = -(edgeIntegral(a, b) + edgeIntegral(b, c) + edgeIntegral(c, d) + edgeIntegral(d, a));
      float len = length(f);
      return max((len * len + dot(f, n)) / (len + 1.0), 0.0);
    }

    // On and above the table.  uLampSpread stands in for the fixture optics
    // that throw extra light out to the rails and corners.
    float canopy(vec3 p, vec3 n) {
      vec2 q = clamp(p.xz / uBed.xy, -1.2, 1.2);
      vec2 optics = 1.0 + uLampSpread.xy * q * q;
      return rectangle(uLampOutline, uLamp.x - p.y, p, n) * uLamp.z * optics.x * optics.y;
    }

    // Below the rails the table itself hides the part of the canopy that
    // projects onto its outline.  Exact for a slab, so the table's shadow on
    // the floor has its true penumbra.
    float canopyPastTable(vec3 p, vec3 n) {
      vec2 outer = uBed.xy + uBed.z;
      float s = (uLamp.x - p.y) / max(uBed.w - p.y, 1e-3);
      vec4 hidden = vec4(max(p.xz + (-outer - p.xz) * s, uLampOutline.xy), min(p.xz + (outer - p.xz) * s, uLampOutline.zw));
      float light = rectangle(uLampOutline, uLamp.x - p.y, p, n);
      if (all(lessThan(hidden.xy, hidden.zw))) light -= rectangle(hidden, uLamp.x - p.y, p, n);
      return max(light, 0.0) * uLamp.z;
    }

    // ---- What the room adds

    // 1 where the ray from p towards d clears the table's body, 0 where it
    // runs into it.  Only parts below the apron can be shut in.
    float clearsTable(vec3 p, vec3 d) {
      if (p.y > -0.217) return 1.0;
      vec2 outer = uBed.xy + uBed.z, slope = vec2(abs(d.x) < 1e-4 ? 1e-4 : d.x, abs(d.z) < 1e-4 ? 1e-4 : d.z);
      vec2 a = (-outer - p.xz) / slope, b = (outer - p.xz) / slope;
      vec2 near_ = min(a, b), far_ = max(a, b);
      float enter = max(max(near_.x, near_.y), 0.0), leave = min(far_.x, far_.y);
      if (leave <= enter) return 1.0;
      float low = p.y + d.y * enter, high = p.y + d.y * leave;
      return 1.0 - smoothstep(-0.30, -0.217, max(low, high)) * (1.0 - smoothstep(0.0, 0.08, min(low, high)));
    }

    // The hall's own lights, as irradiance: canopies over the neighbouring
    // tables and a dim general glow.  They hardly touch the bed but are all
    // that the cabinet and legs are seen by.
    vec3 hallLight(vec3 p, vec3 n) {
#ifndef HDR
      // Software renderers get one fixed direction instead of four lamps.
      float room = p.y > -0.217 ? 1.0 : 0.6;
      return vec3(0.044, 0.045, 0.048) * room + vec3(0.17, 0.16, 0.146) * max(dot(n, vec3(0.20, 0.28, 0.94)) * 0.85 + 0.15, 0.0) * room * step(p.y, 0.03);
#endif
      float sum = 0.0;
      for (int i = 0; i < 4; i++) {
        vec4 r = uHallLamp[i];
        vec3 to = vec3(0.5 * (r.x + r.z), uLamp.x, 0.5 * (r.y + r.w)) - p;
        float d2 = dot(to, to);
        vec3 l = to * inversesqrt(d2);
        sum += max(dot(n, l) + 0.15, 0.0) * max(l.y, 0.0) / d2 * (r.z - r.x) * (r.w - r.y) * clearsTable(p, l);
      }
      float deep = mix(0.55, 1.0, smoothstep(-0.30, -0.217, p.y));
      return vec3(1.0, 0.94, 0.86) * (sum * uLamp.y * 1.25 / PI) + vec3(0.046, 0.048, 0.052) * (0.8 + 0.2 * n.y) * deep;
    }

    // The room beyond, as the camera sees it: darkest overhead.
    vec3 hallRadiance(vec3 r) { return uHall.rgb * (0.55 + 1.25 * exp(-9.0 * r.y * r.y)); }

    // And as polished metal and lacquer pick it up: the same room with its
    // wall lights, softly out of focus.
    vec3 hallMirrored(vec3 r) {
      vec2 lobes = vec2(dot(r, vec3(0.80, 0.22, 0.56)), dot(r, vec3(-0.56, 0.22, 0.80)));
      lobes = pow(abs(lobes), vec2(18.0)) * smoothstep(-0.05, 0.12, r.y);
      return hallRadiance(r) + vec3(0.85, 0.72, 0.55) * (lobes.x + lobes.y) * 0.8;
    }

    // ---- Balls and stick between the canopy and p

    // Solid angle shared by two spherical caps with angular radii r1, r2 and
    // centre separation d: exact when one holds the other, a smoothstep
    // between (Oat and Sander 2007).
    float capOverlap(float r1, float r2, float d) {
      float lo = min(r1, r2), hi = max(r1, r2);
      if (d >= r1 + r2) return 0.0;
      float full = 2.0 * PI * (1.0 - cos(lo));
      if (d <= hi - lo) return full;
      return full * smoothstep(0.0, 1.0, 1.0 - (d - hi + lo) / (2.0 * lo));
    }

    // Area of a cap (angular radius beta, flattened to a disc) covered by a
    // band of half-width w whose centre line passes at distance s: the stick
    // is long enough to cross a whole panel, so it hides a strip, not a disc.
    float capStripOverlap(float beta, float s, float w) {
      float a = max(-beta, s - w), b = min(beta, s + w);
      if (a >= b) return 0.0;
      float b2 = beta * beta;
      float fa = a * sqrt(max(b2 - a * a, 0.0)) + b2 * asin(clamp(a / beta, -1.0, 1.0));
      float fb = b * sqrt(max(b2 - b * b, 0.0)) + b2 * asin(clamp(b / beta, -1.0, 1.0));
      return fb - fa;
    }

    // Which occluders can shade p at all: bit i for ball i, the top bit for
    // the stick.  Most of the cloth has none, and one fetch replaces a loop.
    uint occludersAt(vec3 p) {
      ivec2 cell = ivec2(floor((p.xz - uGrid.xy) * uGrid.z));
      return texelFetch(uOccluders, clamp(cell, ivec2(0), textureSize(uOccluders, 0) - 1), 0).r;
    }

    bool marked(uint mask, int i) { return (mask & (1u << uint(i))) != 0u; }

    // A ball can only shade p if it sits within the canopy's lowest ray slope
    // (about 1 : 2.6) of p.
    bool ballShades(vec3 p, vec4 ball) {
      vec3 d = ball.xyz - p;
      float reach = (d.y + ball.w) * 2.6 + ball.w;
      return d.y >= -ball.w && dot(d.xz, d.xz) <= reach * reach;
    }

    bool cueShades(vec3 p) {
      if (uCueButt.w <= 0.0) return false;
      vec2 a = uCueTip.xz - p.xz, ab = uCueButt.xz - uCueTip.xz;
      float t = clamp(-dot(a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
      float top = max(uCueTip.y, uCueButt.y) - p.y + uCueButt.w;
      return top > 0.0 && length(a + ab * t) <= top * 2.6 + uCueButt.w;
    }

    // Share of the canopy's light that reaches p.  Each panel is one cap of
    // sky; an occluder removes the part its own silhouette covers, so a ball
    // gets a true umbra at its contact point and a penumbra stretched along
    // the table, the way a long canopy draws it.
    float canopyVisibility(vec3 p, vec3 n, int skip, uint mask) {
      vec3 dirs[4];
      vec4 radii, solids, weights, blocked = vec4(0.0);
      int panels = int(uLamp.w);
      float total = 0.0;
      for (int g = 0; g < panels; g++) {
        vec4 r = uLampPanel[g];
        vec3 to = vec3(0.5 * (r.x + r.z) - p.x, uLamp.x - p.y, 0.5 * (r.y + r.w) - p.z);
        float dist = length(to);
        dirs[g] = to / dist;
        solids[g] = clamp((r.z - r.x) * (r.w - r.y) * dirs[g].y / (dist * dist), 1e-6, 2.0 * PI);
        radii[g] = acos(1.0 - solids[g] / (2.0 * PI));
        weights[g] = solids[g] * max(dot(n, dirs[g]), 0.0);
        total += weights[g];
      }
      if (total <= 0.0) return 1.0;
      for (int i = 0; i < int(uCount.x); i++) {
        vec4 ball = uBall[i];
        if (i == skip || !marked(mask, i) || !ballShades(p, ball)) continue;
        vec3 d = ball.xyz - p;
        float dist = length(d), radius = asin(min(ball.w / dist, 1.0));
        for (int g = 0; g < panels; g++) blocked[g] += capOverlap(radius, radii[g], acos(clamp(dot(d / dist, dirs[g]), -1.0, 1.0)));
      }
      if ((mask & CUE_BIT) != 0u && cueShades(p)) {
        // Where the stick crosses a panel's ray it hides a band of that
        // panel's cap; its two ends uncover the cap again from one side.
        vec3 ab = uCueButt.xyz - uCueTip.xyz, ao = uCueTip.xyz - p;
        for (int g = 0; g < panels; g++) {
          float abd = dot(ab, dirs[g]), across2 = max(dot(ab, ab) - abd * abd, 1e-9);
          float t = (abd * dot(ao, dirs[g]) - dot(ao, ab)) / across2, s = clamp(t, 0.0, 1.0);
          float along = dot(ao + ab * s, dirs[g]);
          if (along <= 0.0) continue;
          vec3 off = ao + ab * t;
          float aside = length(off - dirs[g] * dot(off, dirs[g])), dist = length(vec2(along, aside));
          float reach = sqrt(across2) / (along * radii[g]);
          float ends = smoothstep(-1.0, 1.0, t * reach) * smoothstep(-1.0, 1.0, (1.0 - t) * reach);
          blocked[g] += ends * capStripOverlap(radii[g], atan(aside, along), asin(min(mix(uCueTip.w, uCueButt.w, s) / dist, 1.0)));
        }
      }
      float lit = 0.0;
      for (int g = 0; g < panels; g++) lit += weights[g] * (1.0 - min(blocked[g] / solids[g], 1.0));
      return lit / total;
    }

    float shadowed(vec3 p, vec3 n, int skip) {
      uint mask = occludersAt(p);
      if (skip >= 0) mask &= ~(1u << uint(skip));
      return mask == 0u ? 1.0 : canopyVisibility(p, n, skip, mask);
    }

    // The same with the canopy as a single cap: enough for the cloth as a
    // ball's mirror shows it.
    float roughlyShadowed(vec3 p) {
      uint mask = occludersAt(p) & ~CUE_BIT;
      if (mask == 0u) return 1.0;
      vec4 r = uLampOutline;
      vec3 to = vec3(0.5 * (r.x + r.z) - p.x, uLamp.x - p.y, 0.5 * (r.y + r.w) - p.z);
      float dist = length(to), solid = clamp((r.z - r.x) * (r.w - r.y) * to.y / (dist * dist * dist), 1e-6, 2.0 * PI);
      float radius = acos(1.0 - solid / (2.0 * PI)), blocked = 0.0;
      for (int i = 0; i < int(uCount.x); i++) {
        vec4 ball = uBall[i];
        if (!marked(mask, i) || !ballShades(p, ball)) continue;
        vec3 d = ball.xyz - p;
        float reach = length(d);
        blocked += capOverlap(asin(min(ball.w / reach, 1.0)), radius, acos(clamp(dot(d / reach, to / dist), -1.0, 1.0)));
      }
      return 1.0 - min(blocked / solid, 1.0);
    }

    // Cosine-weighted share of the surroundings the nearby balls hide
    // (analytic sphere occlusion): dark creases between touching balls.
    float ballOcclusion(vec3 p, vec3 n, int skip, uint mask) {
      float hidden = 0.0;
      if (mask != 0u) for (int i = 0; i < int(uCount.x); i++) {
        if (i == skip || !marked(mask, i)) continue;
        vec4 ball = uBall[i];
        vec3 d = ball.xyz - p;
        float l2 = dot(d, d);
        if (l2 < 36.0 * ball.w * ball.w) hidden += max(dot(n, d), 0.0) * inversesqrt(l2) * ball.w * ball.w / l2;
      }
      return clamp(1.0 - hidden, 0.0, 1.0);
    }

    // ---- Mirrors

    float boxCover(vec2 q, vec2 w, vec4 r) {
      vec2 o = clamp((min(q + w, r.zw) - max(q - w, r.xy)) / (2.0 * w), 0.0, 1.0);
      return o.x * o.y;
    }

    // The canopy panels, box-filtered over the half-width w the reflected
    // cone covers on the panel plane.
    float panels(vec2 q, vec2 w) {
      float cover = 0.0;
      for (int i = 0; i < int(uLamp.w); i++) cover += boxCover(q, w, uLampPanel[i]);
      return clamp(cover, 0.0, 1.0);
    }

    float hallPanels(vec2 q, vec2 w) {
      float cover = 0.0;
      for (int i = 0; i < 4; i++) cover += boxCover(q, w, uHallLamp[i]);
      return clamp(cover, 0.0, 1.0);
    }

    vec2 onLampPlane(vec3 p, vec3 r) { return p.xz + r.xz * ((uLamp.x - p.y) / max(r.y, 0.04)); }

    // What a glossy surface sees along r.  pixel: half-width of the screen
    // pixel's own cone on the lamp plane; blur: how much its roughness widens
    // that cone per metre.
    vec3 surroundings(vec3 p, vec3 r, vec2 pixel, float blur) {
      vec3 hall = hallMirrored(r);
      if (r.y > 0.0) {
        if (p.y > uLamp.x - 0.02) return hall;   // the fixture's own housing
        float reach = min((uLamp.x - p.y) / max(r.y, 0.04), 6.0);
        vec2 q = onLampPlane(p, r), w = pixel + 0.004 + blur * reach;
        float open = clearsTable(p, r), own = p.y < -0.217 ? 0.0 : panels(q, w);
        return mix(hall * open, vec3(uLamp.y), clamp(own + 0.45 * hallPanels(q, w) * open, 0.0, 1.0));
      }
      r.y = min(r.y, -0.002);
      if (p.y > 0.0) {
        vec2 q = p.xz - r.xz * (p.y / r.y);
        if (all(lessThan(abs(q), uBed.xy))) return uCloth.rgb * 0.9;
      }
      vec3 q = vec3(p.x - r.x * (p.y - FLOOR) / r.y, FLOOR, p.z - r.z * (p.y - FLOOR) / r.y);
      float light = canopyPastTable(q, vec3(0.0, 1.0, 0.0));
      return mix(uCarpet.rgb * (light + 0.05), hall, smoothstep(2.0, 6.0, length(q.xz - p.xz)));
    }

    // ---- Paint on the balls

    // v turned from the world into the ball's own frame.
    vec3 intoBall(vec4 q, vec3 v) {
      vec3 t = 2.0 * cross(-q.xyz, v);
      return v + q.w * t + cross(-q.xyz, t);
    }

    // Albedo of ball i in its own direction d.  Stripe edges are computed, so
    // they stay sharp at any size; numbers and badges are ink and ivory masks
    // laid on around their own centre, free of any map's polar stretch.
    vec3 ballPaint(int i, vec3 d, vec3 ddx, vec3 ddy) {
      vec4 body = uBallBody[i], band = uBallBand[i];
      vec3 colour = body.rgb;
      if (body.w != 0.0) {
        float width = max(length(vec2(ddx.y, ddy.y)), 1e-5);
        float outside = smoothstep(-0.7, 0.7, (abs(d.y) - abs(body.w)) / width);
        colour = mix(body.rgb, band.rgb, body.w > 0.0 ? outside : 1.0 - outside);
      }
      if (band.w < 0.0) return colour;
      bool cue = i == int(uCount.y);
      vec3 axis = vec3(0.0, 0.0, d.z < 0.0 ? -1.0 : 1.0), up = vec3(0.0, 1.0, 0.0);
      if (cue) {
        float best = -2.0;
        for (int k = 0; k < 6; k++) { float c = dot(uCueAxis[k].xyz, d); if (c > best) { best = c; axis = uCueAxis[k].xyz; } }
        up = normalize(cross(axis, abs(axis.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : cross(vec3(0.0, 1.0, 0.0), axis)));
      }
      float half_ = cue ? ${(12 * Math.PI / 180).toFixed(5)} : ${(48 * Math.PI / 180).toFixed(5)};
      float angle = acos(clamp(dot(d, axis), -1.0, 1.0));
      if (angle >= half_) return colour;
      vec3 right = cross(up, axis);
      float scale = 0.5 / half_ * (angle > 1e-4 ? angle / sin(angle) : 1.0);
      vec2 uv = 0.5 + scale * vec2(dot(d, right), dot(d, up));
      vec2 gx = scale * vec2(dot(ddx, right), dot(ddx, up)), gy = scale * vec2(dot(ddy, right), dot(ddy, up));
      vec2 mark = textureGrad(uMarks, vec3(uv, band.w), gx, gy).rg;
      colour = mix(colour, band.rgb, mark.g);
      return mix(colour, cue ? uCueInk.rgb : vec3(0.011, 0.010, 0.012), mark.r);
    }

    // A polished ball's mirror: the other balls with their own paint and
    // highlights, the cushions, the shadowed cloth, the canopy, the hall.
    vec3 ballMirror(vec3 p, vec3 r, vec2 pixel, int self) {
      float nearest = 1e6;
      int hit = -1;
      for (int i = 0; i < int(uCount.x); i++) {
        if (i == self) continue;
        vec4 ball = uBall[i];
        vec3 oc = p - ball.xyz;
        float b = dot(oc, r), h = b * b - dot(oc, oc) + ball.w * ball.w;
        if (h < 0.0) continue;
        float t = -b - sqrt(h);
        if (t > 0.0 && t < nearest) { nearest = t; hit = i; }
      }
      if (hit >= 0) {
        vec3 q = p + r * nearest, n = (q - uBall[hit].xyz) / uBall[hit].w, again = reflect(r, n);
        float blur = 0.03 + 2.0 * (pixel.x + pixel.y);
        vec3 paint = ballPaint(hit, intoBall(uBallTurn[hit], n), vec3(blur, blur, 0.0), vec3(0.0, blur, blur));
        vec3 light = vec3(canopy(q, n)) + uCloth.rgb * clamp(0.5 - 0.5 * n.y, 0.0, 1.0) * 0.6 + 0.03;
        float shine = again.y > 0.0 ? panels(onLampPlane(q, again), vec2(0.05)) * uLamp.y * 0.05 : 0.0;
        return paint * light + shine;
      }
      if (p.y < -0.02 && r.y < 0.35) return uCloth.rgb * 0.05;   // down in a pocket
      if (r.y > 0.0) {
        vec2 q = onLampPlane(p, r), w = pixel + 0.008;
        vec3 sky = mix(hallRadiance(r), vec3(uLamp.y * 0.35), hallPanels(q, w));
        sky = mix(sky, vec3(uLamp.y), panels(q, w));
        // Low rays still meet the cushions and the rail behind them.
        vec2 wall = (sign(r.xz) * uBed.xy - p.xz) / (r.xz + sign(r.xz) * 1e-6);
        float y = p.y + r.y * min(abs(wall.x), abs(wall.y));
        if (y < 0.041) return uCloth.rgb * 0.5;
        return y < uBed.w ? uWood.rgb * 0.7 : sky;
      }
      vec2 q = p.xz - r.xz * (p.y / r.y);
      if (all(lessThan(abs(q), uBed.xy))) {
        vec3 bed = vec3(q.x, 0.0, q.y);
        return uCloth.rgb * (canopy(bed, vec3(0.0, 1.0, 0.0)) * roughlyShadowed(bed) + 0.03);
      }
      return uCloth.rgb * 0.3;
    }
  `;

  // The canopy itself: as in current Chinese clubs its underside is a row of
  // large diffuser panels split by dark cross bars, hung about a metre above
  // the bed (WPA: no lower than 40 in for a fixture the referee can swing
  // aside) and close to the table's length.
  function lampRig(table) {
    const snooker = table.style === 'snooker', count = snooker ? 4 : 3, bar = 0.07, height = 1.0;
    const panelX = snooker ? 0.84 : 0.78, panelZ = snooker ? 1.10 : 0.90, span = count * panelX + (count - 1) * bar;
    const outline = [-span / 2, -panelZ / 2, span / 2, panelZ / 2];
    const panels = Array.from({ length: count }, (_, i) => {
      const x0 = -span / 2 + i * (panelX + bar);
      return [x0, -panelZ / 2, x0 + panelX, panelZ / 2];
    });
    // Neighbouring tables: one to each side and one beyond each end.
    const aside = table.height + 1.9, beyond = table.width + 2.1;
    const hall = [[0, aside], [0, -aside], [beyond, 0], [-beyond, 0]].map(([dx, dz]) => [outline[0] + dx, outline[1] + dz, outline[2] + dx, outline[3] + dz]);
    return { height, outline, panels, hall, radiance: 5, norm: 1 / rectangleFormFactor(outline, height), spread: snooker ? [0.55, 0.7] : [0.5, 0.4] };
  }

  // Form factor from the bed's centre, normal up, to a horizontal rectangle
  // `height` above it (Lambert's polygon formula).
  function rectangleFormFactor([x0, z0, x1, z1], height) {
    const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(([x, z]) => {
      const length = Math.hypot(x, height, z);
      return [x / length, height / length, z / length];
    });
    let sum = 0;
    corners.forEach((a, i) => {
      const b = corners[(i + 1) % 4];
      const cross = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const angle = Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1));
      sum += angle * cross[1] / (Math.hypot(...cross) || 1);
    });
    return Math.abs(sum) / (2 * Math.PI);
  }

  // A coarse grid over the table (5 cm cells, 35 cm beyond the cushions) that
  // tells the shaders which balls — and whether the stick — can shade each
  // cell this frame, so shading loops only visit real neighbours.
  class OccluderGrid {
    constructor(gl, table) {
      const cell = 0.05, margin = 0.35;
      Object.assign(this, { gl, cell, x0: -table.width / 2 - margin, z0: -table.height / 2 - margin,
        cols: Math.ceil((table.width + 2 * margin) / cell), rows: Math.ceil((table.height + 2 * margin) / cell), texture: gl.createTexture() });
      this.data = new Uint32Array(this.cols * this.rows);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach((name) => gl.texParameteri(gl.TEXTURE_2D, name, gl.NEAREST));
      [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach((name) => gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE));
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32UI, this.cols, this.rows);
    }

    // Mark every cell within the canopy's shading reach (slope 1 : 2.6 from
    // the bed, the bound the shaders test exactly) of each occluder.
    fill(balls, stick) {
      const { gl, data, cols, rows, cell, x0, z0 } = this;
      data.fill(0);
      const mark = (bit, xMin, xMax, zMin, zMax, test) => {
        const c0 = Math.max(0, Math.floor((xMin - x0) / cell)), c1 = Math.min(cols - 1, Math.floor((xMax - x0) / cell));
        const r0 = Math.max(0, Math.floor((zMin - z0) / cell)), r1 = Math.min(rows - 1, Math.floor((zMax - z0) / cell));
        for (let r = r0; r <= r1; r += 1) {
          for (let c = c0; c <= c1; c += 1) {
            if (!test || test(x0 + (c + 0.5) * cell, z0 + (r + 0.5) * cell)) data[r * cols + c] |= bit;
          }
        }
      };
      balls.forEach(({ x, y, z, radius }, i) => {
        const reach = (y + radius) * 2.6 + radius;
        if (reach > 0) mark(1 << i, x - reach, x + reach, z - reach, z + reach);
      });
      if (stick) {
        // A band around the stick's plan, as wide as the reach of its highest end.
        const { tip, butt, buttRadius } = stick, reach = (Math.max(tip.y, butt.y) + buttRadius) * 2.6 + buttRadius;
        const dx = butt.x - tip.x, dz = butt.z - tip.z, length2 = dx * dx + dz * dz || 1e-12, slack = reach + cell * Math.SQRT1_2;
        mark(0x80000000, Math.min(tip.x, butt.x) - reach, Math.max(tip.x, butt.x) + reach, Math.min(tip.z, butt.z) - reach, Math.max(tip.z, butt.z) + reach, (x, z) => {
          const t = clamp(((x - tip.x) * dx + (z - tip.z) * dz) / length2, 0, 1);
          return Math.hypot(x - tip.x - dx * t, z - tip.z - dz * t) <= slack;
        });
      }
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RED_INTEGER, gl.UNSIGNED_INT, data);
    }
  }

  Object.assign(Render, { MAX_BALLS, FLOOR, HALL, FRAME, PRELUDE, LIGHT, lampRig, OccluderGrid });
})(window);
