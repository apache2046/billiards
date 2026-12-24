(function (global) {
  'use strict';

  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};

  // Thin helpers over WebGL 2.  Nothing in here knows about billiards.

  function compile(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  }

  // Build many programs at once: { name: { vertex, fragment } }.  Drivers
  // compile in parallel as long as nobody asks for a result in between, so
  // every status is read at the end.
  function createPrograms(gl, sources) {
    const pending = Object.entries(sources).map(([name, { vertex, fragment }]) => {
      const program = gl.createProgram();
      const shaders = [compile(gl, gl.VERTEX_SHADER, vertex), compile(gl, gl.FRAGMENT_SHADER, fragment)];
      shaders.forEach((shader) => gl.attachShader(program, shader));
      gl.linkProgram(program);
      return { name, program, shaders };
    });
    const programs = {};
    pending.forEach(({ name, program, shaders }) => {
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = shaders.map((shader) => gl.getShaderInfoLog(shader)).filter(Boolean).join('\n') || gl.getProgramInfoLog(program);
        throw new Error(`WebGL program "${name}": ${log}`);
      }
      shaders.forEach((shader) => gl.deleteShader(shader));
      const uniforms = {};
      for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i += 1) {
        const uniform = gl.getActiveUniform(program, i).name;
        uniforms[uniform.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, uniform);
      }
      programs[name] = { program, uniforms };
    });
    return programs;
  }

  // One std140 block shared by all programs.  Members are only ever vec4s and
  // mat4s, so offsets are plain sums and nothing is padded.
  class UniformBlock {
    constructor(gl, name, members, binding = 0) {
      Object.assign(this, { gl, name, binding, offsets: new Map() });
      let floats = 0;
      members.forEach(([member, type, count = 1]) => {
        this.offsets.set(member, floats);
        floats += (type === 'mat4' ? 16 : 4) * count;
      });
      this.data = new Float32Array(floats);
      this.buffer = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER, this.buffer);
      gl.bufferData(gl.UNIFORM_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, binding, this.buffer);
    }

    static source(name, members) {
      const lines = members.map(([member, type, count]) => `  ${type} ${member}${count ? `[${count}]` : ''};`);
      return `layout(std140) uniform ${name} {\n${lines.join('\n')}\n};\n`;
    }

    attach({ program }) {
      const index = this.gl.getUniformBlockIndex(program, this.name);
      if (index !== this.gl.INVALID_INDEX) this.gl.uniformBlockBinding(program, index, this.binding);
    }

    set(member, values, index = 0) {
      this.data.set(values, this.offsets.get(member) + index * 4);
    }

    upload() {
      const { gl } = this;
      gl.bindBuffer(gl.UNIFORM_BUFFER, this.buffer);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.data);
    }
  }

  // Attribute slots every mesh shader uses: 0 position, 1 normal, 2 uv.
  function createMesh(gl, { positions, normals, uvs, indices }) {
    const count = positions.length / 3, data = new Float32Array(count * 8);
    for (let i = 0; i < count; i += 1) {
      data.set([positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2],
        normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2], uvs[i * 2], uvs[i * 2 + 1]], i * 8);
    }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    [[0, 3, 0], [1, 3, 12], [2, 2, 24]].forEach(([slot, size, offset]) => {
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, gl.FLOAT, false, 32, offset);
    });
    const wide = count > 65535;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, wide ? new Uint32Array(indices) : new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, count: indices.length, type: wide ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
  }

  // Inverse-transpose of the model matrix's 3x3, via the cofactor matrix (the
  // determinant is dropped because the shaders renormalise).  Keeps lighting
  // right for tapered cones under uneven scale.
  function normalMatrix(m, out = new Float32Array(9)) {
    const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
    out[0] = e * i - f * h; out[1] = f * g - d * i; out[2] = d * h - e * g;
    out[3] = c * h - b * i; out[4] = a * i - c * g; out[5] = b * g - a * h;
    out[6] = b * f - c * e; out[7] = c * d - a * f; out[8] = a * e - b * d;
    return out;
  }

  // A colour texture with a framebuffer around it, resized on demand.
  class ColourTarget {
    constructor(gl, { internal, format, type, filter = gl.LINEAR }) {
      Object.assign(this, { gl, internal, format, type, width: 0, height: 0, texture: gl.createTexture(), framebuffer: gl.createFramebuffer() });
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    resize(width, height) {
      if (this.width === width && this.height === height) return;
      const { gl } = this;
      Object.assign(this, { width, height });
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, this.internal, width, height, 0, this.format, this.type, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
    }
  }

  // Colour and depth renderbuffers, multisampled, resolved into a target.
  class MultisampleTarget {
    constructor(gl, internal, samples) {
      Object.assign(this, { gl, internal, samples, width: 0, height: 0, framebuffer: gl.createFramebuffer(), colour: gl.createRenderbuffer(), depth: gl.createRenderbuffer() });
    }

    resize(width, height, samples = this.samples) {
      if (this.width === width && this.height === height && this.samples === samples) return;
      const { gl } = this;
      Object.assign(this, { width, height, samples });
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
      [[this.colour, this.internal, gl.COLOR_ATTACHMENT0], [this.depth, gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT]].forEach(([buffer, internal, attachment]) => {
        gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, internal, width, height);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, buffer);
      });
    }

    resolve(target) {
      const { gl, width, height } = this;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.framebuffer);
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  // One triangle that covers the screen, from gl_VertexID alone.
  const SCREEN_VERTEX = `#version 300 es
    out vec2 vUV;
    void main() {
      vUV = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(vUV * 2.0 - 1.0, 0.0, 1.0);
    }
  `;

  Object.assign(Render, { createPrograms, UniformBlock, createMesh, normalMatrix, ColourTarget, MultisampleTarget, SCREEN_VERTEX });
})(window);
