(function (global) {
  'use strict';

  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { PRELUDE, LIGHT } = Render;

  // One program per material.  Detail (threads, grain, pores) comes from maps
  // baked once in textures.js and is laid on in world space, so nothing
  // stretches and no mesh needs seams or tangents.

  const MESH_VERTEX = `
    layout(location = 0) in vec3 aPosition;
    layout(location = 1) in vec3 aNormal;
    layout(location = 2) in vec2 aUV;
    uniform mat4 uModel;
    uniform mat3 uNormalMatrix;
    centroid out vec3 vPosition;
    centroid out vec3 vNormal;
    out vec2 vUV;
    void main() {
      vec4 world = uModel * vec4(aPosition, 1.0);
      vPosition = world.xyz;
      vNormal = normalize(uNormalMatrix * aNormal);
      vUV = aUV;
      gl_Position = uViewProjection * world;
    }
  `;

  // All balls in one instanced draw: their poses are in the frame block.
  const BALL_VERTEX = `
    layout(location = 0) in vec3 aPosition;
    centroid out vec3 vPosition;
    centroid out vec3 vNormal;
    flat out int vBall;
    void main() {
      vec4 ball = uBall[gl_InstanceID];
      vNormal = aPosition;
      vPosition = ball.xyz + aPosition * ball.w;
      vBall = gl_InstanceID;
      gl_Position = uViewProjection * vec4(vPosition, 1.0);
    }
  `;

  // A ball that crosses many pixels while the shutter is open: a card facing
  // the camera, just large enough for the whole path.
  const STREAK_VERTEX = `
    uniform vec4 uFrom;      // where the exposure began
    uniform int uIndex;
    centroid out vec3 vPosition;
    centroid out vec3 vNormal;
    void main() {
      vec4 ball = uBall[uIndex];
      vec3 path = (ball.xyz - uFrom.xyz) * 2.0, w = normalize(ball.xyz - uCamera.xyz);
      vec3 flat_ = path - w * dot(path, w), u = length(flat_) > 1e-6 ? normalize(flat_) : normalize(cross(w, vec3(0.0, 1.0, 0.31)));
      vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
      vPosition = ball.xyz + u * corner.x * (0.5 * length(flat_) + 1.12 * ball.w) + cross(w, u) * corner.y * 1.12 * ball.w;
      vNormal = -w;
      gl_Position = uViewProjection * vec4(vPosition, 1.0);
    }
  `;

  const BACKDROP_VERTEX = `
    centroid out vec3 vPosition;
    centroid out vec3 vNormal;
    void main() {
      vPosition = vec3(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 1.0);
      vNormal = vec3(0.0, 0.0, 1.0);
      gl_Position = vec4(vPosition, 1.0);
    }
  `;

  // Centroid sampling: a pixel an edge only grazes would otherwise be shaded
  // with a position and normal from beyond the triangle, and sparkle.
  const FRAGMENT_HEAD = `
    centroid in vec3 vPosition;
    centroid in vec3 vNormal;
    uniform vec4 uTint;      // linear albedo, opacity
    uniform vec4 uFinish;    // meaning depends on the material
    uniform bool uCut;
    uniform sampler2D uDetail;
    out vec4 outColor;

    // Khronos PBR Neutral's shoulder, without its toe (which would crush the
    // cloth's dark red channel): below 0.8 colours pass unchanged, lamp
    // reflections roll off to white instead of clipping.
    vec3 toneMap(vec3 c) {
      float peak = max(c.r, max(c.g, c.b));
      if (peak < 0.8) return c;
      float next = 1.0 - 0.04 / (peak - 0.6);
      return mix(c * next / peak, vec3(next), 1.0 - 1.0 / (0.15 * (peak - next) + 1.0));
    }

    void present(vec3 colour, float alpha) {
      colour = max(colour, 0.0) * 1.12;
#ifdef HDR
      // Squeezed into 0..1 so that averaging the samples of a lamp's edge
      // stays smooth; the last pass undoes it.
      outColor = vec4(colour / (1.0 + max(colour.r, max(colour.g, colour.b))), alpha);
#else
      outColor = vec4(pow(toneMap(colour), vec3(1.0 / 2.2)), alpha);
#endif
    }

    // Everything above the slate opens over a pocket.  Below it only upward
    // faces do: the apron and posts beneath a side pocket keep their sides.
    void cutPockets(vec3 p, vec3 n) {
      if (!uCut || p.y < -0.225 || n.y < 0.35 && p.y < -0.0365) return;
      for (int i = 0; i < 6; i++) {
        vec2 d = p.xz - uPocket[i].xy, axis = uPocketAxis[i].xy;
        vec2 q = vec2(dot(d, axis), dot(d, vec2(-axis.y, axis.x))) / uPocket[i].zw;
        if (dot(q, q) < 1.0) discard;
      }
    }

    // World-space mapping onto the plane the surface mostly faces.
    vec2 planar(vec3 p, vec3 n) {
      vec3 a = abs(n);
      return a.y > 0.6 ? p.xz : a.x > a.z ? p.zy : p.xy;
    }

    vec4 detail(vec3 p, vec3 n, vec2 scale) {
      return textureGrad(uDetail, planar(p, n) * scale, planar(dFdx(p), n) * scale, planar(dFdy(p), n) * scale);
    }

    vec3 bump(vec3 n, vec2 slope) {
      vec3 a = abs(n);
      return normalize(n - (a.y > 0.6 ? vec3(slope.x, 0.0, slope.y) : a.x > a.z ? vec3(0.0, slope.y, slope.x) : vec3(slope, 0.0)));
    }

    float fresnel(vec3 n, vec3 v) { return pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 5.0); }

    // Canopy light on wood, leather and metal, wherever it is on the table.
    float tableLight(vec3 p, vec3 n) {
      return p.y > uBed.w - 0.012 || all(lessThan(abs(p.xz), uBed.xy + 0.05)) && p.y > -0.03 ? canopy(p, n) * shadowed(p, n, -1) : canopyPastTable(p, n);
    }
  `;

  const MATERIALS = {
    ball: `
    flat in int vBall;
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      vec4 ball = uBall[vBall];
      vec3 local = intoBall(uBallTurn[vBall], n);
      vec3 paint = ballPaint(vBall, local, dFdx(local), dFdy(local));
      vec3 r = reflect(-v, n);
      vec2 pixel = 0.5 * fwidth(onLampPlane(p, r));
      uint mask = occludersAt(p) & ~(1u << uint(vBall));
      float lamp = canopy(p, n) * (mask == 0u ? 1.0 : canopyVisibility(p, n, vBall, mask));
      // Light the cloth throws back up.  The lowest band looks into the
      // ball's own umbra, the flanks see lit cloth.
      float down = clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
      float bounce = down * mix(0.25, 1.0, smoothstep(0.0, 1.7 * ball.w, p.y));
      vec3 around = uCloth.rgb * bounce + hallLight(p, n) * 0.8;
      vec3 colour = paint * (lamp + around * ballOcclusion(p, n, vBall, mask));
      // Phenolic resin under a clear polish: a mirror with F0 = 0.05 on top.
      float f = 0.05 + 0.95 * fresnel(n, v);
      colour = mix(colour, ballMirror(p, r, pixel, vBall), f);
      // A falling ball loses the canopy as the pocket closes over it.
      present(colour * exp(min(p.y, 0.0) * uCount.z), 1.0);
    }`,

    // The same ball averaged over the exposure: along each view ray it is
    // sampled at many moments, moved and turned as it really was.
    streak: `
    uniform vec4 uFrom;
    uniform vec4 uSpin;      // axis, angle turned during the exposure
    uniform int uIndex;
    const int MOMENTS = 18;
    void main() {
      vec4 ball = uBall[uIndex];           // half way through the exposure
      vec3 eye = uCamera.xyz, d = normalize(vPosition - eye), path = (ball.xyz - uFrom.xyz) * 2.0;
      float pixel = length(fwidth(vPosition)) / ball.w;
      float phase = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      vec3 sum = vec3(0.0);
      float hits = 0.0, first = 1e6;
      for (int i = 0; i < MOMENTS; i++) {
        float moment = (float(i) + phase) / float(MOMENTS);
        vec3 centre = uFrom.xyz + path * moment, oc = eye - centre;
        float b = dot(oc, d), h = b * b - dot(oc, oc) + ball.w * ball.w;
        if (h < 0.0) continue;
        float t = -b - sqrt(h), a = uSpin.w * (moment - 1.0);
        vec3 p = eye + d * t, n = (p - centre) / ball.w, r = reflect(d, n);
        // The orientation in the frame block is the one at the end.
        vec3 then = n * cos(a) - cross(uSpin.xyz, n) * sin(a) + uSpin.xyz * dot(uSpin.xyz, n) * (1.0 - cos(a));
        vec3 paint = ballPaint(uIndex, intoBall(uBallTurn[uIndex], then), vec3(pixel, pixel, 0.0), vec3(0.0, pixel, pixel));
        float down = clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
        vec3 lit = paint * (canopy(p, n) + uCloth.rgb * down * mix(0.25, 1.0, smoothstep(0.0, 1.7 * ball.w, p.y)) + 0.045);
        sum += mix(lit, surroundings(p, r, vec2(0.02), 0.0), 0.05 + 0.95 * fresnel(n, -d));
        hits += 1.0; first = min(first, t);
      }
      if (hits < 0.5) discard;
      vec4 clip = uViewProjection * vec4(eye + d * first, 1.0);
      gl_FragDepth = 0.5 + 0.5 * clip.z / clip.w;
      present(sum / hits, hits / float(MOMENTS));
    }`,

    // uFinish: 1 on the bed (markings), nap strength, threads per metre.
    cloth: `
    float band(float d, float halfWidth) {
      float w = max(fwidth(d), 1e-6);
      return clamp((min(d + 0.5 * w, halfWidth) - max(d - 0.5 * w, -halfWidth)) / w, 0.0, 1.0);
    }
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      cutPockets(p, n);
      vec4 weave = detail(p, n, vec2(uFinish.z));
#ifdef HDR
      float mottle = detail(p, n, vec2(1.35)).a - 0.5;
#else
      const float mottle = 0.0;
#endif
      vec3 facing = bump(n, (weave.rg - 0.5) * 0.55);
      vec3 albedo = uTint.rgb * (0.80 + 0.40 * weave.b) * (1.0 + 0.10 * mottle);
      if (uFinish.x > 0.5) {
        // Drawn on the cloth, so they are lit and shaded with it.
        float line = band(p.x - uMarkLine.x, uMarkLine.z) * step(abs(p.z), uMarkLine.y) * uMarkLine.w;
        vec2 d = p.xz - vec2(uMarkArc.x, 0.0);
        line = max(line, band(length(d) - uMarkArc.y, uMarkArc.z) * step(d.x, 0.0) * uMarkArc.w);
        for (int i = 0; i < 7; i++) {
          float away = length(p.xz - uMarkSpot[i].xy);
          line = max(line, (1.0 - smoothstep(-0.7, 0.7, (away - uMarkSpot[i].z) / max(fwidth(away), 1e-6))) * uMarkSpot[i].w);
        }
        albedo = mix(albedo, vec3(0.62, 0.66, 0.60), line);
      }

      // Most of the cloth has no ball near it.  One pass over those marked in
      // this cell gathers the hall light each hides and whether any can shade
      // p at all; the costly cap test then runs only where one can.
      uint mask = occludersAt(p);
      bool shaded = (mask & CUE_BIT) != 0u && cueShades(p);
      float hidden = 0.0;
      if (mask != 0u) for (int i = 0; i < int(uCount.x); i++) {
        vec4 ball = uBall[i];
        if (!marked(mask, i) || !ballShades(p, ball)) continue;
        shaded = true;
        vec3 d = ball.xyz - p;
        float l2 = dot(d, d);
        if (l2 < 36.0 * ball.w * ball.w) hidden += max(dot(n, d), 0.0) * inversesqrt(l2) * ball.w * ball.w / l2;
      }
      float open = clamp(1.0 - hidden, 0.0, 1.0);
      float lamp = canopy(p, facing) * (shaded ? canopyVisibility(p, n, -1, mask) : 1.0);

      // A narrow crease where the bed runs in under the cushion's nose, and
      // the undercut face above it.
      float edge = min(uBed.x - abs(p.x), uBed.y - abs(p.z));
      float flat_ = 1.0 - smoothstep(0.002, 0.016, p.y);
      float crease = mix(1.0, mix(0.35, 1.0, smoothstep(-0.007, 0.016, edge)), flat_);
      if (uFinish.x < 0.5) crease *= mix(0.55, 1.0, smoothstep(0.0, 0.030, p.y));

      float cosV = clamp(dot(n, v), 0.0, 1.0);
      vec3 around = (hallLight(p, n) + uTint.rgb * clamp(0.5 - 0.5 * n.y, 0.0, 1.0) * 0.8) * open;
      vec3 colour = albedo * (lamp + around);
      // Loose fibre ends catch the light at a shallow angle: the pale bloom
      // of wool seen along the table, stronger looking against the nap.
      float along = dot(normalize(v.xz + 1e-5), vec2(1.0, 0.0));
      float fuzz = pow(1.0 - cosV, 3.0) * (0.17 + uFinish.y * along);
      colour += mix(uTint.rgb, vec3(0.5), 0.35) * fuzz * (lamp + 0.1) * (0.7 + 0.6 * weave.b);
#ifdef HDR
      // And a very broad gloss under the canopy.
      vec3 r = reflect(-v, facing);
      float gloss = panels(onLampPlane(p, r), vec2(0.42) / max(r.y, 0.3)) * lamp;
      colour += vec3(0.80, 1.0, 0.88) * gloss * uLamp.y * (0.0018 + 0.05 * pow(1.0 - cosV, 4.0));
#endif
      present(colour * crease, 1.0);
    }`,

    // uFinish: roughness of the lacquer, sights inlaid along the rails,
    // upright grain (legs).
    wood: `
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      cutPockets(p, n);
      // The grain runs along each rail; where two meet they are mitred.
      vec3 a = abs(n);
      vec2 past = abs(p.xz) - uBed.xy;
      float mitre = past.x - past.y;
      bool turned = a.y > 0.6 ? mitre > 0.0 : a.x > a.z;
      vec3 q = turned ? p.zyx : p, m = turned ? n.zyx : n;
      vec3 qx = dFdx(p), qy = dFdy(p);
      if (turned) { qx = qx.zyx; qy = qy.zyx; }
      vec2 scale = vec2(0.85, 3.4), shift = vec2(turned ? 0.37 : 0.0, sign(p.z + p.x) * 0.21);
      vec2 uv = (a.y > 0.6 ? q.xz : q.xy), ux = (a.y > 0.6 ? qx.xz : qx.xy), uy = (a.y > 0.6 ? qy.xz : qy.xy);
      if (uFinish.z > 0.5) { uv = vec2(p.y, p.x + p.z); ux = vec2(qx.y, qx.x + qx.z); uy = vec2(qy.y, qy.x + qy.z); }
      vec4 grain = textureGrad(uDetail, uv * scale + shift, ux * scale, uy * scale);
      vec3 albedo = mix(uTint.rgb * vec3(0.42, 0.34, 0.30), uTint.rgb * vec3(1.55, 1.45, 1.35), grain.r) * (1.0 - 0.55 * grain.g);
      float jointWidth = 0.0007 + 0.7 * fwidth(mitre);
      if (a.y > 0.6 && past.x > 0.0 && past.y > 0.0) albedo *= mix(0.35, 1.0, smoothstep(0.0, jointWidth, abs(mitre)));

      float pearl = 0.0;
      if (uFinish.y > 0.5) {
        // Sights at every eighth of the long rails and quarter of the short
        // ones, none where a pocket is.
        vec2 pitch = vec2(uBed.x / 4.0, uBed.y / 2.0), nearestSight = round(p.xz / pitch);
        float middle = 0.5 * (0.056 + uBed.z);
        vec2 d = past.y > past.x ? vec2(p.x - nearestSight.x * pitch.x, past.y - middle) : vec2(p.z - nearestSight.y * pitch.y, past.x - middle);
        bool there = past.y > past.x ? nearestSight.x != 0.0 && abs(nearestSight.x) < 4.0 : abs(nearestSight.y) < 2.0;
        float shape = abs(d.x) + abs(d.y) * 0.62 - 0.0072;
        pearl = (1.0 - smoothstep(-0.7, 0.7, shape / max(fwidth(shape), 1e-6))) * (there && a.y > 0.6 ? 1.0 : 0.0);
      }
      vec3 r = reflect(-v, bump(n, vec2(0.0, (grain.r - 0.5) * 0.010 + grain.g * 0.02)));
      vec2 pixel = 0.5 * fwidth(onLampPlane(p, r));
      if (pearl > 0.0) {
        vec3 play = 0.5 + 0.5 * cos(6.283 * (dot(v, vec3(1.7, 0.6, 1.1)) + grain.b * 0.8 + vec3(0.0, 0.33, 0.67)));
        albedo = mix(albedo, mix(vec3(0.62, 0.64, 0.60), play, 0.16), pearl);
      }
      vec3 light = vec3(tableLight(p, n)) + hallLight(p, n);
      float up = clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
      light += uCarpet.rgb * up * 0.4;
      // Satin polyurethane over the stain.
      float f = 0.032 + 0.80 * fresnel(n, v);
      vec3 coat = surroundings(p, r, pixel, uFinish.x);
      if (p.y > -0.03) coat *= mix(1.0, shadowed(p, n, -1), 0.6);
      present(mix(albedo * light, coat, f), 1.0);
    }`,

    // Gold plate, champagne lacquer, dark housing.
    // uFinish: roughness, share of the light a metal-flake finish scatters.
    metal: `
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      cutPockets(p, n);
      vec4 brush = detail(p, n, vec2(3.0, 6.0));
      vec3 r = reflect(-v, bump(n, (brush.rg - 0.5) * 0.22 * uFinish.x));
      vec2 pixel = 0.5 * fwidth(onLampPlane(p, r));
      vec3 light = vec3(tableLight(p, n)) + hallLight(p, n) + uCarpet.rgb * clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
      vec3 tint = uTint.rgb * (0.9 + 0.2 * brush.b);
      vec3 mirror = surroundings(p, r, pixel, uFinish.x);
      if (p.y > -0.03) mirror *= mix(1.0, shadowed(p, n, -1), 0.6);
      vec3 colour = mix(tint, vec3(1.0), fresnel(n, v) * 0.8) * mix(mirror, light, uFinish.y);
      present(colour, 1.0);
    }`,

    // Leather, rubber and boots: pebbled, matte, darkening into the pocket.
    leather: `
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      cutPockets(p, n);
      vec4 pebble = detail(p, n, vec2(16.0));
      vec3 facing = bump(n, (pebble.rg - 0.5) * 0.9), r = reflect(-v, facing);
      vec2 pixel = 0.5 * fwidth(onLampPlane(p, r));
      vec3 light = vec3(tableLight(p, facing)) + hallLight(p, n);
      vec3 colour = uTint.rgb * (0.65 + 0.5 * pebble.b) * light;
      colour = mix(colour, surroundings(p, r, pixel, 0.32) * pebble.b, 0.03 + 0.4 * fresnel(n, v));
      present(colour * (p.y > -0.25 ? exp(min(p.y, 0.0) * 16.0) : 1.0), 1.0);
    }`,

    // The stick, tip at uv.y = 1.  uFinish.x: 0 plain, 1 ash with its long
    // chevrons, 2 maple, 3 ebony (uFinish.y: how far its points reach up into
    // the ash), 4 linen wrap (uFinish.y: metres).
    cue: `
    in vec2 vUV;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float vnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.0), f.x), f.y);
    }
    vec3 ash(vec2 uv, vec3 tint) {
      // Growth rings cut at a slant show as nested arrowheads along the shaft.
      float side = abs(fract(uv.x * 2.0) - 0.5) * 2.0;
      float ring = fract(uv.y * 9.0 + side * side * 1.6 + vnoise(vec2(uv.x * 6.0, uv.y * 5.0)) * 0.35);
      float dark = smoothstep(0.80, 0.97, ring) * (1.0 - smoothstep(0.97, 1.0, ring));
      float fibre = vnoise(vec2(uv.x * 90.0, uv.y * 24.0));
      return tint * (0.90 + 0.18 * fibre) * mix(vec3(1.0), vec3(0.52, 0.40, 0.30), dark * 0.75);
    }
    void main() {
      vec3 p = vPosition, n = normalize(vNormal), v = normalize(uCamera.xyz - p);
      int kind = int(uFinish.x);
      vec3 albedo = uTint.rgb;
      float gloss = 0.05;
      if (kind == 1) albedo = ash(vUV, albedo);
      else if (kind == 2) albedo *= 0.93 + 0.14 * vnoise(vec2(vUV.x * 60.0, vUV.y * 14.0));
      else if (kind == 3) {
        // Four tall points of ebony spliced up into the ash.
        float side = abs(fract(vUV.x * 4.0) - 0.5) * 2.0, edge = vUV.y - uFinish.y * (0.06 + 0.94 * side * side);
        vec3 ebony = albedo * (0.7 + 0.9 * vnoise(vec2(vUV.x * 70.0, vUV.y * 9.0)));
        albedo = uFinish.y > 0.0 ? mix(ebony, ash(vUV, vec3(0.52, 0.33, 0.155)), smoothstep(-0.7, 0.7, edge / max(fwidth(edge), 1e-6))) : ebony;
      } else if (kind == 4) {
        float turn = vUV.y * 260.0 * uFinish.y;
        albedo *= mix(0.55, 1.5, smoothstep(0.1, 0.9, vnoise(vec2(vUV.x * 40.0 + turn, turn)))) * (0.75 + 0.25 * sin(turn * 6.283));
        gloss = 0.35;
      }
      float down = clamp(0.5 - 0.5 * n.y, 0.0, 1.0);
      vec3 light = vec3(canopy(p, n)) + uCloth.rgb * down * 0.7 + hallLight(p, n);
      vec3 r = reflect(-v, n);
      vec2 pixel = 0.5 * fwidth(onLampPlane(p, r));
      present(mix(albedo * light, surroundings(p, r, pixel, gloss), (kind == 4 ? 0.02 : 0.045) + 0.7 * fresnel(n, v)), 1.0);
    }`,

    // Open net bag: light falls through the mesh, so the cord stays pale well
    // down the drop while the holes show the dark below.
    net: `
    in vec2 vUV;
    void main() {
      vec3 p = vPosition;
      vec2 q = vUV * uFinish.xy, d = vec2(q.x + q.y, q.x - q.y);
      vec2 w = fwidth(d), away = abs(fract(d) - 0.5);
      vec2 cord = 1.0 - smoothstep(vec2(0.045), vec2(0.065) + w, 0.5 - away);
      float knot = 1.0 - smoothstep(0.08, 0.12 + max(w.x, w.y), length(0.5 - away));
      float strand = max(max(cord.x, cord.y), knot);
      float lamp = canopy(vec3(p.x, 0.0, p.z), vec3(0.0, 1.0, 0.0)) * 0.55 + 0.05;
      vec3 colour = mix(uTint.rgb * 0.02, uTint.rgb * (0.75 + 0.25 * knot), strand);
      present(colour * lamp * exp(min(p.y, 0.0) * 7.0), 1.0);
    }`,

    // Hall carpet under the spill of the canopy, with the table's own shadow.
    floor: `
    void main() {
      vec3 p = vPosition, up = vec3(0.0, 1.0, 0.0), v = normalize(uCamera.xyz - p);
      vec4 pile = detail(p, up, vec2(2.6));
      float broad = detail(p, up, vec2(0.23)).a;
      vec3 albedo = uTint.rgb * (0.55 + 0.75 * pile.b) * (0.8 + 0.4 * broad);
      float under = rectangle(vec4(-uBed.xy - uBed.z, uBed.xy + uBed.z), 0.56, p, up);
      float lamp = canopyPastTable(p, up);
      vec3 colour = albedo * (lamp + 0.055 * (1.0 - under));
      colour += uTint.rgb * pow(1.0 - clamp(v.y, 0.0, 1.0), 4.0) * (lamp + 0.05) * 0.4;
      // The room recedes into darkness rather than ending at a floor edge.
      present(mix(colour, hallRadiance(-v), smoothstep(2.2, 8.0, length(p.xz))), 1.0);
    }`,

    // The dark room behind everything.
    backdrop: `
    uniform mat4 uUnproject;
    void main() {
      vec4 a = uUnproject * vec4(vPosition.xy, -1.0, 1.0), b = uUnproject * vec4(vPosition.xy, 1.0, 1.0);
      present(hallRadiance(normalize(b.xyz / b.w - a.xyz / a.w)), 1.0);
    }`,

    emissive: `
    void main() { present(uTint.rgb, 1.0); }`,

    // Where the cue ball will be at contact: a glass ball, clearest face on.
    ghost: `
    void main() {
      vec3 n = normalize(vNormal), v = normalize(uCamera.xyz - vPosition);
      float rim = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.2);
      present(uTint.rgb, uTint.a * (0.10 + 0.90 * rim));
    }`,
  };

  function surfaceSources(hdr) {
    const head = `#version 300 es\n${hdr ? '#define HDR\n' : ''}${PRELUDE}`;
    return Object.fromEntries(Object.entries(MATERIALS).filter(([name]) => hdr || name !== 'streak').map(([name, body]) => [name, {
      vertex: head + ({ ball: BALL_VERTEX, streak: STREAK_VERTEX, backdrop: BACKDROP_VERTEX }[name] || MESH_VERTEX),
      fragment: head + LIGHT + FRAGMENT_HEAD + body,
    }]));
  }

  Object.assign(Render, { surfaceSources });
})(window);
