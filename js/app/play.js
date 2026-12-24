(function (global) {
  'use strict';

  const { V2, clamp, smoothstep } = global.BilliardsMath;
  const { judge, choose, choiceFor, togglePushOut } = global.BilliardsRules;
  const { ShotRecord, summarise, spotBalls, placeCueInHand, isSnookered } = global.BilliardsReferee;
  const { solveStroke } = global.BilliardsStroke;
  const App = global.CueLab;
  const { $ } = App;

  // One stroke from aim to verdict: stroke geometry, preview, strike, events,
  // rules.
  class Play {
    // Up to ~80 % the slider keeps its established feel; the last fifth is
    // the break zone.  Full power sends the cue ball off at about 11 m/s, the
    // 24 mph Onoda measured as the average of tournament breaks.
    speedFromPower() {
      const breakZone = smoothstep(0.8, 1, this.power);
      return 0.18 + 6.15 * Math.pow(this.power, 1.34) + 4.9 * breakZone * breakZone;
    }

    // The stroke the stick can actually make (see stroke-geometry.js), kept
    // until anything it depends on changes.
    strokeGeometry() {
      const cue = this.world.getCueBall();
      const key = [cue?.pocketed, cue?.pos.x, cue?.pos.z, this.aimDirection.x, this.aimDirection.z, this.elevation, this.tipX, this.tipY,
        this.world.cueType, this.world.mode, ...this.world.balls.flatMap((b) => (b.pocketed ? [] : [b.pos.x, b.pos.z]))].join('|');
      if (this.strokeCache?.key !== key) {
        this.strokeCache = { key, value: solveStroke(this.world, { direction: this.aimDirection, elevation: this.elevation, tipX: this.tipX, tipY: this.tipY }) };
      }
      return this.strokeCache.value;
    }

    effectiveElevation() {
      return this.strokeGeometry().elevation;
    }

    shotOptions() {
      const stroke = this.strokeGeometry();
      return {
        direction: { ...this.aimDirection }, speed: this.speedFromPower(),
        tipX: stroke.tipX, tipY: stroke.tipY, elevation: stroke.elevation,
        cueType: this.world.cueType, tipType: this.world.tipType,
      };
    }

    // Whether a shot may be played now; says why not when the player can
    // do something about it.
    readyToShoot() {
      if (!this.renderer || this.paused || this.world.isMoving()) return false;
      const blocked = this.placement ? '摆球模式中；按 B 或按钮完成布局后再击球'
        : this.placementDrag ? '先松开母球完成摆放，再击球'
          : this.rule.winner != null ? `本局已结束，P${this.rule.winner + 1} 获胜；重新摆球可开始下一局`
            : this.rule.pendingChoice ? `${choiceFor(this.rule).waiting}，请先选择` : null;
      if (blocked) { this.toast(blocked); return false; }
      const cue = this.world.getCueBall();
      if (cue && !cue.pocketed) return true;
      this.world.respotCue(); this.schedulePrediction(true);
      return false;
    }

    // Strike the cue ball at once.
    shoot(options = this.shotOptions()) {
      this.swing = null;
      if (!this.readyToShoot()) return;
      this.sound.ensure();
      const address = { ...this.world.getCueBall().pos };
      this.undoStack.push({
        world: this.world.snapshot(),
        rule: JSON.parse(JSON.stringify(this.rule)),
        shotNumber: this.shotNumber,
        aimDirection: { ...this.aimDirection },
      });
      if (this.undoStack.length > 20) this.undoStack.shift();
      this.shotRecord = new ShotRecord();
      this.actualTrails.clear();
      this.effects.length = 0;
      this.predictedShotDuration = this.prediction?.duration || 2;
      if (!this.world.strike(options)) { this.undoStack.pop(); return; }
      this.beginFollow(options, address);
      this.prediction = null;
      this.rule = { ...this.rule, ballInHand: null, mayStay: false };
      $('#statusText').textContent = '观察旋转、碰撞与走位';
    }

    handlePhysicsEvent(event) {
      this.shotRecord.observe(event);
      const { sound, world } = this, at = event.position && this.heardAt(event.position);
      if (event.type === 'cue') {
        sound.cueHit(event.speed, event.tipType, event.miscue, at);
        if (event.miscue) this.toast('疵杆！击点超出皮头摩擦极限，动量与旋转大量损失');
        this.addEffect(event.position, 'cue', event.speed);
      } else if (event.type === 'ball-ball') {
        sound.ballHit(world.getBall(event.aId), world.getBall(event.bId), event.speed, world.params.restitutionBall, at);
        this.addEffect(event.position, 'ball', event.speed);
      } else if (event.type === 'cushion') {
        sound.railHit(event.speed, event.contactTime, at);
        this.addEffect(event.position, 'rail', event.speed);
        if (event.ballId === 'cue') {
          $('#statusText').textContent = `${this.railEffectLabel(event)} · 入 ${event.incidentAngle.toFixed(1)}° → 出 ${event.reboundAngle.toFixed(1)}° · 胶边压缩 ${(event.compression * 1000).toFixed(1)} mm`;
        }
      } else if (event.type === 'pocket') {
        sound.pocketed(event.speed, at);
        this.addEffect(event.position, 'pocket', event.speed);
      } else if (event.type === 'landed') {
        sound.landed(world.balls.filter((ball) => ball.pocketed && ball.pocketId === event.pocketId && ball.id !== event.ballId).length, at);
      } else if (event.type === 'offTable') {
        sound.dropped(this.slowMotionRate, at);
        const ball = world.getBall(event.ballId);
        this.toast(`${event.ballId === 'cue' ? '母球' : ball?.number != null ? `${ball.number} 号球` : ball?.label || event.ballId}飞出台面`);
      } else if (event.type === 'settled') {
        this.pendingSettle = true;
      }
    }

    // Where the player hears something on the table: left and right as the
    // current view shows it, and a little quieter further away.
    heardAt(position) {
      const { renderer } = this, screen = renderer.project({ x: position.x, y: 0.03, z: position.z }), eye = renderer.cameraPosition;
      const away = renderer.cameraMode === 'player' ? Math.hypot(position.x - eye.x, eye.y, position.z - eye.z) : 1.8;
      return { pan: screen ? (screen.x / renderer.cssWidth * 2 - 1) * 0.7 : 0, gain: clamp((1.8 / Math.max(away, 0.6)) ** 0.5, 0.6, 1.4) };
    }

    addEffect(position, type, strength) {
      this.effects.push({ position: { ...position }, type, strength: clamp(strength || 0.4, 0.2, 4), born: performance.now(), life: type === 'pocket' ? 720 : 380 });
      if (this.effects.length > 30) this.effects.shift();
    }

    settleShot() {
      this.pendingSettle = false;
      this.evaluateRules();
      this.shotNumber += 1;
      this.schedulePrediction(true);
      this.updateAllUI();
    }

    evaluateRules() {
      const record = this.shotRecord, cueGone = record.potted.includes('cue') || record.offTable.includes('cue');
      if (this.activeDrill) {
        if (cueGone) this.world.respotCue();
        const returned = record.returnedCueRail, rail = returned || record.cueRail;
        this.toast(rail
          ? `${returned ? '' : '首库 · '}${this.railEffectLabel(rail)}：入射 ${rail.incidentAngle.toFixed(1)}°，反弹 ${rail.reboundAngle.toFixed(1)}°，胶边压缩 ${(rail.compression * 1000).toFixed(1)} mm`
          : '实验完成；点击同一场景可复位后做对照');
        return;
      }
      const before = this.undoStack.at(-1), shot = summarise(record, this.world, before.world.balls, before.rule);
      let verdict = judge(before.rule, shot);
      // A cue ball that is to be played from hand is out of the way while the
      // others go back to their spots.
      const fromHand = cueGone || verdict.lift;
      if (fromHand) this.world.getCueBall().pocketed = true;
      spotBalls(this.world, verdict.spots);
      if (fromHand) {
        if (this.world.mode === 'practice') this.world.respotCue();
        else placeCueInHand(this.world, verdict.game.ballInHand || 'table');
      }
      // Whether the next player is snookered depends on where the colours
      // have been put back.
      if (verdict.game.pendingChoice?.kind === 'snookerFoul'
        && isSnookered(this.world, verdict.game.snookerExpected, verdict.game.ballInHand === 'd')) verdict = judge(before.rule, { ...shot, snookered: true });
      this.rule = verdict.game;
      if (verdict.message) this.toast(verdict.message);
    }

    applyRuleChoice(option) {
      if (this.world.isMoving()) return;
      const answer = choose(this.rule, option);
      if (!answer) return;
      if (answer.rerack) this.rerack();
      this.rule = answer.game;
      this.toast(answer.message);
      this.updateAllUI(); this.schedulePrediction(true);
    }

    togglePushOut() {
      if (!this.rule.pushOut || this.world.isMoving()) return;
      this.rule = togglePushOut(this.rule);
      this.updateAllUI();
    }

    schedulePrediction(immediate = false) {
      this.predictionDirty = true;
      if (!this.guidesEnabled || this.placement || this.world.isMoving()) {
        clearTimeout(this.predictionTimer); this.predictionTimer = null;
        if (!this.guidesEnabled && !this.placement && !this.world.isMoving()) this.refreshStrokeReadouts();
        return;
      }
      // Throttle, not debounce: while a timer is pending, let it fire — it
      // reads the latest aim state anyway.  Re-arming on every pointermove
      // would starve the guide line for as long as the input keeps flowing.
      if (immediate) { clearTimeout(this.predictionTimer); this.predictionTimer = null; }
      else if (this.predictionTimer != null) return;
      const delay = immediate ? 0 : Math.max(0, 70 - (performance.now() - this.lastPredictionAt));
      this.predictionTimer = setTimeout(() => { this.predictionTimer = null; this.updatePrediction(); }, delay);
    }

    updatePrediction() {
      if (!this.predictionDirty || !this.guidesEnabled || this.placement || this.world.isMoving()) return;
      this.predictionDirty = false;
      this.refreshStrokeReadouts();
      this.lastPredictionAt = performance.now();
      // The preview runs in slices: the first one here so the guide appears
      // at once, the rest a few milliseconds per frame until the balls stop.
      // A long break used to cost one 40 ms stall per aim change plus a
      // 200 ms freeze to finish its tail once the aim went quiet.
      this.predictionJob = this.world.beginPrediction(this.shotOptions(), 12);
      this.predictionPublished = null;
      if (!this.predictionJob) {
        this.prediction = this.world.predictShot(this.shotOptions(), 12, 0);
        this.updatePredictionMetrics();
        return;
      }
      this.advancePredictionJob(10);
    }

    advancePredictionJob(budgetMs) {
      const job = this.predictionJob;
      if (!job) return;
      // Anything that replaced or cleared the preview since (a shot, a reset,
      // a caller installing its own) retires this run.
      if (this.predictionPublished && this.prediction !== this.predictionPublished) { this.predictionJob = null; return; }
      const done = this.world.advancePrediction(job, budgetMs);
      this.prediction = this.predictionPublished = this.world.predictionResult(job);
      this.updatePredictionMetrics();
      if (done) this.predictionJob = null;
    }

    predictedAimContact() {
      const event = this.prediction?.firstHit, cue = this.world.getCueBall();
      if (!event || !cue) return null;
      // A straight aiming ray cannot describe squirt, swerves or jump shots.
      // Build planar teaching aids from the simulated first collision only;
      // a spatial impact has no meaningful table-plane ghost or 90° line.
      // (Every real stroke hops a fraction of a millimetre; that still counts
      // as planar.)
      if (Math.abs(event.normal.y || 0) > 0.03) return null;
      const cueIsA = event.aId === 'cue';
      const target = this.world.getBall(cueIsA ? event.bId : event.aId);
      const incoming = cueIsA ? event.incomingA : event.incomingB;
      if (!target || !incoming || V2.length(incoming) < 1e-8) return null;
      const normal = V2.scale(event.normal, cueIsA ? 1 : -1);
      const ghost = V2.sub(event.position, V2.scale(normal, cue.radius));
      const ball = { ...target, pos: V2.add(event.position, V2.scale(normal, target.radius)) };
      return { ball, ghost, normal,
        cutAngle: Math.acos(clamp(V2.dot(V2.normalize(incoming), normal), -1, 1)) * 180 / Math.PI };
    }
  }

  App.parts.push(Play);
})(window);
