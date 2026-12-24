(function (global) {
  'use strict';

  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { createPrograms, ColourTarget, MultisampleTarget, SCREEN_VERTEX } = Render;

  // The scene is drawn into a multisampled buffer, resolved, and finished on
  // its way to the screen: the glow a lens adds around lamps, tone mapping, a
  // little falloff to the corners and dither against banding.  Without
  // floating-point targets (or on a software renderer) the scene shaders tone
  // map themselves and the last pass only copies.
  const HEAD = `#version 300 es
    precision highp float;
    precision highp sampler2D;
    in vec2 vUV;
    out vec4 outColor;
    uniform sampler2D uScene;
    uniform vec2 uTexel;
  `;

  const SOURCES = {
    // 13 taps (Jimenez 2014).  The first level also undoes the squeeze the
    // scene was stored with, and keeps single bright pixels from flickering.
    shrink: `${HEAD}
      uniform bool uFirst;
      vec3 tap(float x, float y) {
        vec3 c = texture(uScene, vUV + uTexel * vec2(x, y)).rgb;
        if (!uFirst) return c;
        c /= max(1.0 - max(c.r, max(c.g, c.b)), 0.02);
        return c / (1.0 + 0.25 * max(c.r, max(c.g, c.b)));
      }
      void main() {
        vec3 inner = tap(-1., -1.) + tap(1., -1.) + tap(-1., 1.) + tap(1., 1.);
        vec3 edges = tap(-2., 0.) + tap(2., 0.) + tap(0., -2.) + tap(0., 2.);
        vec3 corners = tap(-2., -2.) + tap(2., -2.) + tap(-2., 2.) + tap(2., 2.);
        outColor = vec4(inner * 0.125 + edges * 0.0625 + corners * 0.03125 + tap(0., 0.) * 0.125, 1.0);
      }`,
    // 3 x 3 tent, added onto the next larger level.
    grow: `${HEAD}
      void main() {
        vec3 c = texture(uScene, vUV).rgb * 4.0;
        for (int i = -1; i <= 1; i += 2) {
          c += 2.0 * (texture(uScene, vUV + uTexel * vec2(i, 0)).rgb + texture(uScene, vUV + uTexel * vec2(0, i)).rgb);
          c += texture(uScene, vUV + uTexel * vec2(i, i)).rgb + texture(uScene, vUV + uTexel * vec2(i, -i)).rgb;
        }
        outColor = vec4(c / 16.0, 1.0);
      }`,
    finish: `${HEAD}
      uniform sampler2D uGlow;
      uniform bool uHdr;
      uniform float uAspect;
      vec3 toneMap(vec3 c) {
        float peak = max(c.r, max(c.g, c.b));
        if (peak < 0.8) return c;
        float next = 1.0 - 0.04 / (peak - 0.6);
        return mix(c * next / peak, vec3(next), 1.0 - 1.0 / (0.15 * (peak - next) + 1.0));
      }
      void main() {
        vec3 c = texture(uScene, vUV).rgb;
        if (uHdr) {
          c /= max(1.0 - max(c.r, max(c.g, c.b)), 0.02);
          c = mix(c, texture(uGlow, vUV).rgb, 0.055);
          vec2 q = (vUV - 0.5) * vec2(min(uAspect, 1.9), 1.0);
          c *= 1.0 - 0.32 * smoothstep(0.25, 1.15, dot(q, q));
          c = pow(toneMap(c), vec3(1.0 / 2.2));
        }
        float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        outColor = vec4(c + (grain - 0.5) / 255.0, 1.0);
      }`,
  };

  class Post {
    constructor(gl, allowHdr) {
      this.gl = gl;
      // Some phones only render to half floats; some drivers advertise what
      // they then cannot complete.  Try it on a few pixels before relying on it.
      const floats = allowHdr && (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
      this.hdr = Boolean(floats && this.samplesFor(gl.RGBA16F));
      const internal = this.hdr ? gl.RGBA16F : gl.RGBA8;
      this.maxSamples = this.samplesFor(internal) || 1;
      this.programs = createPrograms(gl, Object.fromEntries(Object.entries(SOURCES).map(([name, fragment]) => [name, { vertex: SCREEN_VERTEX, fragment }])));
      const colour = { internal, format: gl.RGBA, type: this.hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE };
      this.scene = new MultisampleTarget(gl, internal, this.maxSamples);
      this.resolved = new ColourTarget(gl, colour);
      this.glow = this.hdr ? Array.from({ length: 5 }, () => new ColourTarget(gl, colour)) : [];
      this.vao = gl.createVertexArray();
    }

    // The most samples up to four that a scene buffer of this format really
    // supports; 0 if it cannot be drawn to at all.
    samplesFor(internal) {
      const { gl } = this, offered = gl.getInternalformatParameter(gl.RENDERBUFFER, internal, gl.SAMPLES) || [];
      for (const samples of [...offered, 0].filter((n) => n <= 4).sort((a, b) => b - a)) {
        const probe = new MultisampleTarget(gl, internal, samples);
        probe.resize(4, 4);
        const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(probe.framebuffer); gl.deleteRenderbuffer(probe.colour); gl.deleteRenderbuffer(probe.depth);
        if (complete) return Math.max(samples, 1);
      }
      return 0;
    }

    begin(width, height) {
      const { gl } = this;
      // Four samples per pixel, two where pixels are already tiny and many.
      const samples = width * height > 5.5e6 ? Math.min(2, this.maxSamples) : this.maxSamples;
      this.scene.resize(width, height, samples);
      this.resolved.resize(width, height);
      this.glow.forEach((level, i) => level.resize(Math.max(1, width >> (i + 1)), Math.max(1, height >> (i + 1))));
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.framebuffer);
      gl.viewport(0, 0, width, height);
    }

    pass(name, source, target, uniforms = {}) {
      const { gl } = this, { program, uniforms: at } = this.programs[name];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
      gl.viewport(0, 0, target ? target.width : source.width, target ? target.height : source.height);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.texture);
      gl.uniform1i(at.uScene, 0);
      if (at.uTexel) gl.uniform2f(at.uTexel, 1 / source.width, 1 / source.height);
      Object.entries(uniforms).forEach(([key, value]) => { if (at[key]) gl.uniform1f(at[key], value); });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    finish() {
      const { gl, glow, resolved, scene } = this;
      scene.resolve(resolved);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
      gl.bindVertexArray(this.vao);
      const { shrink, finish } = this.programs;
      if (this.hdr) {
        glow.forEach((level, i) => {
          gl.useProgram(shrink.program);
          gl.uniform1i(shrink.uniforms.uFirst, i === 0 ? 1 : 0);
          this.pass('shrink', i ? glow[i - 1] : resolved, level);
        });
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        gl.blendColor(0, 0, 0, 0.6);
        for (let i = glow.length - 1; i > 0; i -= 1) this.pass('grow', glow[i], glow[i - 1]);
        gl.disable(gl.BLEND);
      }
      gl.useProgram(finish.program);
      gl.uniform1i(finish.uniforms.uHdr, this.hdr ? 1 : 0);
      gl.uniform1i(finish.uniforms.uGlow, 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.hdr ? glow[0].texture : null);
      this.pass('finish', resolved, null, { uAspect: resolved.width / resolved.height });
      gl.bindVertexArray(null);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    }
  }

  Object.assign(Render, { Post });
})(window);
