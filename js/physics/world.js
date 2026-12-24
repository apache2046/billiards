(function (global) {
  'use strict';

  const { V2, Quat, clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const {
    G, POCKET_STEP, POOL_PARAMS, CHINESE_PARAMS, SNOOKER_PARAMS, CUE_SPECS, TIP_PRESETS,
    configureTable, copyTable, snookerSpots, rackPool, rackSnooker, cloneBall, restingBall,
  } = Physics;

  const copyContacts = (contacts) => new Map([...contacts].map(([key, contact]) => [key, { ...contact }]));

  class PhysicsWorld {
    constructor(mode = 'chineseEight', options = {}) {
      this.silent = Boolean(options.silent);
      this.cueType = CUE_SPECS[options.cueType] ? options.cueType : 'small';
      this.tipType = TIP_PRESETS[options.tipType] ? options.tipType : 'medium';
      this.eventHandler = null;
      this.time = 0;
      this.shotTime = 0;
      this.inShot = false;
      this.collisionCooldown = new Map();
      // Ball contacts still compressed between two steps (ball-cluster.js).
      this.softContacts = new Map();
      this.lastCueMetrics = null;
      this.lastCushionEvent = null;
      // The rack's small disorder is seeded: the default seed keeps tests and
      // shared links reproducible, while the app draws a fresh seed per rack.
      this.rackSeed = Number.isFinite(options.rackSeed) ? options.rackSeed : 1;
      this.setMode(mode);
    }

    setMode(mode, rackSeed = this.rackSeed) {
      this.mode = mode;
      this.rackSeed = rackSeed;
      const snooker = mode === 'snooker';
      const chinese = mode === 'chineseEight';
      this.params = { ...(snooker ? SNOOKER_PARAMS : chinese ? CHINESE_PARAMS : POOL_PARAMS) };
      this.table = configureTable(snooker ? 'snooker' : chinese ? 'chinese' : 'pool');
      this.balls = snooker ? rackSnooker(this.params, this.table, rackSeed) : rackPool(mode, this.params, this.table, rackSeed);
      this.setClothPreset('standard');
      this.time = 0;
      this.shotTime = 0;
      this.inShot = false;
      this.lastCueMetrics = null;
      this.lastCushionEvent = null;
      this.collisionCooldown.clear();
      this.softContacts.clear();
    }

    reset(mode = this.mode, rackSeed = this.rackSeed) {
      this.setMode(mode, rackSeed);
      this.emit({ type: 'reset' });
    }

    setClothPreset(preset) {
      this.clothPreset = preset;
      const rollScale = this.mode === 'snooker' ? 0.9 : this.mode === 'chineseEight' ? 0.95 : 1;
      const values = {
        fast: { slide: 0.17, roll: 0.0065 },
        standard: { slide: 0.20, roll: 0.010 },
        slow: { slide: 0.24, roll: 0.016 },
      }[preset] || { slide: 0.20, roll: 0.010 };
      this.params.muSlide = values.slide;
      this.params.muRoll = values.roll * rollScale;
    }

    setCueType(type) {
      if (!CUE_SPECS[type]) return false;
      this.cueType = type;
      return true;
    }

    getCueSpec() { return CUE_SPECS[this.cueType] || CUE_SPECS.small; }

    setTipType(type) {
      if (!TIP_PRESETS[type]) return false;
      this.tipType = type;
      return true;
    }

    getTipSpec() { return TIP_PRESETS[this.tipType] || TIP_PRESETS.medium; }

    onEvent(handler) { this.eventHandler = handler; }

    emit(event) {
      if (this.eventHandler) this.eventHandler({ ...event, worldTime: this.time, shotTime: this.shotTime });
    }

    getCueBall() { return this.balls.find((b) => b.id === 'cue'); }
    getBall(id) { return this.balls.find((b) => b.id === id); }
    activeBalls() { return this.balls.filter((b) => !b.pocketed); }

    isMoving() {
      return this.softContacts.size > 0 || this.balls.some((b) => b.pocketed ? Boolean(b.sinkTarget && b.sinkDepth < 0.22) : (
        b.railContact != null || b.pocketFall != null
        || Math.hypot(b.vel.x, b.vel.z) > 0.005
        || Math.hypot(b.omega.x, b.omega.y, b.omega.z) > 0.85
        || b.posY > 1e-4 || Math.abs(b.velY) > 0.05
      ));
    }

    // One step of the whole world.  Balls inside a running collision are
    // integrated first, on their own fine grid; the others move freely; then
    // new contacts are found and resolved at their true moment of touch.
    step(dt) {
      if (!(dt > 0)) return;
      // The shelf and boot meet over millimetres. Refine the whole world
      // together near a live mouth contact so collisions keep their order
      // and normal playback agrees with deeply slowed playback.
      if (dt > POCKET_STEP * (1 + 1e-8) && this.balls.some((ball) => this.nearPocket(ball, dt))) {
        const count = Math.ceil(dt / POCKET_STEP);
        for (let i = 0; i < count; i += 1) this.step(dt / count);
        return;
      }
      this.time += dt;
      if (this.inShot) this.shotTime += dt;

      this.continueClusters(dt);
      for (const ball of this.balls) {
        if (ball.pocketed) this.sinkBall(ball, dt);
        else if (ball.clusterStamp !== this.time) this.moveFreely(ball, dt);
      }
      // A second pass catches a ball that a first impulse sent into another
      // ball or a cushion within the same step.
      const near = this.nearPairs(dt);
      for (let pass = 0; pass < 2; pass += 1) {
        this.resolveBallPairs(dt, near);
        for (const ball of this.balls) if (!ball.pocketed) this.resolveCushions(ball, dt);
      }
      for (const ball of this.balls) if (!ball.pocketed) {
        this.checkPocket(ball);
        this.observeRails(ball);
      }
      if (this.inShot && !this.isMoving()) {
        this.inShot = false;
        this.emit({ type: 'settled', shotTime: this.shotTime });
      }
    }

    // Free motion over dt.  Positions take the mean of the old and new
    // velocity, exact for constant sliding or rolling friction, so a shot
    // ends in the same place whether it is stepped at 1 ms or at 10 µs.
    moveFreely(ball, dt) {
      const vx = ball.vel.x, vz = ball.vel.z;
      ball.free = dt;
      // Any height or vertical speed at all is flight: a ball caught a
      // fraction of a micrometre above the slate on its way down must still
      // land, or its fall would be frozen in and the shot never settle.
      if (ball.pocketFall || ball.posY > 0 || Math.abs(ball.velY) > 1e-9) {
        // In the air spin is frozen and only gravity acts; touching down
        // brings one friction kick and hands the ball back to the cloth.
        ball.posY += ball.velY * dt - 0.5 * G * dt * dt;
        ball.velY -= G * dt;
        ball.state = ball.pocketFall ? 'falling' : 'airborne';
        if (!ball.pocketFall && ball.posY <= 0) this.touchDown(ball);
      } else if (!ball.railContact && !restingBall(ball)) {
        // While a cushion episode owns the ball its bottom patch is loaded
        // far beyond mg and lives inside the episode integrator; running
        // the unloaded cloth solver concurrently would perturb the slip
        // state once per step and make the outcome depend on step size.
        this.evolveBall(ball, dt);
      }
      if (!ball.railContact) {
        ball.pos.x += (vx + ball.vel.x) / 2 * dt;
        ball.pos.z += (vz + ball.vel.z) / 2 * dt;
      }
      // A still ball keeps its orientation bit for bit: renormalising an
      // unchanged quaternion jitters its last digits, which made every idle
      // frame look new to the renderer's frame cache.
      if (ball.omega.x || ball.omega.y || ball.omega.z) Quat.integrate(ball.rotation, ball.omega, dt);
    }

    // What the shot has to remember about cushions between contacts.
    observeRails(ball) {
      if (ball.frozenRails || ball.leaning) {
        // More than 3 mm off a cushion is leaving it.
        const still = this.railsTouching(ball, 0.003), kept = (ball.frozenRails || []).filter((id) => still.includes(id));
        ball.frozenRails = kept.length ? kept : null;
        if (!still.includes(ball.leaning)) ball.leaning = null;
      }
      // Observe real separation between consecutive contacts. A spin ratio
      // alone is not evidence of rail absorption or a return to the rail.
      const travel = ball.railTravel;
      if (!travel || ball.railContact || ball.pocketed) return;
      const distance = (ball.pos.x - travel.x) * travel.nx + (ball.pos.z - travel.z) * travel.nz;
      travel.maxDistance = Math.max(travel.maxDistance, distance);
      if (distance > 0.003 && ball.vel.x * travel.nx + ball.vel.z * travel.nz < -0.005) travel.reversed = true;
    }

    // Kinetic plus gravitational energy, an invariant through jump flight.
    // Energy stored in a compressed cushion or ball contact is not counted:
    // the readout dips while the contact lasts and comes back without it.
    totalEnergy() {
      return this.balls.reduce((sum, ball) => {
        if (ball.pocketed) return sum;
        const linear = 0.5 * ball.mass * (ball.vel.x * ball.vel.x + ball.velY * ball.velY + ball.vel.z * ball.vel.z);
        const angular = 0.5 * ball.inertia * (ball.omega.x * ball.omega.x + ball.omega.y * ball.omega.y + ball.omega.z * ball.omega.z);
        const potential = ball.mass * G * ball.posY;
        return sum + linear + angular + potential;
      }, 0);
    }

    snapshot() {
      return {
        mode: this.mode, rackSeed: this.rackSeed, params: { ...this.params }, clothPreset: this.clothPreset,
        cueType: this.cueType, tipType: this.tipType,
        balls: this.balls.map(cloneBall), softContacts: copyContacts(this.softContacts),
        time: this.time, shotTime: this.shotTime, inShot: this.inShot,
      };
    }

    restore(snapshot) {
      if (snapshot.mode !== this.mode) this.setMode(snapshot.mode, snapshot.rackSeed ?? this.rackSeed);
      if (Number.isFinite(snapshot.rackSeed)) this.rackSeed = snapshot.rackSeed;
      this.params = { ...snapshot.params };
      this.clothPreset = snapshot.clothPreset;
      this.cueType = CUE_SPECS[snapshot.cueType] ? snapshot.cueType : this.cueType;
      this.tipType = TIP_PRESETS[snapshot.tipType] ? snapshot.tipType : this.tipType;
      this.balls = snapshot.balls.map(cloneBall);
      this.softContacts = copyContacts(snapshot.softContacts);
      this.time = snapshot.time;
      this.shotTime = snapshot.shotTime;
      this.inShot = snapshot.inShot;
      this.lastCushionEvent = null;
      this.collisionCooldown.clear();
    }

    clone(silent = true) {
      const copy = Object.create(PhysicsWorld.prototype);
      copy.silent = silent;
      copy.eventHandler = null;
      copy.time = this.time;
      copy.shotTime = 0;
      copy.inShot = false;
      copy.mode = this.mode;
      copy.cueType = this.cueType;
      copy.tipType = this.tipType;
      copy.params = { ...this.params };
      copy.table = copyTable(this.table);
      copy.clothPreset = this.clothPreset;
      copy.rackSeed = this.rackSeed;
      copy.balls = this.balls.map(cloneBall);
      copy.collisionCooldown = new Map();
      copy.softContacts = copyContacts(this.softContacts);
      copy.lastCueMetrics = this.lastCueMetrics ? { ...this.lastCueMetrics } : null;
      copy.lastCushionEvent = null;
      return copy;
    }

    respotCue() {
      const cue = this.getCueBall();
      if (!cue) return;
      const preferred = this.mode === 'snooker' ? snookerSpots(this.table).cue : { x: this.table.cueStart, z: 0 };
      this.respotBall(cue, preferred);
    }

    respotBall(ballOrId, preferred) {
      const ball = typeof ballOrId === 'string' ? this.getBall(ballOrId) : ballOrId;
      if (!ball) return false;
      const R = ball.radius;
      let found = null;
      for (let ring = 0; ring < 16 && !found; ring += 1) {
        const count = ring === 0 ? 1 : ring * 8;
        for (let i = 0; i < count; i += 1) {
          const angle = count === 1 ? 0 : i / count * Math.PI * 2;
          const candidate = { x: preferred.x + Math.cos(angle) * ring * R * 0.38, z: preferred.z + Math.sin(angle) * ring * R * 0.38 };
          const inBounds = Math.abs(candidate.x) < this.table.width / 2 - R && Math.abs(candidate.z) < this.table.height / 2 - R;
          const clear = this.balls.every((other) => other === ball || other.pocketed || V2.distance(candidate, other.pos) > R + other.radius + 0.001);
          if (inBounds && clear) { found = candidate; break; }
        }
      }
      if (!found) return false;
      ball.pos = found; ball.vel = { x: 0, z: 0 }; ball.omega = { x: 0, y: 0, z: 0 };
      ball.posY = 0; ball.velY = 0; ball.railContact = null; ball.railTravel = null; ball.pocketFall = null;
      ball.pocketed = false; ball.offTable = false; ball.pocketId = null; ball.sinkTime = 0; ball.sinkDepth = 0; ball.sinkTarget = null; ball.state = 'stationary';
      return true;
    }
  }

  // The contact models live in their own files as method groups; together
  // they form one world, so a step can call any of them on `this`.
  for (const part of Physics.worldParts) {
    for (const name of Object.getOwnPropertyNames(part.prototype)) {
      if (name === 'constructor') continue;
      if (Object.hasOwn(PhysicsWorld.prototype, name)) throw new Error(`Duplicate world method: ${name}`);
      Object.defineProperty(PhysicsWorld.prototype, name, Object.getOwnPropertyDescriptor(part.prototype, name));
    }
  }

  Physics.PhysicsWorld = PhysicsWorld;
})(window);
