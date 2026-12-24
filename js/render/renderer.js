(function (global) {
  'use strict';

  const { Mat4, clamp, lerp } = global.BilliardsMath;
  const { snookerSpots } = global.BilliardsPhysics;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const {
    createPrograms, createMesh, UniformBlock, FRAME, MAX_BALLS, HALL, CARPET, SHARED_MESHES, geometry,
    surfaceSources, lineSources, bakeMaps, BallMarks, GuideLines, OccluderGrid, Post,
    lampRig, tableModel, pocketNest, canopyParts, stickPose, stickParts, cameraPose, blendPoses, cameraMatrices, clampZoom,
    linearRgb, ballLook, cueMarkAxes,
  } = Render;

  const UNITS = { uDetail: 0, uOccluders: 1, uMarks: 2 };
  const TURN_MS = 620, WALK_MS = 950;
  const GHOST_TINT = [0.80, 1.0, 0.93];

  // Owns the canvas: what to draw, where from, and when a frame can be reused.
  class BilliardsRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('WebGL 2 unavailable');
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      this.rendererName = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      // Software WebGL is a compatibility path: the same lighting, drawn below
      // native resolution without the finishing passes.
      this.softwareRenderer = /swiftshader|llvmpipe|software/i.test(this.rendererName);
      this.resolutionScale = this.softwareRenderer ? 0.8 : 1;
      this.post = new Post(gl, !this.softwareRenderer);

      this.programs = createPrograms(gl, { ...surfaceSources(this.post.hdr), ...lineSources(this.post.hdr) });
      this.frame = new UniformBlock(gl, 'Frame', FRAME);
      Object.values(this.programs).forEach((entry) => {
        this.frame.attach(entry);
        gl.useProgram(entry.program);
        Object.entries(UNITS).forEach(([name, unit]) => { if (entry.uniforms[name]) gl.uniform1i(entry.uniforms[name], unit); });
      });
      const filter = !this.softwareRenderer && gl.getExtension('EXT_texture_filter_anisotropic');
      const anisotropy = filter && { pname: filter.TEXTURE_MAX_ANISOTROPY_EXT, value: Math.min(8, gl.getParameter(filter.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) };
      this.maps = bakeMaps(gl, this.softwareRenderer ? 256 : 512, anisotropy);
      this.marks = new BallMarks(gl, this.softwareRenderer ? 256 : 512, anisotropy);
      this.guides = new GuideLines(gl);
      this.shared = Object.fromEntries(Object.entries(SHARED_MESHES).map(([name, make]) => [name, createMesh(gl, make())]));
      this.shared.sphere = createMesh(gl, this.softwareRenderer ? geometry.sphereGeometry(30, 44) : geometry.sphereGeometry(56, 84));
      this.models = new Map();

      Object.assign(this, {
        table: null, tableTheme: 'club', ballStyle: 'tv',
        cameraMode: 'perspective', zoom: 1, orbit: null, address: null, pose: null, shown: null, turn: null, pace: null, quality: { trial: null, settled: false, calm: 0, patience: 20 },
        viewProjection: Mat4.identity(), cameraPosition: { x: 0, y: 2.2, z: 2.1 },
        cssWidth: 1, cssHeight: 1, devicePixelRatio: 1, lastRenderSignature: null,
      });
    }

    // ---- What is on show

    setTable(table) {
      this.table = table;
      this.zoom = 1;
      this.lamp = lampRig(table);
      this.canopy = canopyParts(this.lamp);
      if (this.occluders) this.gl.deleteTexture(this.occluders.texture);
      this.occluders = new OccluderGrid(this.gl, table);
      this.updateCamera();
    }

    setBallStyle(style) {
      this.ballStyle = style === 'palladium' ? 'palladium' : 'tv';
    }

    // Parts and meshes of the current table in the current colours.
    model() {
      const key = `${this.table.style}:${this.tableTheme}`;
      if (!this.models.has(key)) {
        const model = tableModel(this.table, this.tableTheme), same = [...this.models.values()].find((m) => m.style === this.table.style);
        const meshes = same ? same.meshes : Object.fromEntries(Object.entries(model.meshes).map(([name, mesh]) => [name, createMesh(this.gl, mesh)]));
        // Grouped by material and map, so a frame switches programs rarely.
        const parts = model.parts.sort((a, b) => `${a.material}${a.detail}`.localeCompare(`${b.material}${b.detail}`));
        this.models.set(key, { ...model, meshes, parts, style: this.table.style });
      }
      return this.models.get(key);
    }

    // ---- Camera

    // Turn the view to another mode; `animate: false` cuts straight to it.
    setCameraMode(mode, { animate = true } = {}) {
      if (mode === this.cameraMode) return;
      const from = this.shown;
      this.cameraMode = mode; this.zoom = 1; this.orbit = null;
      this.updateCamera();
      if (animate) this.turnFrom(from, TURN_MS);
    }

    setZoom(factor) {
      this.zoom = clampZoom(this.zoom * factor);
      this.updateCamera();
    }

    // CAD-style turntable orbit: the first grab adopts the current pose, so
    // there is no jump; drags then steer yaw and pitch around the target.
    orbitBy(dx, dy) {
      if (this.cameraMode === 'top' || !this.pose) return false;
      const player = this.cameraMode === 'player';
      if (!this.orbit) this.orbit = { yaw: player ? 0 : this.pose.yaw, pitch: this.pose.pitch };
      this.orbit.yaw -= dx * 0.0052;
      this.orbit.pitch = Math.max(player ? 0.12 : 0.10, Math.min(1.50, this.orbit.pitch + dy * 0.0052));
      this.updateCamera();
      return true;
    }

    resetOrbit() {
      const had = Boolean(this.orbit);
      this.orbit = null; this.zoom = 1;
      this.updateCamera();
      return had;
    }

    // Where the player stands: { x, z, direction } of cue ball and stroke.
    // Trimming the aim turns the head; a shot from somewhere else is a walk
    // round the table.
    setAddress(address) {
      const old = this.address;
      this.address = address;
      if (this.cameraMode !== 'player' || !address) return;
      const d = address.direction;
      if (old && old.x === address.x && old.z === address.z && old.direction.x === d.x && old.direction.z === d.z) return;
      this.pose = this.wantedPose();
      if (!this.pose || this.turn) return;
      const elsewhere = !old || Math.hypot(address.x - old.x, address.z - old.z) > 0.08 || old.direction.x * d.x + old.direction.z * d.z < 0.92;
      const from = this.shown;
      this.aim(this.pose);
      if (elsewhere) this.turnFrom(from, WALK_MS);
    }

    wantedPose() {
      if (!this.table || !this.cssWidth || !this.cssHeight) return null;
      return cameraPose({ mode: this.cameraMode, table: this.table, aspect: this.cssWidth / this.cssHeight, zoom: this.zoom, orbit: this.orbit, address: this.address });
    }

    // Cut to the pose the current mode, zoom and orbit ask for.
    updateCamera() {
      this.pose = this.wantedPose();
      this.turn = null;
      if (this.pose) this.aim(this.pose);
    }

    aim(pose) {
      const { eye, viewProjection } = cameraMatrices(pose, this.cssWidth / this.cssHeight);
      Object.assign(this, { shown: pose, cameraPosition: eye, viewProjection });
    }

    turnFrom(from, ms) {
      if (!from || this.softwareRenderer) return;
      this.turn = { from, ms, started: performance.now() };
      this.aim(from);
    }

    advanceTurn() {
      if (!this.turn) return;
      const t = Math.min(1, (performance.now() - this.turn.started) / this.turn.ms);
      if (t < 1) this.aim(blendPoses(this.turn.from, this.pose, t * t * t * (t * (6 * t - 15) + 10)));
      else { this.turn = null; this.aim(this.pose); }
    }

    resize() {
      const { canvas } = this;
      // At least 1.4 pixels per CSS pixel: thin gold lines and distant balls
      // look stepped on an ordinary screen even with multisampling.
      const native = Math.min(global.devicePixelRatio || 1, 2), ratio = Math.max(0.65, (this.softwareRenderer ? native : Math.max(native, 1.4)) * this.resolutionScale);
      const width = Math.max(1, Math.round(canvas.clientWidth * ratio)), height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const cssWidth = canvas.clientWidth || width / ratio, cssHeight = canvas.clientHeight || height / ratio;
      this.devicePixelRatio = ratio;
      if (cssWidth === this.cssWidth && cssHeight === this.cssHeight) return;
      Object.assign(this, { cssWidth, cssHeight });
      this.updateCamera();
    }

    // A machine that cannot keep up gets fewer pixels rather than fewer
    // frames, judged over 45 consecutive frames so that a single stall changes
    // nothing.  If fewer pixels buy no time (a display held at 30 Hz, a busy
    // processor), the sharp picture returns at once and stays.  If the trouble
    // passes, it returns step by step after a quarter of a minute, or up to two
    // minutes if it had to go again before: the picture must not pulse.
    keepPace() {
      const now = performance.now(), pace = this.pace || { last: now, slow: 0, frames: 0, time: 0 }, gap = now - pace.last;
      pace.last = now;
      if (gap > 0 && gap < 250) { pace.frames += 1; pace.time += gap; if (gap > 26) pace.slow += 1; }
      this.pace = pace;
      if (pace.frames < 45) return;
      const { quality } = this, average = pace.time / pace.frames, struggling = pace.slow > 30, before = quality.trial;
      pace.frames = pace.slow = pace.time = 0;
      quality.trial = null;
      if (before && average > 0.9 * before.average) { this.resolutionScale = before.scale; quality.settled = true; }
      if (quality.settled || this.softwareRenderer) return;
      if (struggling) {
        if (quality.calm < 0) quality.patience = Math.min(160, quality.patience * 2);
        quality.calm = 0;
        if (this.resolutionScale <= 0.55) return;
        quality.trial = { average, scale: this.resolutionScale };
        this.resolutionScale *= 0.8;
      } else if (this.resolutionScale < 1 && (quality.calm += 1) >= quality.patience) {
        quality.calm = -4;   // on probation: too much shows at once
        this.resolutionScale = Math.min(1, this.resolutionScale / 0.8);
      }
    }

    // ---- A frame

    // options: { showCue, stroke: { ball, direction, elevation, pullback, tipX,
    // tipY }, guides, ghost: { x, z }, poses: Map(id -> { x, y, z }) }
    render(world, options = {}) {
      this.resize();
      if (this.table !== world.table) this.setTable(world.table);
      this.advanceTurn();
      // Keep the last frame while nothing it shows has changed: an idle table
      // costs nothing, every moving pose still gets a fresh one.
      const { stroke, ghost, poses } = options, stick = options.showCue && stroke ? stroke : null;
      const signature = [this.canvas.width, this.canvas.height, world.mode, this.tableTheme, this.ballStyle, ...this.viewProjection,
        stick && [stick.ball.x, stick.ball.z, stick.direction.x, stick.direction.z, stick.elevation, stick.pullback, stick.tipX, stick.tipY],
        world.cueType, world.tipType, ghost && [ghost.x, ghost.z], options.guides ? options.guides.id : 0,
        ...world.balls.map((b) => { const p = poses?.get(b.id) || b.pos; return [b.id, b.color, p.x, p.y ?? b.posY, p.z, b.pocketed, b.sinkDepth, ...b.rotation]; }),
      ].join('|');
      // (A frame with streaks in it is drawn once more, sharp, if all stops.)
      if (signature === this.lastRenderSignature && !this.streaked) { this.pace = null; return; }
      this.lastRenderSignature = signature;
      this.keepPace();

      const { gl, post, canvas } = this;
      const model = this.model(), cue = stick ? stickPose(world, stick) : null;
      const { count, streaks } = this.beginFrame(world, model, cue, poses);
      this.streaked = streaks.length > 0;
      post.begin(canvas.width, canvas.height);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.enable(gl.CULL_FACE); gl.disable(gl.BLEND);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.occluders.texture);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.marks.texture);
      gl.activeTexture(gl.TEXTURE0);
      this.current = null;

      // Nearest first: the balls, then the table, then the floor behind it.
      if (count) {
        this.use('ball');
        gl.bindVertexArray(this.shared.sphere.vao);
        gl.drawElementsInstanced(gl.TRIANGLES, this.shared.sphere.count, this.shared.sphere.type, 0, count);
      }
      if (cue) stickParts(cue).forEach((part) => this.draw(part, this.coneMesh(part.ratio)));
      model.parts.forEach((part) => this.draw(part, model.meshes[part.mesh] || this.shared[part.mesh]));
      this.backdrop();
      if (this.cameraPosition.y < this.lamp.height - 0.03) this.canopy.forEach((part) => this.draw(part, this.shared.cube));

      // Guides and the ghost ball lie in the scene but never hide anything.
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
      gl.disable(gl.CULL_FACE);
      if (streaks.length) {
        const u = this.use('streak');
        gl.bindVertexArray(this.post.vao);
        streaks.forEach(({ slot, from, spin }) => {
          gl.uniform4f(u.uFrom, from.x, from.y, from.z, 0);
          gl.uniform4f(u.uSpin, ...spin);
          gl.uniform1i(u.uIndex, slot);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        });
      }
      this.guides.set(options.guides || null, this.devicePixelRatio);
      this.guides.draw(this.programs, this.cssWidth, this.cssHeight);
      gl.enable(gl.CULL_FACE);
      this.current = null;
      if (ghost) {
        const R = world.params.radius, sphere = Mat4.translationScale({ x: ghost.x, y: R, z: ghost.z }, { x: R, y: R, z: R });
        this.draw({ material: 'ghost', model: sphere, normal: Render.normalMatrix(sphere), tint: [...GHOST_TINT, 0.62], finish: [0, 0, 0, 0], cut: false, detail: null }, this.shared.sphere);
      }
      gl.bindVertexArray(null);
      gl.depthMask(true); gl.disable(gl.BLEND);
      post.finish();
    }

    // Upload what the shaders need to know about this frame; returns how many
    // balls are on show.
    beginFrame(world, model, cue, poses) {
      const { frame, lamp, ballStyle } = this, t = world.table, { x, y, z } = this.cameraPosition;
      frame.set('uViewProjection', this.viewProjection);
      frame.set('uCamera', [x, y, z, 0]);
      frame.set('uBed', [t.width / 2, t.height / 2, t.railWidth, t.railTopHeight]);
      t.pockets.forEach((p, i) => {
        frame.set('uPocket', [p.x, p.z, p.radiusAlong, p.radiusAcross], i);
        frame.set('uPocketAxis', [p.outward.x, p.outward.z, 0, 0], i);
      });
      frame.set('uLamp', [lamp.height, lamp.radiance, lamp.norm, lamp.panels.length]);
      frame.set('uLampOutline', lamp.outline);
      lamp.panels.forEach((panel, i) => frame.set('uLampPanel', panel, i));
      frame.set('uLampSpread', [...lamp.spread, 0, 0]);
      lamp.hall.forEach((panel, i) => frame.set('uHallLamp', panel, i));
      frame.set('uHall', [...HALL, 0]);
      frame.set('uCloth', [...model.cloth, 1]);
      frame.set('uWood', [...model.wood, 1]);
      frame.set('uCarpet', [...CARPET, 1]);
      frame.set('uGrid', [this.occluders.x0, this.occluders.z0, 1 / this.occluders.cell, 0]);

      const { still, moving } = this.expose(world, poses);
      let cueSlot = -1;
      [...still, ...moving].forEach(({ ball, x, y, z }, slot) => {
        const look = ballLook(ball, ballStyle);
        if (ball.kind === 'cue') cueSlot = slot;
        frame.set('uBall', [x, y, z, ball.radius], slot);
        frame.set('uBallBody', [...linearRgb(look.body), look.edge], slot);
        frame.set('uBallBand', [...linearRgb(look.ivory), this.marks.layer(ball, ballStyle, look.mark)], slot);
        frame.set('uBallTurn', ball.rotation, slot);
      });
      const shown = [...still, ...moving];
      this.marks.refresh();
      // Nets let the light through, leather boots hardly any.
      frame.set('uCount', [shown.length, cueSlot, t.style === 'pool' ? 17 : 8.5, 0]);
      frame.set('uCueInk', [...linearRgb(ballStyle === 'palladium' ? '#1a181b' : '#b3332c'), 1]);
      cueMarkAxes(ballStyle).forEach((axis, i) => frame.set('uCueAxis', [...axis, 0], i));
      frame.set('uCueTip', cue ? [cue.tip.x, cue.tip.y, cue.tip.z, cue.tipRadius] : [0, 0, 0, 0]);
      frame.set('uCueButt', cue ? [cue.butt.x, cue.butt.y, cue.butt.z, cue.buttRadius] : [0, 0, 0, -1]);
      this.occluders.fill(shown, cue);
      this.markings(t);
      frame.upload();
      return { count: still.length, streaks: moving.map((entry, i) => ({ ...entry, slot: still.length + i })) };
    }

    // Balls on show, split by whether they cross more than a couple of pixels
    // while the shutter is open: half of the time since the last frame, like a
    // film camera's.  A streaked ball is placed half way along its path.
    expose(world, poses) {
      const still = [], moving = [], now = performance.now(), last = this.exposure;
      const gap = last && this.post.hdr ? now - last.time : Infinity, seen = new Map(), nest = pocketNest(world);
      for (const ball of world.balls) {
        if (still.length + moving.length >= MAX_BALLS) break;
        const rest = nest.get(ball.id);
        if (ball.pocketed && !rest && (!ball.sinkTarget || ball.sinkDepth >= 0.22)) continue;
        const p = poses?.get(ball.id) || ball.pos, radius = ball.radius;
        const end = { x: p.x, y: radius + (p.y ?? ball.posY ?? 0), z: p.z };
        if (rest) {
          // On its way down it settles into its place on the pile.
          const t = clamp(ball.sinkDepth / (radius - rest.y), 0, 1);
          Object.assign(end, { x: lerp(end.x, rest.x, t * t), y: Math.max(end.y, rest.y), z: lerp(end.z, rest.z, t * t) });
        }
        const before = gap < 60 && last.seen.get(ball.id);
        seen.set(ball.id, { ...end, time: world.time });
        const step = before ? Math.hypot(end.x - before.x, end.y - before.y, end.z - before.z) : 0;
        if (step < 0.4 * radius || step > 0.6) { still.push({ ball, ...end, radius }); continue; }
        const from = { x: (end.x + before.x) / 2, y: (end.y + before.y) / 2, z: (end.z + before.z) / 2 };
        const w = ball.omega, rate = Math.hypot(w.x, w.y, w.z) || 1e-9, turned = Math.min(rate * (world.time - before.time) / 2, 3);
        moving.push({ ball, radius, from, spin: [w.x / rate, w.y / rate, w.z / rate, turned], x: (from.x + end.x) / 2, y: (from.y + end.y) / 2, z: (from.z + end.z) / 2 });
      }
      this.exposure = { time: now, seen };
      return { still, moving };
    }

    // Lines and spots drawn on the cloth.
    markings(t) {
      const { frame } = this, spots = [];
      if (t.style === 'snooker') {
        const all = snookerSpots(t);
        frame.set('uMarkLine', [all.baulk, t.height / 2, 0.0010, 0.42]);
        frame.set('uMarkArc', [all.baulk, all.dRadius, 0.0010, 0.42]);
        ['yellow', 'green', 'brown', 'blue', 'pink', 'black'].forEach((id) => spots.push([all[id].x, all[id].z, 0.0045, 0.55]));
      } else {
        frame.set('uMarkLine', [t.cueStart, t.height / 2, 0.0008, 0.30]);
        frame.set('uMarkArc', [0, 0, 0, 0]);
        spots.push([t.rackApex, 0, 0.0055, 0.55], [t.cueStart, 0, 0.0040, 0.40]);
      }
      for (let i = 0; i < 7; i += 1) frame.set('uMarkSpot', spots[i] || [0, 0, 0, 0], i);
    }

    // The room fills whatever the scene has left open.
    backdrop() {
      const { gl } = this, u = this.use('backdrop');
      gl.uniformMatrix4fv(u.uUnproject, false, Mat4.invert(this.viewProjection) || Mat4.identity());
      gl.bindVertexArray(this.post.vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    use(name) {
      const entry = this.programs[name];
      if (this.current !== entry) { this.gl.useProgram(entry.program); this.current = entry; }
      return entry.uniforms;
    }

    draw(part, mesh) {
      const { gl } = this, u = this.use(part.material);
      if (part.detail) gl.bindTexture(gl.TEXTURE_2D, this.maps[part.detail]);
      gl.uniformMatrix4fv(u.uModel, false, part.model);
      gl.uniformMatrix3fv(u.uNormalMatrix, false, part.normal);
      if (u.uTint) gl.uniform4fv(u.uTint, part.tint);
      if (u.uFinish) gl.uniform4fv(u.uFinish, part.finish);
      if (u.uCut) gl.uniform1i(u.uCut, part.cut ? 1 : 0);
      gl.bindVertexArray(mesh.vao);
      gl.drawElements(gl.TRIANGLES, mesh.count, mesh.type, 0);
    }

    // Truncated cones by back : front radius ratio, built once each.
    coneMesh(ratio) {
      const key = `cone:${ratio.toFixed(4)}`;
      if (!this.shared[key]) this.shared[key] = createMesh(this.gl, geometry.cylinderGeometry(this.softwareRenderer ? 20 : 40, 1, ratio));
      return this.shared[key];
    }

    // ---- Between the table and the screen

    project(point) {
      const clip = Mat4.transformVec4(this.viewProjection, [point.x, point.y || 0, point.z, 1]);
      if (clip[3] < 1e-6) return null;
      const nx = clip[0] / clip[3], ny = clip[1] / clip[3], nz = clip[2] / clip[3];
      return { x: (nx * 0.5 + 0.5) * this.cssWidth, y: (0.5 - ny * 0.5) * this.cssHeight, depth: nz, visible: nz >= -1 && nz <= 1 };
    }

    screenToTable(clientX, clientY, height = 0) {
      const rect = this.canvas.getBoundingClientRect();
      const nx = (clientX - rect.left) / rect.width * 2 - 1, ny = 1 - (clientY - rect.top) / rect.height * 2;
      const inverse = Mat4.invert(this.viewProjection);
      if (!inverse) return null;
      const [near, far] = [-1, 1].map((depth) => {
        const p = Mat4.transformVec4(inverse, [nx, ny, depth, 1]);
        return { x: p[0] / p[3], y: p[1] / p[3], z: p[2] / p[3] };
      });
      const dy = far.y - near.y;
      if (Math.abs(dy) < 1e-8) return null;
      const t = (height - near.y) / dy;
      if (t < 0) return null;   // above the horizon: the plane lies behind the eye
      return { x: near.x + (far.x - near.x) * t, z: near.z + (far.z - near.z) * t };
    }

    ballScreenRadius(ball) {
      const c = { x: ball.pos.x, y: ball.radius, z: ball.pos.z }, centre = this.project(c);
      const edge = this.project({ ...c, x: c.x + ball.radius });
      return centre && edge ? Math.hypot(edge.x - centre.x, edge.y - centre.y) : 8;
    }
  }

  Render.BilliardsRenderer = BilliardsRenderer;
})(window);
