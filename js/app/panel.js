(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const { choiceFor, hint } = global.BilliardsRules;
  const App = global.CueLab;
  const { $, $$ } = App;
  const { BALL_SKINS, BASE_STEP, SLOW_MOTION_RATES, SLOW_MOTION_LABELS } = App;

  const IN_HAND_HINT = {
    kitchen: '开球线后自由球：按住母球拖动摆放，再瞄准击球',
    d: 'D 区内手中球：按住母球拖动摆放，再瞄准击球',
    table: '自由球：按住母球拖到任意位置，再瞄准击球',
    stay: '可按现有球位直接打，或按住母球拖到开球线后',
  };

  // Readouts, toggles and preferences.
  class Panel {
    railEffectLabel(event, compact = false) {
      if (!event) return '—';
      if (event.returned) return compact ? '回吸同库' : `回吸同库 · 离库 ${(event.returnDistance * 100).toFixed(1)} cm`;
      const english = { running: '顺塞', reverse: '反塞', side: '纯侧塞', neutral: '无侧塞' }[event.english] || '无侧塞';
      const ratio = event.spinRatio || 0;
      const rotation = ratio < -0.10 ? '后旋入库' : ratio > 1.15 ? '过量前旋'
        : ratio >= 0.85 ? '自然滚动' : ratio > 0.10 ? '前旋入库' : '滑行入库';
      if (compact) return event.english === 'neutral' ? rotation
        : event.frictionMode === 'stick' ? `${english}·软` : english;
      const parts = [english];
      if (event.frictionMode === 'stick' && event.english !== 'neutral') parts.push('软塞黏着区');
      else if (event.frictionMode === 'slide' && event.english !== 'neutral') parts.push('滑移区');
      parts.push(rotation);
      return parts.join(' · ');
    }

    setPaused(value) {
      // Pausing in mid-stroke plays the hit first: a frozen arm is no state
      // the shot could resume from.
      if (value) this.finishSwing();
      this.paused = value;
      $('#pauseButton').classList.toggle('paused', value);
      $('#pauseButton span').textContent = value ? '继续' : '暂停';
      $('#pauseButton').setAttribute('aria-label', value ? '继续模拟' : '暂停模拟');
    }

    setSlowMotionRate(rate, quiet = false) {
      const index = SLOW_MOTION_RATES.indexOf(rate);
      if (index < 0) return;
      this.slowMotionRate = rate;
      const label = SLOW_MOTION_LABELS[index];
      const slow = rate < 1;
      $('#slowButton').classList.toggle('active', slow);
      $('#slowButton .speed-glyph').textContent = label;
      $('#physicsRate').textContent = `PHYSICS ${Math.round(1 / (rate * BASE_STEP) / 1000)} kHz`;
      if (!quiet) {
        this.toast(slow
          ? `慢动作 ${label} · 物理步长细化到 ${rate * BASE_STEP * 1e6} µs`
          : '实时速度 · 物理步长 1 ms');
      }
    }

    cycleSlowMotion() {
      const index = SLOW_MOTION_RATES.indexOf(this.slowMotionRate);
      this.setSlowMotionRate(SLOW_MOTION_RATES[(index + 1) % SLOW_MOTION_RATES.length]);
    }

    togglePause() {
      this.setPaused(!this.paused);
      this.toast(this.paused ? '模拟已暂停' : '继续模拟');
    }

    toggleGuides() {
      this.guidesEnabled = !this.guidesEnabled;
      $('#guideToggle').classList.toggle('active', this.guidesEnabled);
      if (this.guidesEnabled) this.schedulePrediction(true);
      else { this.prediction = null; this.clearPredictionMetrics(); }
      this.updateToggleButtons(); this.savePreferences();
    }

    selectPanel(button) {
      $$('[data-panel]').forEach((tab) => {
        const selected = tab === button;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        $(`#${tab.dataset.panel}`).hidden = !selected;
      });
      $('.panel-scroll').scrollTop = 0;
    }

    toggleFocus() {
      this.focused = !this.focused;
      $('#app').classList.toggle('focused', this.focused);
      $('#focusToggle').setAttribute('aria-pressed', String(this.focused));
      $('#focusToggle span').textContent = this.focused ? '显示设置' : '专注球台';
      $('#controlPanel').inert = this.focused;
      this.cancelActiveDrags();
    }

    performPrimaryAction() {
      if (this.placement) this.togglePlacement();
      else if (this.paused) this.setPaused(false);
      else if (this.rule.winner != null) this.resetRack();
      else if (this.rule.pendingChoice) { this.toast(`${choiceFor(this.rule).waiting}，请先选择`); $('#ruleChoice').focus(); }
      else this.stroke();
    }

    cycleView() {
      const order = ['perspective', 'top', 'player'];
      this.setView(order[(order.indexOf(this.renderer.cameraMode) + 1) % order.length]);
    }

    setView(mode, animate = true) {
      const cue = this.world.getCueBall();
      if (cue && !cue.pocketed) this.renderer.setAddress({ x: cue.pos.x, z: cue.pos.z, direction: this.aimDirection });
      this.renderer.setCameraMode(mode, { animate });
      this.updateToggleButtons();
      this.schedulePrediction(true);
    }

    updateRuleChoiceUI() {
      const panel = $('#ruleChoice'), choice = choiceFor(this.rule);
      panel.hidden = !choice;
      if (choice) {
        $('#ruleChoiceTitle').textContent = choice.title;
        $('#ruleChoiceText').textContent = choice.text;
        $('#ruleChoiceActions').replaceChildren(...choice.options.map(([id, label]) => {
          const button = document.createElement('button');
          Object.assign(button, { type: 'button', className: 'outline-button', textContent: label });
          button.dataset.choice = id;
          return button;
        }));
      }
      const pushOut = $('#pushOutToggle'), declared = this.rule.pushOut === 'declared';
      pushOut.hidden = !this.rule.pushOut || this.world.isMoving();
      pushOut.setAttribute('aria-pressed', String(declared));
      pushOut.textContent = declared ? '已宣布推球' : '宣布推球';
    }

    updateToggleButtons() {
      const states = { guideToggle: this.guidesEnabled, diamondToggle: this.gridEnabled, trailToggle: this.trailsEnabled, cameraButton: this.renderer.cameraMode !== 'perspective', soundToggle: this.sound.enabled };
      Object.entries(states).forEach(([id, value]) => {
        $(`#${id}`).setAttribute('aria-pressed', String(value));
        if (id !== 'soundToggle') $(`#${id}`).classList.toggle('active', value);
      });
      const next = { perspective: '俯视视角', top: '击球者视角', player: '转播视角' }[this.renderer.cameraMode];
      $('#cameraButton').setAttribute('aria-label', `切换到${next}`);
      $('#cameraButton').title = `切换到${next}（V）`;
    }

    restorePreferences() {
      try {
        const saved = JSON.parse(localStorage.getItem('cuelab.preferences') || '{}');
        for (const key of ['guidesEnabled', 'gridEnabled', 'trailsEnabled']) if (typeof saved[key] === 'boolean') this[key] = saved[key];
        if (['club', 'blue', 'classic'].includes(saved.tableTheme)) this.renderer.tableTheme = saved.tableTheme;
        if (BALL_SKINS[saved.ballSkin]) this.setBallSkin(saved.ballSkin, true);
        if (typeof saved.sound === 'boolean') this.sound.enabled = saved.sound;
        for (const key of Object.keys(this.assists)) if (typeof saved.assists?.[key] === 'boolean') this.assists[key] = saved.assists[key];
      } catch { /* File URLs and private browsing may restrict storage. */ }
      $('#tableTheme').value = this.renderer.tableTheme;
      $('#soundToggle').classList.toggle('muted', !this.sound.enabled);
      $('#soundSetting').checked = this.sound.enabled;
      Object.entries({ assistTrajectory: 'trajectory', assistGhost: 'ghost', assistTangent: 'tangent', assistPocket: 'pocket' }).forEach(([id, key]) => { $(`#${id}`).checked = this.assists[key]; });
      $('#assistAll').textContent = Object.values(this.assists).some((value) => !value) ? '全部开启' : '全部关闭';
      this.updateToggleButtons();
    }

    savePreferences() {
      // bindUI sets initial labels before restorePreferences; don't overwrite
      // a returning player's settings during that initialization.
      if (!this.preferencesReady) return;
      try {
        localStorage.setItem('cuelab.preferences', JSON.stringify({
          guidesEnabled: this.guidesEnabled, gridEnabled: this.gridEnabled, trailsEnabled: this.trailsEnabled,
          tableTheme: this.renderer.tableTheme, ballSkin: this.ballSkin, sound: this.sound.enabled, assists: this.assists,
        }));
      } catch { /* Preferences are optional; offline play must still work. */ }
    }

    openHelp() {
      const dialog = $('#helpDialog');
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      // showModal focuses the × button; a habitual Space would then "click"
      // it, silently closing the dialog and re-arming every shortcut.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }

    closeHelp() {
      const dialog = $('#helpDialog');
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }

    // Metrics echo the prediction; whenever the prediction is switched off
    // rather than recomputed, the readouts must blank instead of freezing at
    // the last aim's numbers.
    clearPredictionMetrics() {
      this.predictedRailEvent = null;
      ['#firstHitMetric', '#cutAngleMetric', '#pathMetric', '#railEffectMetric', '#allowanceMetric']
        .forEach((id) => { $(id).textContent = '—'; });
    }

    updatePredictionMetrics() {
      if (!this.prediction) return;
      const event = this.prediction.firstHit;
      if (event) {
        const id = event.aId === 'cue' ? event.bId : event.aId;
        const ball = this.world.getBall(id);
        $('#firstHitMetric').textContent = ball?.number != null ? `${ball.number} 号球` : ball?.label || id;
      } else {
        // No ball contact predicted: report what actually happens first —
        // a cushion, a direct pocket drop, or nothing at all.
        const firstTouch = this.prediction.events.find((e) => (e.type === 'cushion' || e.type === 'pocket' || e.type === 'offTable') && e.ballId === 'cue');
        $('#firstHitMetric').textContent = firstTouch ? ({ cushion: '库边', pocket: '直接落袋', offTable: '飞出台面' }[firstTouch.type])
          : this.prediction.truncated ? '尚未到达' : '无接触';
      }
      const contact = this.predictedAimContact();
      $('#cutAngleMetric').textContent = contact ? `${contact.cutAngle.toFixed(1)}°` : '—';
      $('#pathMetric').textContent = `${this.prediction.truncated ? '≥ ' : ''}${this.prediction.cueDistance.toFixed(2)} m`;
      this.updateElevationUI();
      this.predictedRailEvent = this.prediction.events.find((item) => item.type === 'cushion' && item.ballId === 'cue') || null;
      $('#railEffectMetric').textContent = this.railEffectLabel(this.predictedRailEvent, true);
      const impact = this.world.cueImpactMetrics(this.shotOptions());
      const allowance = impact.aimAllowancePerMetre * 1000;
      $('#allowanceMetric').textContent = allowance < 0.05 ? '0 mm/m' : `${impact.tipX > 0 ? '右' : '左'} ${allowance.toFixed(1)} mm/m`;
    }

    updatePowerUI() {
      const value = Math.round(this.power * 100);
      $('#powerSlider').value = value; $('#powerValue').textContent = `${value}%`; $('#powerFill').style.width = `${value}%`;
      $('#powerSlider').style.setProperty('--progress', `${(value - 3) / 97 * 100}%`);
      $('#dragPowerBar').style.width = `${value}%`; $('#dragPowerLabel').textContent = `${value}%`;
      this.updateSpinUI();
    }

    updateElevationUI() {
      const effective = Math.round(this.effectiveElevation());
      $('#elevationSlider').value = this.elevation;
      $('#elevationValue').textContent = effective > this.elevation ? `${this.elevation}°→${effective}°` : `${this.elevation}°`;
      $('#elevationFill').style.width = `${this.elevation / 60 * 100}%`;
      $('#elevationSlider').style.setProperty('--progress', `${this.elevation / 60 * 100}%`);
      this.updateHud();
    }

    updateHud() {
      const marker = $('#hudMarker');
      if (!marker || !this.world) return;
      // Ball face: ±1 tip offset maps to the drawn ball radius.
      marker.style.left = `${50 + this.tipX * 50}%`;
      marker.style.top = `${50 - this.tipY * 50}%`;
      const impact = this.lastImpactMetrics || this.world.cueImpactMetrics(this.shotOptions());
      const safe = $('#hudSafe');
      safe.style.width = `${impact.safeOffset * 100}%`;
      safe.style.height = `${impact.safeOffset * 100}%`;
      marker.classList.toggle('warning', impact.miscueMargin < 0.035);
      $('#hudPowerBar').style.width = `${Math.round(this.power * 100)}%`;
      $('#hudPower').textContent = `${Math.round(this.power * 100)}%`;
      const describe = (value, negative, positive) => {
        const pct = Math.round(Math.abs(value) * 100);
        return pct < 2 ? null : `${value > 0 ? positive : negative} ${pct}%`;
      };
      const stroke = this.strokeGeometry();
      const parts = [describe(stroke.tipX, '左', '右'), describe(stroke.tipY, '低', '高')].filter(Boolean);
      $('#hudTip').textContent = `${parts.length ? parts.join(' · ') : '中心'}${stroke.liftedTip ? '（杆被挡）' : ''}`;
      const trim = $('#hudTrim');
      trim.textContent = `${this.aimTrim > 0 ? '右 +' : this.aimTrim < 0 ? '左 −' : ''}${Math.abs(this.aimTrim).toFixed(2)}°`;
      trim.classList.toggle('hot', Math.abs(this.aimTrim) > 0.005);
      $('#hudSpeed').textContent = `${Math.round(this.effectiveElevation())}° · ${impact.horizontalSpeed.toFixed(1)} m/s`;
    }

    updateSpinUI() {
      const marker = $('#spinMarker');
      marker.style.left = `${50 + this.tipX * 39}%`; marker.style.top = `${50 - this.tipY * 39}%`;
      $('#spinXValue').textContent = `${this.tipX >= 0 ? '+' : ''}${Math.round(this.tipX * 100)}%`;
      $('#spinYValue').textContent = `${this.tipY >= 0 ? '+' : ''}${Math.round(this.tipY * 100)}%`;
      if (!this.world) return;
      this.refreshStrokeReadouts();
      $('#spinControl').setAttribute('aria-label', `母球击点：横向 ${Math.round(this.tipX * 100)}%，纵向 ${Math.round(this.tipY * 100)}%；方向键微调，Home 回中`);
      $$('.presets button').forEach((button) => {
        const [x, y] = button.dataset.spin.split(',').map(Number);
        const active = Math.abs(x - this.tipX) < 0.015 && Math.abs(y - this.tipY) < 0.015;
        button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active));
      });
    }

    // Readouts of the stroke that will actually be played: the automatic
    // cue raise and tip lift depend on aim, ball position and nearby balls,
    // not only on the tip marker, so aiming refreshes them too.
    refreshStrokeReadouts() {
      if (!this.world) return;
      const impact = this.world.cueImpactMetrics(this.shotOptions());
      this.lastImpactMetrics = impact;
      $('#spinRpmValue').textContent = `${Math.round(Math.abs(impact.omega.y) * 60 / (2 * Math.PI))} rpm`;
      const allowance = impact.aimAllowancePerMetre * 1000;
      $('#spinAllowanceValue').textContent = allowance < 0.05 ? '0 mm/m' : `${impact.tipX > 0 ? '向右' : '向左'} ${allowance.toFixed(1)} mm/m`;
      $('#spinMarker').classList.toggle('warning', impact.miscueMargin < 0.035);
      this.updateHud();
      this.updateActionUI();
    }

    updateEquipmentHint() {
      const cue = this.world.getCueSpec(), tip = this.world.getTipSpec(), table = this.world.table;
      const cloth = $('#clothPreset')?.selectedOptions[0]?.text || '标准台呢';
      const endMass = (cue.effectiveEndMass * 1000).toFixed(1);
      $('#equipmentHint').textContent = `${table.name} · ${cloth}${table.clothNapStrength ? ' / 顺毛参与阻力' : ''} · ${cue.detail}（前端有效质量 ${endMass} g）/ ${tip.label}`;
      $('#tableSpecs').textContent = `${table.width.toFixed(2)} × ${table.height.toFixed(2)} m 台面 · ${(this.world.params.radius * 2000).toFixed(2)} mm 比赛球\n角袋 ${Math.round(table.cornerMouth * 1000)} mm · 中袋 ${Math.round(table.sideMouth * 1000)} mm`;
    }

    updateMotionUI(moving) {
      $('#motionBadge').textContent = moving ? '运动中' : '静止'; $('#motionBadge').classList.toggle('moving', moving);
      $('#keyHud').classList.toggle('dimmed', moving);
      $('.stage-status').classList.toggle('busy', moving);
      $('#statusEyebrow').textContent = moving ? 'SIMULATING · 物理解算中' : 'READY · 准备击球';
      $('#statusText').textContent = moving ? '观察旋转、碰撞与走位'
        : this.activeDrill ? '实验球位已固定；打一杆后撤销可做对照'
          : this.rule.pendingChoice ? choiceFor(this.rule).waiting
            : IN_HAND_HINT[this.rule.mayStay ? 'stay' : this.rule.ballInHand]
              ?? '移动指针瞄准，向后拖动击球';
      this.updateActionUI(moving);
    }

    updateActionUI(moving = this.world.isMoving()) {
      const button = $('#shootButton');
      const label = this.placement ? '完成摆球' : this.paused ? '继续模拟' : this.rule.winner != null ? '再来一局'
        : moving ? '球运动中' : this.rule.pendingChoice ? '等待选择' : '击球';
      button.disabled = (moving && !this.paused && !this.placement) || (Boolean(this.rule.pendingChoice) && !moving && !this.paused && !this.placement);
      if (button.querySelector('strong').textContent !== label) button.querySelector('strong').textContent = label;
      $('#undoButton').disabled = this.undoStack.length === 0;
      $('#pauseButton').setAttribute('aria-pressed', String(this.paused));
      const feedback = $('#shotFeedback');
      const impact = this.lastImpactMetrics;
      const scratch = this.prediction?.events.find((event) => (event.type === 'pocket' || event.type === 'offTable') && event.ballId === 'cue');
      const idle = !moving && !this.paused && !this.placement;
      const stroke = idle ? this.strokeGeometry() : { raised: false, liftedTip: false, blocked: false, elevation: this.elevation, tipY: this.tipY };
      const warning = idle && (impact?.miscue || scratch || stroke.liftedTip || stroke.blocked);
      const message = this.placement ? '拖动球调整布局，完成后即可击球。'
        : this.paused ? '模拟已暂停，点击底部按钮继续。'
        : moving ? '正在走位，可以暂停或切换慢动作观察。'
        : this.rule.winner != null ? `P${this.rule.winner + 1} 获胜，点击「再来一局」重新开始。`
        : this.rule.pendingChoice ? '请在球台上方的面板中选择处理方式。'
        : impact?.miscue ? '击点接近球边，容易疵杆。向中心收一点。'
        : stroke.blocked ? '球杆被库边或母球后方的球挡住，这个方向打不出去，换个角度或抬高杆。'
        : stroke.liftedTip ? `球杆被库边或后方的球挡住，够不到原击点：击点已上移到${Math.abs(stroke.tipY) < 0.02 ? '中心' : `${stroke.tipY > 0 ? '高' : '低'} ${Math.round(Math.abs(stroke.tipY) * 100)}%`}，杆角 ${Math.round(stroke.elevation)}°。`
        : scratch ? (scratch.type === 'offTable' ? '预测母球会飞出台面，减小力度或降低杆角。' : '预测母球会落袋，试着减小力度或调整杆法。')
        : stroke.raised && stroke.elevation > this.elevation + 1 ? `球杆需要越过库边或后方的球，已自动抬高到 ${Math.round(stroke.elevation)}°${stroke.elevation >= 40 ? '；抬杆弧线含腾空与落地过程' : ''}。`
        : this.effectiveElevation() >= 40 ? '抬杆弧线含腾空与落地过程；起跳幅度尚未按实台标定。'
        : this.rule.mayStay ? '可直接瞄准击球，也可按住母球拖到开球线后。'
        : this.rule.ballInHand ? '自由球：按住母球拖动摆放，然后瞄准击球。'
        : '已准备好，瞄准后点击击球或按空格。';
      if (feedback.textContent !== message) feedback.textContent = message;
      feedback.classList.toggle('warning', Boolean(warning));
    }

    updateLiveTelemetry() {
      const cue = this.world.getCueBall();
      const speed = cue && !cue.pocketed ? Math.hypot(cue.vel.x, cue.vel.z) : 0;
      const rpm = cue && !cue.pocketed ? Math.hypot(cue.omega.x, cue.omega.y, cue.omega.z) * 60 / (2 * Math.PI) : 0;
      $('#speedValue').textContent = speed.toFixed(2); $('#liveRpmValue').textContent = Math.round(rpm);
      const stateLabels = { stationary: '静止', sliding: '滑动', rolling: '纯滚动', spinning: '原地旋转', airborne: '腾空', falling: '袋沿下落', pocketed: '已落袋', offTable: '飞出台面' };
      // Every stroke hops the ball by a fraction of a millimetre; calling that
      // airborne would only make the label flicker.
      const slip = cue ? Math.hypot(cue.vel.x + cue.omega.z * cue.radius, cue.vel.z - cue.omega.x * cue.radius) : 0;
      const flying = cue && (cue.posY > 0.0008 || Math.abs(cue.velY) > 0.12);
      $('#motionStateValue').textContent = stateLabels[cue?.state === 'airborne' && !flying ? (slip > 0.012 ? 'sliding' : 'rolling') : cue?.state] || '静止';
      if (cue && !cue.pocketed) {
        $('#slipValue').textContent = flying ? `离台 ${(Math.max(0, cue.posY) * 100).toFixed(1)} cm`
          : cue.pocketFall ? '袋沿失去支撑' : slip > 0.012 ? `滑差 ${slip.toFixed(2)}` : '无滑动';
      } else $('#slipValue').textContent = '—';
      $('#energyValue').textContent = this.world.totalEnergy().toFixed(2);
      const progress = this.world.inShot ? clamp(this.world.shotTime / Math.max(0.2, this.predictedShotDuration), 0, 1) : 0;
      $('#timelineProgress').style.width = `${progress * 100}%`; $('#timelineKnob').style.left = `${progress * 100}%`;
    }

    updateScoreboard() {
      $('#scoreP1').textContent = this.rule.scores[0]; $('#scoreP2').textContent = this.rule.scores[1];
      $('#mobileScore').textContent = this.world.mode === 'practice' ? '自由练习' : `P${this.rule.currentPlayer + 1} 击球 · ${this.rule.scores[0]} : ${this.rule.scores[1]}`;
      $$('.scoreboard .player').forEach((element, index) => element.classList.toggle('active', index === this.rule.currentPlayer));
      $('#shotLabel').textContent = `第 ${this.shotNumber} 杆`;
      $('#shotHint').textContent = hint(this.rule, this.world.balls.filter((ball) => !ball.pocketed && ball.id !== 'cue'));
    }

    updateAllUI() {
      // Selects first: the world is the source of truth (undo restores cloth,
      // cue and tip physics), and updateEquipmentHint reads their labels.
      $('#gameMode').value = this.world.mode;
      $('#cueType').value = this.world.cueType;
      $('#tipType').value = this.world.tipType;
      $('#clothPreset').value = this.world.clothPreset;
      this.updatePowerUI(); this.updateElevationUI(); this.updateSpinUI(); this.updateEquipmentHint(); this.updateScoreboard(); this.updateMotionUI(this.world.isMoving());
      this.updateRuleChoiceUI();
      // The panel's ball emblem follows the game: an 8, the yellow 9, a red.
      const emblem = $('.panel-ball');
      if (emblem) {
        const kind = { nine: 'nine', snooker: 'snooker' }[this.world.mode] || 'eight';
        emblem.dataset.kind = kind;
        emblem.textContent = kind === 'nine' ? '9' : kind === 'snooker' ? '' : '8';
      }
    }

    updateFps(time) {
      this.frameCount += 1;
      if (time - this.fpsTime >= 1000) {
        const fps = Math.round(this.frameCount * 1000 / (time - this.fpsTime));
        $('#fpsCounter').textContent = `${fps} FPS`; this.frameCount = 0; this.fpsTime = time;
      }
    }

    toast(message) {
      const element = $('#toast'); element.textContent = message; element.classList.add('show');
      clearTimeout(this.toastTimer); this.toastTimer = setTimeout(() => element.classList.remove('show'), 2300);
    }
  }

  App.parts.push(Panel);
})(window);
