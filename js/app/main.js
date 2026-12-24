(function (global) {
  'use strict';

  const { PhysicsWorld } = global.BilliardsPhysics;
  const { BilliardsRenderer } = global.BilliardsRenderer;
  const { SoundEngine } = global.BilliardsSound;
  const { createGame } = global.BilliardsRules;
  const { ShotRecord } = global.BilliardsReferee;
  const { clamp, lerp } = global.BilliardsMath;
  const App = global.CueLab;
  const { $, $$ } = App;
  const { BASE_STEP } = App;

  class CueLabApp {
    constructor() {
      this.stage = $('#stage');
      this.glCanvas = $('#glCanvas');
      this.guideCanvas = $('#guideCanvas');
      this.guideContext = this.guideCanvas.getContext('2d');
      try {
        this.renderer = new BilliardsRenderer(this.glCanvas);
      } catch (error) {
        console.error(error);
        $('#webglError').hidden = false;
        return;
      }

      // Every rack gets a fresh seed for its small disorder, so breaks vary
      // like real racks do.  A shared replay link (?shoot=1) or an explicit
      // ?rack=<seed> pins the seed so the same link replays the same break.
      const startup = new URLSearchParams(window.location.search);
      const rackParam = Number.parseInt(startup.get('rack'), 10);
      this.fixedRackSeed = Number.isFinite(rackParam) ? rackParam : startup.get('shoot') === '1' ? 1 : null;
      this.world = new PhysicsWorld('chineseEight', { cueType: 'small', tipType: 'medium', rackSeed: this.nextRackSeed() });
      this.renderer.setTable(this.world.table);
      this.sound = new SoundEngine();
      this.aimDirection = { x: 1, z: 0 };
      this.tipX = 0;
      this.tipY = 0;
      this.power = 0.62;
      this.elevation = 3;
      this.keys = new Set();
      this.shiftHeld = false;
      this.aimTrim = 0;
      this.drag = null;
      this.viewDrag = null;
      this.lastRightUp = 0;
      this.placement = false;
      this.placementDrag = null;
      this.strokeCache = null;
      this.ballSkin = 'tv';
      this.pullback = 0;
      this.swing = null;
      this.follow = null;
      this.addressed = -Infinity;
      this.previousPoses = null;
      this.paused = false;
      this.slowMotionRate = 1;
      this.guidesEnabled = true;
      this.gridEnabled = false;
      this.trailsEnabled = true;
      this.prediction = null;
      this.predictionDirty = true;
      this.predictionTimer = null;
      this.lastPredictionAt = 0;
      this.actualTrails = new Map();
      this.trailVersion = 0;
      this.guideCache = null;
      this.guideSerial = 0;
      this.trailFrame = 0;
      this.effects = [];
      this.undoStack = [];
      this.shotRecord = new ShotRecord();
      this.shotNumber = 1;
      this.rule = createGame('chineseEight');
      this.activeDrill = null;
      this.defaultDrillHint = $('#drillHint').textContent;
      this.predictedRailEvent = null;
      this.pendingSettle = false;
      this.predictedShotDuration = 1;
      this.accumulator = 0;
      this.lastFrameTime = performance.now();
      this.frameCount = 0;
      this.fpsTime = performance.now();
      this.wasMoving = false;
      this.toastTimer = null;
      this.assists = { trajectory: true, ghost: true, tangent: false, pocket: false };
      this.focused = false;

      this.bindUI();
      this.restorePreferences();
      this.preferencesReady = true;
      this.world.onEvent((event) => this.handlePhysicsEvent(event));
      this.updateAllUI();
      this.applyStartupParams();
      // A seed from the link (?rack= or ?shoot=1) pins the rack(s) the link
      // itself sets up; racks the player asks for afterwards vary again.
      this.fixedRackSeed = null;
      this.updateToggleButtons();
      this.schedulePrediction(true);
      requestAnimationFrame((time) => this.frame(time));
    }

    // Shareable setup via URL, e.g. ?tipx=0.5&tipy=-0.3&power=0.8&elev=6&aim=15&view=top&shoot=1
    applyStartupParams() {
      const params = new URLSearchParams(window.location.search);
      if (![...params.keys()].length) return;
      const num = (key) => {
        const value = parseFloat(params.get(key));
        return Number.isFinite(value) ? value : null;
      };
      const mode = params.get('mode');
      if (mode && $(`#gameMode option[value="${CSS.escape(mode)}"]`)) this.changeMode(mode);
      if (['top', 'player'].includes(params.get('view'))) this.setView(params.get('view'), false);
      const tipX = num('tipx'), tipY = num('tipy');
      if (tipX != null || tipY != null) this.setSpin(tipX ?? 0, tipY ?? 0);
      const power = num('power');
      if (power != null) { this.power = clamp(power, 0.03, 1); this.updatePowerUI(); }
      const elevation = num('elev');
      if (elevation != null) {
        this.elevation = clamp(Math.round(elevation), 0, 60);
        this.updateElevationUI(); this.updateSpinUI();
      }
      const aim = num('aim');
      if (aim != null) {
        const radians = aim * Math.PI / 180;
        this.aimDirection = { x: Math.cos(radians), z: Math.sin(radians) };
      }
      const trim = num('trim');
      if (trim != null) this.rotateAim(trim);
      const yaw = num('yaw'), pitch = num('pitch');
      if (yaw != null || pitch != null) {
        this.renderer.orbit = {
          yaw: (yaw ?? 0) * Math.PI / 180,
          pitch: clamp((pitch ?? 40) * Math.PI / 180, 0.10, 1.50),
        };
      }
      // ?slow=<4|20|50|100> shares a slow-motion gear (denominator form).
      const slowDenominator = num('slow');
      if (slowDenominator != null) this.setSlowMotionRate(1 / slowDenominator, true);
      const skin = params.get('skin');
      if (skin) this.setBallSkin(skin, true);
      if (params.get('place') === '1') this.togglePlacement();
      if (params.get('shoot') === '1') {
        // Optional t=<seconds> fast-forwards the shot so a shared link (or a
        // headless screenshot) lands exactly mid-flight.  The replay is
        // silenced: its collision sounds would all queue on the suspended
        // AudioContext and fire as one burst at the user's first click.
        const fastForward = clamp(num('t') ?? 0, 0, 12);
        const soundWasEnabled = this.sound.enabled;
        this.sound.enabled = false;
        this.shoot();
        if (fastForward > 0 && this.world.inShot) {
          // Same 1 kHz step and trail cadence as the live loop, so a shared
          // link replays exactly what the interactive session would show.
          for (let i = 0; i < fastForward / BASE_STEP && this.world.isMoving(); i += 1) {
            this.world.step(BASE_STEP);
            this.trailFrame += 1;
            if (this.trailsEnabled && this.trailFrame % 17 === 0) this.captureTrails();
          }
        }
        this.sound.enabled = soundWasEnabled;
      }
    }

    // One bad frame is reported, but does not stop the game.
    frame(time) {
      try { this.advanceFrame(time); }
      finally { requestAnimationFrame((next) => this.frame(next)); }
    }

    advanceFrame(time) {
      const rawDelta = Math.min(0.05, (time - this.lastFrameTime) / 1000 || 0);
      this.lastFrameTime = time;
      this.applyKeyControls(rawDelta);
      this.advanceSwing(performance.now());
      this.previousPoses = null;
      if (!this.paused) {
        this.accumulator += rawDelta * this.slowMotionRate;
        // The step shrinks with the playback rate, so a slower gear means a
        // finer physics grid at a constant ~1000 steps per real second.
        const fixed = this.slowMotionRate * BASE_STEP;
        // Trails sample on simulated time (~16.7 ms), not on step count, so
        // their density does not depend on the gear.
        const captureEvery = Math.max(1, Math.round(1 / 60 / fixed));
        let steps = 0;
        // Nothing to integrate on a table at rest; resuming from an idle
        // stretch must not replay it as a backlog either.
        if (!this.world.inShot && !this.world.isMoving()) this.accumulator = 0;
        while (this.accumulator >= fixed && steps < 60) {
          if (this.accumulator < 2 * fixed || steps === 59) this.rememberPoses();
          this.world.step(fixed);
          this.accumulator -= fixed; steps += 1; this.trailFrame += 1;
          if (this.trailsEnabled && this.trailFrame % captureEvery === 0) this.captureTrails();
        }
        // A stalled tab dumps its backlog instead of death-spiralling.
        if (steps === 60 && this.accumulator > fixed * 10) this.accumulator = 0;
      }
      if (this.pendingSettle) this.settleShot();
      if (this.predictionJob && !this.world.isMoving()) this.advancePredictionJob(6);

      const moving = this.world.isMoving();
      if (moving !== this.wasMoving) {
        this.wasMoving = moving;
        this.updateMotionUI(moving);
        if (!moving) this.schedulePrediction(true);
      }
      // The stroke geometry only matters while the stick is on show; solving
      // it for every frame of a moving rack would be wasted work.
      const addressing = !moving && !this.paused && !this.placement && !this.rule.pendingChoice && this.rule.winner == null;
      const stroke = this.stickView(performance.now(), rawDelta, addressing), guides = this.sceneGuides(), cue = this.world.getCueBall();
      // Not while the cue ball is in the player's hand: a view that followed it
      // would carry it away from under the pointer.
      if (addressing && !this.swing && !this.placementDrag && cue && !cue.pocketed) this.renderer.setAddress({ x: cue.pos.x, z: cue.pos.z, direction: this.aimDirection });
      this.renderer.render(this.world, { showCue: Boolean(stroke), stroke, guides, ghost: guides.ghost, poses: this.blendedPoses() });
      this.drawGuides(time);
      this.sound.roll(moving && !this.paused ? this.world.balls.reduce((sum, b) => sum + (b.pocketed || b.posY > 0 ? 0 : b.vel.x ** 2 + b.vel.z ** 2), 0) * this.slowMotionRate : 0);
      this.updateLiveTelemetry();
      this.updateActionUI();
      this.updateFps(time);
    }

    // The physics runs on its own fixed step, so a frame usually falls between
    // two of its states.  Showing the balls in between, not at the later one,
    // keeps fast balls moving evenly.
    rememberPoses() {
      this.previousPoses = new Map(this.world.balls.map((ball) => [ball.id, { x: ball.pos.x, y: ball.posY, z: ball.pos.z }]));
    }

    blendedPoses() {
      if (!this.previousPoses) return null;
      const t = clamp(this.accumulator / (this.slowMotionRate * BASE_STEP), 0, 1), poses = new Map();
      this.world.balls.forEach((ball) => {
        const from = this.previousPoses.get(ball.id);
        if (from && !ball.pocketed) poses.set(ball.id, { x: lerp(from.x, ball.pos.x, t), y: lerp(from.y, ball.posY, t), z: lerp(from.z, ball.pos.z, t) });
      });
      return poses;
    }

    captureTrails() {
      this.trailVersion += 1;
      this.world.balls.forEach((ball) => {
        if (ball.pocketed || Math.hypot(ball.vel.x, ball.vel.z) < 0.008) return;
        if (!this.actualTrails.has(ball.id)) this.actualTrails.set(ball.id, []);
        const path = this.actualTrails.get(ball.id);
        path.push({ ...ball.pos, y: ball.posY });
        if (path.length > 420) path.shift();
      });
    }
  }

  for (const part of App.parts) {
    for (const name of Object.getOwnPropertyNames(part.prototype)) {
      if (name === 'constructor') continue;
      if (Object.hasOwn(CueLabApp.prototype, name)) throw new Error(`Duplicate app method: ${name}`);
      Object.defineProperty(CueLabApp.prototype, name, Object.getOwnPropertyDescriptor(part.prototype, name));
    }
  }

  window.addEventListener('DOMContentLoaded', () => { window.cueLab = new CueLabApp(); });
})(window);
