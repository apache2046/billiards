(function (global) {
  'use strict';

  const { hexToRgb } = global.BilliardsMath;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { createPrograms, SCREEN_VERTEX } = Render;

  const linearRgb = (colour) => hexToRgb(colour).map((c) => Math.pow(c, 2.2));

  // ---- Surface detail, baked once on the GPU into tiling maps.
  // Red and green are the slope of the surface (0.5 = flat), blue how light or
  // open it is, alpha a slow mottling for a second, much larger scale.
  // Wood is the exception: figure, pores, slow figure.

  const NOISE = `#version 300 es
    precision highp float;
    precision highp int;
    in vec2 vUV;
    out vec4 outColor;
    float hash(ivec2 p, int seed) {
      uint h = uint(p.x) * 374761393u + uint(p.y) * 668265263u + uint(seed) * 974711u;
      h = (h ^ (h >> 13)) * 1274126177u;
      return float((h ^ (h >> 16)) & 0xffffffu) / 16777215.0;
    }
    // Value noise that repeats after n cells, so the maps tile.
    float noise(vec2 uv, ivec2 n, int seed) {
      vec2 x = uv * vec2(n);
      ivec2 i = ivec2(floor(x));
      vec2 f = fract(x);
      f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
      ivec2 a = ((i % n) + n) % n, b = (a + 1) % n;
      return mix(mix(hash(a, seed), hash(ivec2(b.x, a.y), seed), f.x), mix(hash(ivec2(a.x, b.y), seed), hash(b, seed), f.x), f.y);
    }
    float fbm(vec2 uv, ivec2 n, int seed) {
      float sum = 0.0, size = 0.5;
      for (int k = 0; k < 4; k++) { sum += size * noise(uv, n, seed + k); n *= 2; size *= 0.5; }
      return sum / 0.9375;
    }
    // Distance to the nearest and second-nearest of n x n scattered points.
    vec2 cells(vec2 uv, int n, int seed) {
      vec2 x = uv * float(n), near_ = vec2(9.0);
      ivec2 i = ivec2(floor(x));
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        ivec2 c = i + ivec2(dx, dy), w = ((c % n) + n) % n;
        float d = length(vec2(c) + vec2(hash(w, seed), hash(w, seed + 7)) - x);
        near_ = d < near_.x ? vec2(d, near_.x) : vec2(near_.x, min(near_.y, d));
      }
      return near_;
    }
  `;

  const RELIEF = `
    void main() {
      float e = 1.0 / RESOLUTION;
      float h = relief(vUV), hx = relief(vUV + vec2(e, 0.0)), hy = relief(vUV + vec2(0.0, e));
      outColor = vec4(0.5 + STEEP * vec2(hx - h, hy - h), shade(vUV, h), fbm(vUV, ivec2(4), 91));
    }
  `;

  const MAPS = {
    // Napped wool: short fibres brushed along the table.
    nap: { steep: 1.1, body: `
      float relief(vec2 uv) {
        vec2 lean = uv + vec2(0.0, 0.006) * (noise(uv, ivec2(14, 22), 3) - 0.5);
        return 0.5 * noise(lean, ivec2(26, 150), 11) + 0.3 * noise(lean, ivec2(52, 230), 12) + 0.2 * noise(uv, ivec2(200, 200), 13);
      }
      float shade(vec2 uv, float h) { return 0.5 + 0.95 * (h - 0.5) + 0.12 * (noise(uv, ivec2(18, 40), 14) - 0.5); }
    ` },
    // Worsted cloth: a tight plain weave with hardly any nap.
    worsted: { steep: 0.8, body: `
      float relief(vec2 uv) {
        vec2 t = uv * 88.0, f = fract(t) * 2.0 - 1.0;
        float over = mod(floor(t.x) + floor(t.y), 2.0);
        float warp = sqrt(max(0.0, 1.0 - f.x * f.x)), weft = sqrt(max(0.0, 1.0 - f.y * f.y));
        return 0.35 * mix(max(weft, warp * 0.55), max(warp, weft * 0.55), over) + 0.45 * noise(uv, ivec2(200, 200), 21) + 0.2 * noise(uv, ivec2(90, 90), 22);
      }
      float shade(vec2 uv, float h) { return 0.5 + 0.8 * (h - 0.6) + 0.10 * (noise(uv, ivec2(30, 30), 23) - 0.5); }
    ` },
    leather: { steep: 3.0, body: `
      float relief(vec2 uv) {
        vec2 c = cells(uv + 0.01 * (noise(uv, ivec2(12), 31) - 0.5), 22, 32);
        return smoothstep(0.02, 0.45, c.y - c.x) + 0.12 * noise(uv, ivec2(120), 33);
      }
      float shade(vec2 uv, float h) { return 0.35 + 0.6 * h; }
    ` },
    brushed: { steep: 2.2, body: `
      float relief(vec2 uv) { return 0.6 * noise(uv, ivec2(7, 250), 41) + 0.4 * noise(uv, ivec2(3, 120), 42); }
      float shade(vec2 uv, float h) { return h; }
    ` },
    // Tufted hall carpet with a quiet woven lattice.
    carpet: { steep: 1.0, body: `
      float relief(vec2 uv) { vec2 c = cells(uv, 72, 51); return 1.0 - c.x; }
      float shade(vec2 uv, float h) {
        vec2 d = abs(fract(vec2(uv.x + uv.y, uv.x - uv.y) * 2.0) - 0.5);
        float lattice = smoothstep(0.035, 0.0, abs(min(d.x, d.y) - 0.06));
        return clamp(0.20 + 0.55 * h + 0.16 * noise(uv, ivec2(40), 52) + 0.20 * lattice, 0.0, 1.0);
      }
    ` },
    wood: { size: 2, body: `
      void main() {
        float bend = fbm(vUV, ivec2(2, 3), 61) + 0.35 * fbm(vUV, ivec2(5, 9), 62);
        float s = vUV.y * 7.0 + bend * 2.1, t = fract(s);
        // Early wood darkens slowly into late wood, then starts afresh.
        float late = t * t * t * (1.0 - smoothstep(0.93, 1.0, t));
        float broad = fbm(vUV, ivec2(3, 14), 63);
        float fibre = 0.6 * noise(vUV, ivec2(14, 240), 64) + 0.4 * noise(vUV, ivec2(40, 500), 65);
        float pores = smoothstep(0.76, 0.93, noise(vUV, ivec2(56, 330), 66)) * (0.45 + 0.55 * late);
        float figure = 0.60 - 0.50 * late + 0.55 * (broad - 0.5) + 0.42 * (fibre - 0.5);
        outColor = vec4(clamp(figure, 0.0, 1.0), pores, broad, 1.0);
      }
    ` },
  };

  function bakeMaps(gl, resolution, anisotropy) {
    const programs = createPrograms(gl, Object.fromEntries(Object.entries(MAPS).map(([name, { steep, body }]) => [name, {
      vertex: SCREEN_VERTEX,
      fragment: NOISE + (steep ? `#define RESOLUTION ${resolution.toFixed(1)}\n#define STEEP ${(steep * resolution / 512).toFixed(3)}\n${body}${RELIEF}` : body),
    }])));
    const framebuffer = gl.createFramebuffer(), vao = gl.createVertexArray(), maps = {};
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.bindVertexArray(vao);
    Object.entries(MAPS).forEach(([name, { size = 1 }]) => {
      const width = resolution * size, texture = maps[name] = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, Math.log2(width) + 1, gl.RGBA8, width, width);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (anisotropy) gl.texParameterf(gl.TEXTURE_2D, anisotropy.pname, anisotropy.value);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      gl.viewport(0, 0, width, width);
      gl.useProgram(programs[name].program);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.deleteProgram(programs[name].program);
    });
    gl.bindVertexArray(null);
    gl.deleteVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(framebuffer);
    return maps;
  }

  // ---- The balls' paint

  const DEGREE = Math.PI / 180;

  // How a ball is painted: body and ivory colours, the latitude where a
  // stripe ends (negative: the colour is on the caps instead) and the mark.
  function ballLook(ball, style) {
    const palladium = style === 'palladium', ivory = palladium ? '#f2e9d2' : '#f8f7ef';
    if (ball.kind === 'cue') return { body: ivory, ivory, edge: 0, mark: `${style}:cue` };
    const numbered = ball.kind === 'solid' || ball.kind === 'stripe';
    // TV stripe: a coloured belt 53 degrees wide.  On the Dynaspheres
    // Palladium set the ivory band runs along the number's own axis, and the
    // colour caps begin at 43 degrees, left and right of the badge.
    const edge = ball.kind !== 'stripe' ? 0 : palladium ? -Math.sin(43 * DEGREE) : Math.sin(26.7 * DEGREE);
    return { body: ball.color, ivory, edge, mark: numbered && ball.number != null ? `${style}:${ball.number}:${ball.kind}` : null };
  }

  // The Palladium "rotor": three circular lobes (radius rho, centres at
  // peak - rho from the middle at bearings 0, 120 and 240 degrees) joined by
  // long concave arcs that meet the lobes tangentially and bottom out at the
  // valley radius.  All in degrees of arc on the ball.
  function traceRotor(ctx, scale, peak, valley, rho) {
    const d = peak - rho;
    const arc = (d * d + valley * valley - d * valley - rho * rho) / (2 * rho + d - 2 * valley), D = valley + arc;
    const csx = D * Math.sin(Math.PI / 3), csy = D * Math.cos(Math.PI / 3), gap = Math.hypot(csx, csy - d);
    const tangency = Math.atan2(rho * csx / gap, d + rho * (csy - d) / gap);
    ctx.beginPath();
    for (let i = 0; i <= 180; i += 1) {
      const bearing = i / 180 * Math.PI * 2;
      let delta = bearing % (Math.PI * 2 / 3);
      if (delta > Math.PI / 3) delta = Math.PI * 2 / 3 - delta;
      const s = Math.sin(delta), c = Math.cos(delta), g = Math.PI / 3 - delta;
      const reach = delta <= tangency
        ? d * c + Math.sqrt(Math.max(0, rho * rho - d * d * s * s))
        : D * Math.cos(g) - Math.sqrt(Math.max(0, D * D * Math.cos(g) ** 2 - D * D + arc * arc));
      ctx.lineTo(reach * scale * Math.sin(bearing), -reach * scale * Math.cos(bearing));
    }
    ctx.closePath();
  }

  // Paint one mark into a square canvas that spans 48 degrees of arc either
  // side of its centre (12 for the cue ball's): red is ink, green ivory.
  // Distances from the centre are true arc lengths, so circles stay circles.
  function paintBallMark(ctx, size, ball, style) {
    const cue = ball.kind === 'cue', scale = size / 2 / (cue ? 12 : 48);
    const INK = '#ff0000', IVORY = '#00ff00', BARE = '#000000';
    ctx.save();
    ctx.fillStyle = BARE; ctx.fillRect(0, 0, size, size);
    ctx.translate(size / 2, size / 2);
    ctx.textAlign = 'center'; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const disc = (radius) => { ctx.beginPath(); ctx.arc(0, 0, radius * scale, 0, Math.PI * 2); ctx.fill(); };
    // Digits are centred on their own outline, not on the font's line box.
    const numeral = (font, y) => {
      ctx.font = font;
      const text = String(ball.number), box = ctx.measureText(text);
      const baseline = y + (box.actualBoundingBoxAscent - box.actualBoundingBoxDescent) / 2;
      ctx.fillText(text, 0, baseline);
      if (ball.number === 6 || ball.number === 9) ctx.fillRect(-box.width / 2, baseline + box.actualBoundingBoxDescent + 1.8 * scale, box.width, 1.6 * scale);
    };
    if (style === 'palladium') {
      if (cue) {
        ctx.fillStyle = INK; traceRotor(ctx, scale, 10.5, 4.7, 3.2); ctx.fill();
      } else {
        // A stripe's number stands along its band.  The 8 carries the same
        // badge as an ivory outline on black.
        const eight = ball.number === 8;
        if (ball.kind === 'stripe') ctx.rotate(Math.PI / 2);
        traceRotor(ctx, scale, 41, 18.5, 12.3);
        ctx.fillStyle = eight ? BARE : IVORY; ctx.fill();
        ctx.strokeStyle = ctx.fillStyle = eight ? IVORY : INK;
        ctx.lineWidth = 3.4 * scale; ctx.stroke();
        numeral(`700 ${Math.round(21.5 * scale)}px "Myriad Pro", "Segoe UI", "Helvetica Neue", Arial, sans-serif`, -4.2 * scale);
      }
    } else if (cue) {
      ctx.fillStyle = INK; disc(7.7);
    } else {
      ctx.fillStyle = IVORY; disc(24.5);
      ctx.fillStyle = INK;
      numeral(`700 ${Math.round((ball.number > 9 ? 25 : 28) * scale)}px "Helvetica Neue", Helvetica, Arial, sans-serif`, ball.number === 6 || ball.number === 9 ? -1.6 * scale : 0);
    }
    ctx.restore();
  }

  // Marks of the balls seen so far, one layer each of a texture array, so all
  // balls draw in one call and can appear in each other's reflections.
  class BallMarks {
    constructor(gl, size, anisotropy) {
      Object.assign(this, { gl, size, layers: new Map(), capacity: 40, texture: gl.createTexture() });
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.canvas.height = size;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.log2(size) + 1, gl.RG8, size, size, this.capacity);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (anisotropy) gl.texParameterf(gl.TEXTURE_2D_ARRAY, anisotropy.pname, anisotropy.value);
    }

    layer(ball, style, key) {
      if (!key) return -1;
      if (!this.layers.has(key)) {
        const { gl } = this, index = this.layers.size;
        if (index >= this.capacity) return -1;
        this.layers.set(key, index);
        paintBallMark(this.canvas.getContext('2d'), this.size, ball, style);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, index, this.size, this.size, 1, gl.RG, gl.UNSIGNED_BYTE, this.canvas);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        this.stale = true;
      }
      return this.layers.get(key);
    }

    // Mip levels are built once after a batch of new marks.
    refresh() {
      if (!this.stale) return;
      this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.texture);
      this.gl.generateMipmap(this.gl.TEXTURE_2D_ARRAY);
      this.stale = false;
    }
  }

  // Where the cue ball's six marks sit: on the axes of the TV ball; on two
  // staggered triangles at 35 degrees of latitude on the Palladium one.
  function cueMarkAxes(style) {
    if (style !== 'palladium') return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    return [[0, 35], [120, 35], [240, 35], [60, -35], [180, -35], [300, -35]].map(([lon, lat]) => (
      [Math.cos(lat * DEGREE) * Math.cos(lon * DEGREE), Math.sin(lat * DEGREE), Math.cos(lat * DEGREE) * Math.sin(lon * DEGREE)]));
  }

  Object.assign(Render, { linearRgb, bakeMaps, ballLook, paintBallMark, BallMarks, cueMarkAxes });
})(window);
