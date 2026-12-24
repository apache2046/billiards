(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const App = global.CueLab;
  const { $, $$ } = App;
  const { createDrill } = global.BilliardsDrills;
  const { createGame, createPractice, choiceFor } = global.BilliardsRules;
  const { ShotRecord, clampInHand } = global.BilliardsReferee;
  const { BALL_SKINS } = App;

  // What stands on the table: racks, drills, hand-made layouts, ball in
  // hand, undo.
  class Layout {
    nextRackSeed() {
      return this.fixedRackSeed ?? ((Math.random() * 4294967296) >>> 0 || 1);
    }

    togglePlacement() {
      if (!this.placement && this.world.isMoving()) { this.toast('请等球静止后再进入摆球模式'); return; }
      if (!this.placement && this.rule.pendingChoice) { this.toast(`${choiceFor(this.rule).waiting}，请先选择`); return; }
      this.cancelSwing();
      this.placement = !this.placement;
      this.placementDrag = null;
      this.stage.classList.remove('grabbing');
      $('#placementToggle').classList.toggle('active', this.placement);
      $('#ballTray').hidden = !this.placement;
      this.stage.classList.toggle('placing', this.placement);
      if (this.placement) {
        if (this.paused) this.setPaused(false); // dragging needs the live loop
        this.prediction = null;
        this.clearPredictionMetrics();
        this.undoStack.length = 0;
        this.actualTrails.clear();
        this.renderBallTray();
        $('#statusEyebrow').textContent = 'LAYOUT · 摆球模式';
        $('#statusText').textContent = '左键拖球摆位；拖入袋口收进托盘；点托盘放回';
        this.toast('摆球模式：自由拖动母球与彩球；再按 B 或按钮完成布局');
      } else {
        // The rearranged table is no longer the drill's fixed layout: keep the
        // drill marked active and every shot would still settle through the
        // drill branch, never scoring or passing the turn.
        this.clearDrillSelection();
        // A hand-made layout is practice, not a rack.
        this.rule = createPractice(this.world.mode, this.world.balls.filter((ball) => !ball.pocketed && ball.id !== 'cue'));
        this.shotRecord = new ShotRecord();
        this.updateAllUI();
        this.schedulePrediction(true);
        this.toast('布局完成，规则状态已重置，开始练习');
      }
    }

    exitPlacementSilently() {
      if (!this.placement) return;
      this.placement = false;
      this.placementDrag = null;
      $('#placementToggle').classList.remove('active');
      $('#ballTray').hidden = true;
      this.stage.classList.remove('placing');
      this.stage.classList.remove('grabbing');
    }

    clearDrillSelection() {
      this.activeDrill = null;
      $$('[data-drill]').forEach((button) => { button.classList.remove('active'); button.setAttribute('aria-pressed', 'false'); });
      $('#drillHint').textContent = this.defaultDrillHint;
    }

    renderBallTray() {
      const tray = $('#trayChips');
      tray.innerHTML = '';
      const balls = this.world.balls.filter((ball) => ball.pocketed && ball.id !== 'cue');
      $('#trayEmpty').hidden = balls.length > 0;
      balls.forEach((ball) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `tray-chip ${ball.kind}`;
        chip.style.setProperty('--chip', ball.color);
        chip.textContent = ball.number ?? '';
        chip.title = `放回 ${ball.label || ball.id}`;
        chip.addEventListener('click', () => this.spawnFromTray(ball.id));
        tray.appendChild(chip);
      });
    }

    sendToTray(ball) {
      ball.pocketed = true; ball.offTable = false; ball.pocketId = 'tray';
      ball.sinkTime = 1; ball.sinkDepth = ball.radius * 3.2; ball.sinkTarget = null;
      ball.vel = { x: 0, z: 0 }; ball.omega = { x: 0, y: 0, z: 0 };
      ball.state = 'pocketed';
      ball.pocketFall = null; ball.posY = 0; ball.velY = 0; ball.railContact = null; ball.railTravel = null;
    }

    spawnFromTray(id) {
      const ball = this.world.getBall(id);
      if (!ball || !ball.pocketed) return;
      ball.pocketed = false; ball.pocketId = null;
      ball.sinkTime = 0; ball.sinkDepth = 0; ball.sinkTarget = null;
      ball.vel = { x: 0, z: 0 }; ball.omega = { x: 0, y: 0, z: 0 };
      ball.state = 'stationary';
      if (!this.world.respotBall(ball, { x: 0, z: 0 })) {
        this.sendToTray(ball);
        this.toast('台面中心附近没有空位');
      }
      this.renderBallTray();
    }

    clearTableToTray() {
      this.world.balls.forEach((ball) => {
        if (ball.id !== 'cue' && !ball.pocketed) this.sendToTray(ball);
      });
      this.renderBallTray();
      this.toast('台面已清空，母球保留；点托盘中的球放回');
    }

    beginPlacementDrag(event) {
      const point = this.renderer.screenToTable(event.clientX, event.clientY, this.world.params.radius);
      if (!point) return;
      let pick = null;
      for (const ball of this.world.activeBalls()) {
        const distance = Math.hypot(ball.pos.x - point.x, ball.pos.z - point.z);
        if (distance < (pick?.distance ?? Infinity)) pick = { ball, distance };
      }
      if (!pick || pick.distance > pick.ball.radius * 2.4) return;
      this.placementDrag = { ball: pick.ball, pointerId: event.pointerId, overPocket: null };
      this.glCanvas.setPointerCapture(event.pointerId);
      this.stage.classList.add('grabbing');
    }

    // Ball in hand (自由球): pressing on the cue ball picks it up; pressing
    // anywhere else still aims and strokes as usual.
    beginCueInHandDrag(event) {
      const cue = this.world.getCueBall();
      if (!cue || cue.pocketed) return false;
      const point = this.renderer.screenToTable(event.clientX, event.clientY, cue.radius);
      const near = point && Math.hypot(point.x - cue.pos.x, point.z - cue.pos.z) <= cue.radius * 2.2;
      // On a phone the ball is only a few pixels across: also accept a
      // finger-sized screen distance, so a near miss picks the ball up
      // instead of turning into a stroke.
      const centre = this.renderer.project({ x: cue.pos.x, y: cue.radius, z: cue.pos.z });
      const rect = this.glCanvas.getBoundingClientRect();
      const slop = event.pointerType === 'touch' ? 28 : 12;
      const onScreen = centre && Math.hypot(event.clientX - rect.left - centre.x, event.clientY - rect.top - centre.y) <= slop;
      if (!near && !onScreen) return false;
      this.placementDrag = { ball: cue, pointerId: event.pointerId, overPocket: null, inHand: true };
      this.glCanvas.setPointerCapture(event.pointerId);
      this.stage.classList.add('grabbing');
      return true;
    }

    movePlacementBall(event) {
      const drag = this.placementDrag;
      // A held ball can never be dragged out of a live shot.
      if (this.world.isMoving()) { this.endPlacementDrag(true); return; }
      const ball = drag.ball;
      const point = this.renderer.screenToTable(event.clientX, event.clientY, ball.radius);
      if (!point) return;
      const t = this.world.table, R = ball.radius, givesUpPlace = drag.inHand && this.rule.mayStay;
      // A cue ball that may stay is not lifted by a slip of the hand: only
      // once it is really taken behind the line.
      if (givesUpPlace && point.x > t.cueStart + R) return;
      drag.overPocket = ball.id !== 'cue'
        ? t.pockets.find((p) => Math.hypot(point.x - p.x, point.z - p.z) < 0.075) || null
        : null;
      // A cue ball in hand stays inside the zone the laws allow.
      const { x, z } = clampInHand(this.world, drag.inHand ? this.rule.ballInHand : 'table', point);
      const clear = this.world.balls.every((other) => other === ball || other.pocketed
        || Math.hypot(other.pos.x - x, other.pos.z - z) > R + other.radius + 0.0004);
      if (clear) {
        ball.pos.x = x; ball.pos.z = z;
        if (givesUpPlace) { this.rule = { ...this.rule, mayStay: false }; this.updateMotionUI(false); }
      }
      ball.vel.x = 0; ball.vel.z = 0;
      ball.omega = { x: 0, y: 0, z: 0 };
      ball.state = 'stationary';
      if (drag.inHand) this.schedulePrediction();
    }

    endPlacementDrag(cancelled) {
      const drag = this.placementDrag;
      this.placementDrag = null;
      this.stage.classList.remove('grabbing');
      if (!drag || cancelled) return;
      if (drag.inHand) { this.schedulePrediction(true); return; }
      if (drag.overPocket && drag.ball.id !== 'cue') {
        this.sendToTray(drag.ball);
        this.renderBallTray();
        this.toast(`${drag.ball.label || drag.ball.id} 已收进托盘`);
      }
    }

    loadDrill(kind) {
      if (this.world.isMoving()) { this.toast('请等待球静止后再切换实验'); return; }
      this.abandonShot();
      this.exitPlacementSilently();
      if (this.world.mode !== 'chineseEight') this.world.setMode('chineseEight');
      else this.world.reset('chineseEight');
      this.applyBallSkinColors();
      this.world.setCueType($('#cueType').value);
      this.world.setTipType($('#tipType').value);
      this.world.setClothPreset($('#clothPreset').value);
      this.renderer.setTable(this.world.table);

      const place = (ball, position) => {
        ball.pos = { ...position }; ball.vel = { x: 0, z: 0 }; ball.omega = { x: 0, y: 0, z: 0 };
        ball.posY = 0; ball.velY = 0;
        ball.railContact = null; ball.railTravel = null; ball.pocketFall = null;
        ball.rotation = [0, 0, 0, 1]; ball.pocketed = false; ball.offTable = false; ball.pocketId = null;
        ball.sinkTime = 0; ball.sinkDepth = 0; ball.sinkTarget = null; ball.lastSpeed = 0; ball.state = 'stationary';
      };
      this.world.balls.forEach((ball) => {
        ball.pocketed = true; ball.pocketId = 'drill'; ball.sinkTime = 1; ball.sinkDepth = ball.radius * 3.2; ball.sinkTarget = null;
        ball.vel = { x: 0, z: 0 }; ball.omega = { x: 0, y: 0, z: 0 }; ball.state = 'pocketed';
      });
      const cue = this.world.getCueBall();
      const setup = createDrill(kind, this.world.table, cue.radius);
      place(cue, setup.cue);
      if (setup.target) place(this.world.getBall('1'), setup.target);
      this.aimDirection = { ...setup.aim };
      this.tipX = setup.spin.x; this.tipY = setup.spin.y;
      this.power = setup.power; this.elevation = setup.elevation;
      this.activeDrill = setup.id;
      this.rule = createPractice('chineseEight'); this.shotNumber = 1;
      this.undoStack.length = 0; this.actualTrails.clear(); this.effects.length = 0;
      this.shotRecord = new ShotRecord(); this.prediction = null;
      $('#gameMode').value = 'chineseEight';
      $$('[data-drill]').forEach((button) => {
        const active = button.dataset.drill === setup.id;
        button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active));
      });
      $('#drillHint').textContent = setup.hint;
      this.updateAllUI(); this.schedulePrediction(true);
      this.toast(`已载入：${$(`[data-drill="${kind}"]`)?.textContent || '物理实验'}`);
    }

    // Any live drag must die with the table it was aimed at — otherwise the
    // held pointer's release fires a stray shot into the fresh layout.
    // The table is about to change under the player: drop the stroke and any
    // gesture in progress.
    abandonShot() {
      this.sound.stop();
      this.cancelSwing();
      this.cancelActiveDrags();
    }

    cancelActiveDrags() {
      if (this.drag) this.finishChargeDrag(true);
      if (this.viewDrag) this.endViewDrag(true);
      if (this.placementDrag) this.endPlacementDrag(true);
    }

    changeMode(mode) {
      if (this.world.isMoving()) {
        $('#gameMode').value = this.world.mode;
        this.toast('请等球静止后再切换项目');
        return;
      }
      this.abandonShot();
      this.exitPlacementSilently();
      this.clearDrillSelection();
      this.world.setMode(mode, this.nextRackSeed());
      this.applyBallSkinColors();
      this.renderer.setTable(this.world.table);
      this.rule = createGame(mode);
      this.shotNumber = 1; this.undoStack.length = 0; this.actualTrails.clear(); this.effects.length = 0;
      this.aimDirection = { x: 1, z: 0 }; this.setPaused(false);
      this.world.setClothPreset($('#clothPreset').value);
      this.schedulePrediction(true); this.updateAllUI();
      this.toast(`${$('#gameMode').selectedOptions[0].text} · 已完成摆球`);
    }

    // A fresh rack on the same table, with whatever equipment is selected.
    rerack() {
      this.abandonShot();
      this.exitPlacementSilently();
      this.clearDrillSelection();
      this.world.reset(this.world.mode, this.nextRackSeed());
      this.world.setClothPreset($('#clothPreset').value);
      this.applyBallSkinColors();
      this.renderer.setTable(this.world.table);
      this.shotNumber = 1;
      this.undoStack.length = 0; this.actualTrails.clear(); this.effects.length = 0;
      this.aimDirection = { x: 1, z: 0 }; this.setPaused(false);
    }

    resetRack() {
      this.rerack();
      this.rule = createGame(this.world.mode);
      this.schedulePrediction(true); this.updateAllUI(); this.toast('已重新摆球');
    }

    undo() {
      // In mid-swing there is nothing to take back but the swing itself.
      if (this.swing) { this.cancelSwing(); this.toast('已收杆'); return; }
      // Restoring the pre-strike snapshot is atomic, so undo can also abort
      // an active shot. Clear gestures and queued shot events with it.
      const snapshot = this.undoStack.pop();
      if (!snapshot) { this.toast('暂无可撤销的击球'); return; }
      this.abandonShot();
      this.accumulator = 0;
      this.world.restore(snapshot.world); this.rule = snapshot.rule; this.shotNumber = snapshot.shotNumber; this.aimDirection = snapshot.aimDirection;
      this.applyBallSkinColors();
      this.shotRecord = new ShotRecord();
      this.pendingSettle = false;
      this.setPaused(false);
      this.actualTrails.clear(); this.effects.length = 0; this.schedulePrediction(true); this.updateAllUI(); this.toast('已撤销上一杆');
    }

    setBallSkin(skin, quiet = false) {
      if (!BALL_SKINS[skin]) return;
      this.ballSkin = skin;
      $('#ballSkin').value = skin;
      this.renderer.setBallStyle(skin);
      this.applyBallSkinColors();
      if (!quiet) this.savePreferences();
      this.schedulePrediction(true);
      if (!quiet) this.toast(`球组外观：${BALL_SKINS[skin].label}`);
    }

    // Recolour the live rack to the active skin.  Ball colours are plain data
    // on the balls (racking copies them from the default palette), so this
    // runs after every re-rack, mode change, drill load and undo restore.
    applyBallSkinColors() {
      const skin = BALL_SKINS[this.ballSkin] || BALL_SKINS.tv;
      this.world.balls.forEach((ball) => {
        if (ball.kind === 'cue') ball.color = skin.cueColor;
        else if (ball.number != null && skin.colors[ball.number]) ball.color = skin.colors[ball.number];
      });
      if (this.placement) this.renderBallTray();
    }
  }

  App.parts.push(Layout);
})(window);
