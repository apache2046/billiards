(function (global) {
  'use strict';

  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { PRELUDE } = Render;

  // Guide lines that lie in the scene: ribbons of constant screen width that
  // the balls and cushions hide like anything else on the table.
  //
  // A line is { points: [{ x, y, z }], colour: [r, g, b] linear, opacity,
  // width (CSS px), dash: [on, off] in metres | null, glow, fade }, and a dot
  // { x, y, z, colour, opacity, size (CSS px), ring }.

  const LINE_VERTEX = `
    layout(location = 0) in vec3 aPrevious;
    layout(location = 1) in vec3 aPoint;
    layout(location = 2) in vec3 aNext;
    layout(location = 3) in vec2 aSide;   // -1 or 1, metres along the line
    uniform vec4 uRibbon;                 // viewport in CSS px, half width with feather, length
    out float vSide;
    out float vAlong;
    vec2 onScreen(vec4 clip) { return clip.xy / max(clip.w, 0.02) * uRibbon.xy * 0.5; }
    void main() {
      vec4 clip = uViewProjection * vec4(aPoint, 1.0);
      vec2 here = onScreen(clip);
      vec2 a = here - onScreen(uViewProjection * vec4(aPrevious, 1.0)), b = onScreen(uViewProjection * vec4(aNext, 1.0)) - here;
      a = length(a) > 1e-3 ? normalize(a) : vec2(0.0);
      b = length(b) > 1e-3 ? normalize(b) : a;
      if (a == vec2(0.0)) a = b;
      vec2 tangent = length(a + b) > 0.2 ? normalize(a + b) : a, normal = vec2(-tangent.y, tangent.x);
      float mitre = 1.0 / max(dot(normal, vec2(-a.y, a.x)), 0.55);
      clip.xy += normal * aSide.x * uRibbon.z * mitre * 2.0 / uRibbon.xy * clip.w;
      gl_Position = clip;
      vSide = aSide.x;
      vAlong = aSide.y;
    }
  `;

  const DOT_VERTEX = `
    layout(location = 0) in vec3 aPosition;
    layout(location = 1) in vec4 aColour;
    layout(location = 2) in vec2 aShape;  // diameter in device px, ring
    out vec4 vColour;
    out vec2 vShape;
    void main() {
      gl_Position = uViewProjection * vec4(aPosition, 1.0);
      gl_PointSize = aShape.x + 2.0;
      vColour = aColour;
      vShape = aShape;
    }
  `;

  const PRESENT = `
    out vec4 outColor;
    void show(vec3 colour, float alpha) {
#ifdef HDR
      outColor = vec4(colour / (1.0 + max(colour.r, max(colour.g, colour.b))), alpha);
#else
      outColor = vec4(pow(colour, vec3(1.0 / 2.2)), alpha);
#endif
    }
  `;

  const LINE_FRAGMENT = `
    in float vSide;
    in float vAlong;
    uniform vec4 uRibbon;
    uniform vec4 uColour;
    uniform vec4 uStroke;   // half width in px, dash on, dash period, glow
    uniform float uFade;    // opacity left at the far end
    void main() {
      float d = abs(vSide) * uRibbon.z;
      float core = 1.0 - smoothstep(uStroke.x - 0.6, uStroke.x + 0.6, d);
      if (uStroke.z > 0.0) {
        float soft = max(fwidth(vAlong), 1e-5), t = mod(vAlong, uStroke.z);
        core *= smoothstep(-soft, soft, t) * (1.0 - smoothstep(uStroke.y - soft, uStroke.y + soft, t));
      }
      float halo = uStroke.w * exp(-pow(d / (0.45 * uRibbon.z), 2.0));
      show(uColour.rgb, uColour.a * max(core, halo) * mix(1.0, uFade, clamp(vAlong / max(uRibbon.w, 1e-3), 0.0, 1.0)));
    }
  `;

  const DOT_FRAGMENT = `
    in vec4 vColour;
    in vec2 vShape;
    void main() {
      float size = vShape.x + 2.0, d = length(gl_PointCoord - 0.5) * size, r = 0.5 * vShape.x;
      float disc = 1.0 - smoothstep(r - 0.7, r + 0.7, d);
      if (vShape.y > 0.0) disc *= smoothstep(r - vShape.y - 0.7, r - vShape.y + 0.7, d);
      show(vColour.rgb, vColour.a * disc);
    }
  `;

  function lineSources(hdr) {
    const head = `#version 300 es\n${hdr ? '#define HDR\n' : ''}${PRELUDE}`;
    return {
      line: { vertex: head + LINE_VERTEX, fragment: head + PRESENT + LINE_FRAGMENT },
      dot: { vertex: head + DOT_VERTEX, fragment: head + PRESENT + DOT_FRAGMENT },
    };
  }

  // A cushion turns a path sharply; split it there so no mitre spikes.
  function splitAtCorners(points) {
    const runs = [[points[0]]];
    for (let i = 1; i < points.length; i += 1) {
      const run = runs.at(-1), p = points[i], q = run.at(-1);
      if (Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 1e-4) continue;
      run.push(p);
      const next = points[i + 1];
      if (!next) continue;
      const ax = p.x - q.x, az = p.z - q.z, bx = next.x - p.x, bz = next.z - p.z;
      if (ax * bx + az * bz < 0.75 * Math.hypot(ax, az) * Math.hypot(bx, bz)) runs.push([p]);
    }
    return runs.filter((run) => run.length > 1);
  }

  class GuideLines {
    constructor(gl) {
      this.gl = gl;
      const layout = (attributes, stride) => {
        const vao = gl.createVertexArray(), buffer = gl.createBuffer();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        attributes.forEach(([slot, size, offset]) => {
          gl.enableVertexAttribArray(slot);
          gl.vertexAttribPointer(slot, size, gl.FLOAT, false, stride * 4, offset * 4);
        });
        gl.bindVertexArray(null);
        return { vao, buffer };
      };
      this.ribbons = layout([[0, 3, 0], [1, 3, 3], [2, 3, 6], [3, 2, 9]], 11);
      this.points = layout([[0, 3, 0], [1, 4, 3], [2, 2, 7]], 9);
      this.batches = []; this.dotCount = 0; this.source = null;
    }

    // Upload a set of guides; `guides` is replaced, never changed in place.
    set(guides, pixelRatio) {
      if (guides === this.source && pixelRatio === this.pixelRatio) return;
      Object.assign(this, { source: guides, pixelRatio, batches: [], dotCount: 0 });
      if (!guides) return;
      const { gl } = this, vertices = [];
      guides.lines.forEach((line) => {
        if (line.points.length < 2) return;
        let along = 0;
        const runs = splitAtCorners(line.points), spans = [];
        runs.forEach((run) => {
          const first = vertices.length / 11;
          run.forEach((p, i) => {
            const a = run[Math.max(0, i - 1)], b = run[Math.min(run.length - 1, i + 1)];
            if (i) along += Math.hypot(p.x - a.x, p.y - a.y, p.z - a.z);
            [-1, 1].forEach((side) => vertices.push(a.x, a.y, a.z, p.x, p.y, p.z, b.x, b.y, b.z, side, along));
          });
          spans.push([first, run.length * 2]);
        });
        if (spans.length) this.batches.push({ line, spans, length: along });
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ribbons.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
      const dots = guides.dots.flatMap((d) => [d.x, d.y, d.z, ...d.colour, d.opacity, d.size * pixelRatio, (d.ring || 0) * pixelRatio]);
      this.dotCount = guides.dots.length;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.points.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(dots), gl.DYNAMIC_DRAW);
    }

    draw(programs, width, height) {
      const { gl } = this;
      if (this.batches.length) {
        const { program, uniforms: u } = programs.line;
        gl.useProgram(program);
        gl.bindVertexArray(this.ribbons.vao);
        this.batches.forEach(({ line, spans, length }) => {
          const half = line.width / 2, glow = line.glow || 0, reach = half + (glow ? 6 : 1.2);
          gl.uniform4f(u.uRibbon, width, height, reach, length);
          gl.uniform4f(u.uColour, ...line.colour, line.opacity ?? 1);
          gl.uniform4f(u.uStroke, half, line.dash ? line.dash[0] : 0, line.dash ? line.dash[0] + line.dash[1] : 0, glow);
          gl.uniform1f(u.uFade, line.fade ?? 1);
          spans.forEach(([first, count]) => gl.drawArrays(gl.TRIANGLE_STRIP, first, count));
        });
      }
      if (this.dotCount) {
        gl.useProgram(programs.dot.program);
        gl.bindVertexArray(this.points.vao);
        gl.drawArrays(gl.POINTS, 0, this.dotCount);
      }
      gl.bindVertexArray(null);
    }
  }

  Object.assign(Render, { lineSources, splitAtCorners, GuideLines });
})(window);
