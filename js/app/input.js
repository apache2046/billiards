(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const App = global.CueLab;
  const { $, $$ } = App;
  const { drawback } = App;
  const { BilliardsRenderer } = global.BilliardsRenderer;

  // Hold-to-adjust keys are integrated per frame for smooth, fine control:
  // WASD moves the tip contact point, Q/E scales cue speed, Z/C trims the
  // horizontal aim angle for English compensation practice and X resets that
  // trim.  Rates are deliberately slow — squirt compensation lives in tenths
  // of a degree — and holding Shift boosts them 4× for coarse moves.
  const ADJUST_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e', 'z', 'c']);
  const TIP_RATE = 0.32;      // tip offset (fraction of R) per second
  const POWER_RATE = 0.20;    // power fraction per second
  const TRIM_RATE = 0.55;     // aim trim degrees per second
  const SHIFT_BOOST = 4;
  const TURN_RATE = 0.045;    // degrees of aim per pixel, down on the shot

  // Pointer, keyboard and panel controls.
  class Input {
    bindUI() {
      $$('[data-panel]').forEach((button) => {
        button.addEventListener('click', () => this.selectPanel(button));
        button.addEventListener('keydown', (event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const tabs = $$('[data-panel]');
          const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : tabs.find((tab) => tab !== button);
          this.selectPanel(next); next.focus();
        });
      });
      $('#focusToggle').addEventListener('click', () => this.toggleFocus());
      $('#panelHelp').addEventListener('click', () => this.openHelp());
      $('#tableTheme').addEventListener('change', (event) => {
        this.renderer.tableTheme = event.target.value;
        this.savePreferences();
      });
      $('#gameMode').addEventListener('change', (event) => this.changeMode(event.target.value));
      $('#resetButton').addEventListener('click', () => this.resetRack());
      $('#soundToggle').addEventListener('click', () => {
        this.sound.setEnabled(!this.sound.enabled);
        $('#soundToggle').classList.toggle('muted', !this.sound.enabled);
        $('#soundToggle').setAttribute('aria-pressed', String(this.sound.enabled));
        $('#soundSetting').checked = this.sound.enabled;
        this.savePreferences();
        this.toast(this.sound.enabled ? '碰撞声音已开启' : '声音已关闭');
      });
      $('#soundSetting').addEventListener('change', (event) => {
        this.sound.setEnabled(event.target.checked);
        $('#soundToggle').classList.toggle('muted', !this.sound.enabled);
        this.updateToggleButtons(); this.savePreferences();
      });

      $('#helpButton').addEventListener('click', () => this.openHelp());
      $('#closeHelp').addEventListener('click', () => this.closeHelp());
      $('#helpDialog').addEventListener('click', (event) => {
        if (event.target === $('#helpDialog')) this.closeHelp();
      });

      $('#shootButton').addEventListener('click', () => this.performPrimaryAction());
      $('#powerSlider').addEventListener('input', (event) => {
        this.power = Number(event.target.value) / 100;
        this.updatePowerUI(); this.schedulePrediction();
      });
      $('#elevationSlider').addEventListener('input', (event) => {
        this.elevation = Number(event.target.value);
        this.updateElevationUI(); this.updateSpinUI(); this.schedulePrediction();
      });
      $('#clothPreset').addEventListener('change', (event) => {
        this.world.setClothPreset(event.target.value);
        this.updateEquipmentHint();
        this.schedulePrediction(true);
        const label = event.target.options[event.target.selectedIndex].text;
        this.toast(`台呢已切换为：${label}`);
      });
      $('#cueType').addEventListener('change', (event) => {
        this.world.setCueType(event.target.value);
        this.updateSpinUI(); this.updateEquipmentHint(); this.schedulePrediction(true);
        this.toast(`已切换：${event.target.selectedOptions[0].text}`);
      });
      $('#tipType').addEventListener('change', (event) => {
        this.world.setTipType(event.target.value);
        this.updateSpinUI(); this.updateEquipmentHint(); this.schedulePrediction(true);
        this.toast(`皮头设为：${event.target.selectedOptions[0].text}`);
      });
      $$('[data-drill]').forEach((button) => button.addEventListener('click', () => this.loadDrill(button.dataset.drill)));

      this.bindSpinControl();
      $$('.presets button').forEach((button) => button.addEventListener('click', () => {
        const [x, y] = button.dataset.spin.split(',').map(Number);
        this.setSpin(x, y);
        $$('.presets button').forEach((item) => item.classList.toggle('active', item === button));
      }));
      $('#centerSpin').addEventListener('click', () => this.setSpin(0, 0));

      $('#guideToggle').addEventListener('click', () => this.toggleGuides());
      $('#diamondToggle').addEventListener('click', () => {
        this.gridEnabled = !this.gridEnabled; $('#diamondToggle').classList.toggle('active', this.gridEnabled);
        this.updateToggleButtons(); this.savePreferences();
      });
      $('#trailToggle').addEventListener('click', () => {
        this.trailsEnabled = !this.trailsEnabled; $('#trailToggle').classList.toggle('active', this.trailsEnabled);
        if (!this.trailsEnabled) this.actualTrails.clear();
        this.updateToggleButtons(); this.savePreferences();
      });
      $('#cameraButton').addEventListener('click', () => {
        this.cycleView();
      });

      const assistMap = {
        assistTrajectory: 'trajectory', assistGhost: 'ghost', assistTangent: 'tangent', assistPocket: 'pocket',
      };
      // The button label always names the action it will take next (enable
      // whatever is off, otherwise disable everything), so it must follow every
      // path that changes an assist — including the individual switches.
      const updateAssistAllLabel = () => {
        const anyOff = Object.values(this.assists).some((value) => !value);
        $('#assistAll').textContent = anyOff ? '全部开启' : '全部关闭';
        this.savePreferences();
      };
      Object.entries(assistMap).forEach(([id, key]) => $(`#${id}`).addEventListener('change', (event) => {
        this.assists[key] = event.target.checked;
        updateAssistAllLabel();
      }));
      $('#assistAll').addEventListener('click', () => {
        const shouldEnable = Object.values(this.assists).some((value) => !value);
        Object.entries(assistMap).forEach(([id, key]) => { this.assists[key] = shouldEnable; $(`#${id}`).checked = shouldEnable; });
        updateAssistAllLabel();
      });
      updateAssistAllLabel();

      $('#undoButton').addEventListener('click', () => this.undo());
      $('#pauseButton').addEventListener('click', () => this.togglePause());
      $('#slowButton').addEventListener('click', () => this.cycleSlowMotion());

      this.glCanvas.addEventListener('pointerdown', (event) => this.pointerDown(event));
      this.glCanvas.addEventListener('pointermove', (event) => this.pointerMove(event));
      this.glCanvas.addEventListener('pointerup', (event) => this.pointerUp(event));
      this.glCanvas.addEventListener('pointercancel', (event) => this.pointerUp(event, true));
      this.glCanvas.addEventListener('contextmenu', (event) => event.preventDefault());
      this.glCanvas.addEventListener('wheel', (event) => {
        event.preventDefault();
        this.renderer.setZoom(event.deltaY > 0 ? 1.08 : 0.93);
      }, { passive: false });
      // A GPU reset fires webglcontextlost; without preventDefault the browser
      // never restores the context and the table freezes silently.  The
      // renderer owns no DOM listeners, so recovery is a fresh instance with
      // the camera state carried over.
      this.glCanvas.addEventListener('webglcontextlost', (event) => {
        event.preventDefault();
        // The forced pause is the handler's, not the user's: remember which,
        // so restore does not resume a shot the user had deliberately frozen.
        this.pausedBeforeContextLoss = this.paused;
        this.setPaused(true);
        this.toast('渲染上下文丢失，正在等待浏览器恢复…');
      });
      this.glCanvas.addEventListener('webglcontextrestored', () => {
        try {
          const old = this.renderer;
          this.renderer = new BilliardsRenderer(this.glCanvas);
          this.renderer.setTable(this.world.table);
          this.renderer.setBallStyle(this.ballSkin);
          this.renderer.tableTheme = old.tableTheme;
          this.renderer.cameraMode = old.cameraMode;
          this.renderer.zoom = old.zoom;
          this.renderer.orbit = old.orbit ? { ...old.orbit } : null;
          this.renderer.setAddress(old.address);
          this.renderer.updateCamera();
          this.setPaused(this.pausedBeforeContextLoss === true);
          this.toast('渲染已恢复');
        } catch (error) {
          console.error(error);
          $('#webglError').hidden = false;
        }
      });

      $('#placementToggle').addEventListener('click', () => this.togglePlacement());
      $('#ruleChoice').addEventListener('click', (event) => {
        const option = event.target.closest('[data-choice]');
        if (option) this.applyRuleChoice(option.dataset.choice);
      });
      $('#pushOutToggle').addEventListener('click', () => this.togglePushOut());
      $('#trayClear').addEventListener('click', () => this.clearTableToTray());
      $('#ballSkin').addEventListener('change', (event) => this.setBallSkin(event.target.value));

      // Space presses a control only for somebody who reached it by keyboard.
      // After a mouse click it plays the shot: left on 撤销 it would otherwise
      // take back a second one.  (Sliders keep their arrow keys either way.)
      let reachedByMouse = false;
      document.addEventListener('pointerdown', () => { reachedByMouse = true; }, true);
      window.addEventListener('keydown', (event) => {
        if (event.key === 'Tab') reachedByMouse = false;
        const active = document.activeElement;
        const typing = active && (active.tagName === 'TEXTAREA' || active.isContentEditable
          || (active.tagName === 'INPUT' && !/^(range|checkbox|radio|button)$/.test(active.type)));
        if (typing) return;
        if (event.code === 'Space' && !reachedByMouse && active?.matches('button, input, select')) return;
        this.shiftHeld = event.shiftKey;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if ($('#helpDialog').open) return; // the dialog owns the keyboard (Esc closes it natively)
        const key = event.key.toLowerCase();
        const shortcut = event.code === 'Space' || event.key === 'Escape'
          || ADJUST_KEYS.has(key) || 'rgmxbfv'.includes(key);
        if (shortcut && active && active !== document.body && typeof active.blur === 'function') active.blur();
        if (ADJUST_KEYS.has(key)) {
          this.keys.add(key);
          event.preventDefault();
          return;
        }
        if (event.repeat) return;
        if (event.code === 'Space') { event.preventDefault(); this.performPrimaryAction(); }
        else if (key === 'r') this.resetRack();
        else if (key === 'g') this.toggleGuides();
        else if (key === 'm') { $('#slowButton').click(); }
        else if (key === 'x') this.resetAimTrim();
        else if (key === 'b') this.togglePlacement();
        else if (key === 'f') this.toggleFocus();
        else if (key === 'v') this.cycleView();
        else if (event.key === 'Escape') this.togglePause();
      });
      window.addEventListener('keyup', (event) => {
        this.shiftHeld = event.shiftKey;
        this.keys.delete(event.key.toLowerCase());
      });
      document.addEventListener('visibilitychange', () => { if (document.hidden) this.sound.roll(0); });
      window.addEventListener('blur', () => { this.keys.clear(); this.shiftHeld = false; });
      window.addEventListener('resize', () => this.schedulePrediction(true));
    }

    bindSpinControl() {
      const control = $('#spinControl');
      let activePointer = null;
      control.addEventListener('keydown', (event) => {
        const delta = event.shiftKey ? 0.08 : 0.02;
        const changes = { ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, delta], ArrowDown: [0, -delta] };
        if (event.key === 'Home') { event.preventDefault(); this.setSpin(0, 0); }
        else if (changes[event.key]) {
          event.preventDefault();
          this.setSpin(this.tipX + changes[event.key][0], this.tipY + changes[event.key][1]);
        }
      });
      const update = (event) => {
        const rect = control.getBoundingClientRect();
        let x = (event.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.39);
        let y = ((rect.top + rect.height / 2) - event.clientY) / (rect.height * 0.39);
        const length = Math.hypot(x, y);
        if (length > 0.9) { x *= 0.9 / length; y *= 0.9 / length; }
        this.setSpin(x, y);
      };
      control.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return; // right-click must not re-aim the tip
        activePointer = event.pointerId; control.setPointerCapture(activePointer); update(event); this.sound.ensure();
      });
      control.addEventListener('contextmenu', (event) => event.preventDefault());
      control.addEventListener('pointermove', (event) => { if (event.pointerId === activePointer) update(event); });
      const release = (event) => { if (event.pointerId === activePointer) activePointer = null; };
      control.addEventListener('pointerup', release); control.addEventListener('pointercancel', release);
    }

    pointerDown(event) {
      if (event.button === 2) {
        if (this.drag || this.placementDrag || this.renderer.cameraMode === 'top') return;
        this.viewDrag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: 0 };
        this.glCanvas.setPointerCapture(event.pointerId);
        this.stage.classList.add('orbiting');
        return;
      }
      // A second primary pointer (second finger) must not usurp a live charge
      // or placement drag — its release would fire a shot nobody meant.  On
      // touch it reads as a pinch or a resting palm, so abort the charge
      // outright rather than letting the first finger's release fire.
      if (event.button !== 0 || this.viewDrag || this.drag || this.placementDrag
        || this.world.isMoving() || this.paused || this.swing) {
        if (this.drag && event.pointerType === 'touch' && event.pointerId !== this.drag.pointerId) {
          this.finishChargeDrag(true);
        }
        return;
      }
      this.sound.ensure();
      if (this.placement) { this.beginPlacementDrag(event); return; }
      if (this.rule.ballInHand && this.beginCueInHandDrag(event)) return;
      if (!this.aimsByTurning(event)) this.updateAimFromPointer(event);
      this.drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: 0 };
      this.glCanvas.setPointerCapture(event.pointerId);
      this.stage.classList.add('charging');
      this.positionPowerFloat(event);
    }

    pointerMove(event) {
      // Chorded mouse buttons share one pointer: releasing one button while
      // another stays held arrives as pointermove (pointerup only fires for
      // the last button up).  Each drag therefore also ends here the moment
      // its own button leaves the buttons bitmask — otherwise an orbit or a
      // charge would outlive its button and stick to the bare hover.
      if (this.viewDrag && event.pointerId === this.viewDrag.pointerId) {
        if ((event.buttons & 2) === 0) { this.endViewDrag(false); return; }
        const dx = event.clientX - this.viewDrag.x, dy = event.clientY - this.viewDrag.y;
        this.viewDrag.x = event.clientX; this.viewDrag.y = event.clientY;
        this.viewDrag.moved += Math.abs(dx) + Math.abs(dy);
        this.renderer.orbitBy(dx, dy);
        return;
      }
      if (this.placementDrag && event.pointerId === this.placementDrag.pointerId) {
        if ((event.buttons & 1) === 0) { this.endPlacementDrag(false); return; }
        this.movePlacementBall(event);
        return;
      }
      if (this.drag && event.pointerId === this.drag.pointerId) {
        if ((event.buttons & 1) === 0) { this.finishChargeDrag(false); return; }
        const cue = this.world.getCueBall();
        const centre = this.renderer.project({ x: cue.pos.x, y: cue.radius, z: cue.pos.z });
        const ahead = this.renderer.project({ x: cue.pos.x + this.aimDirection.x * 0.25, y: cue.radius, z: cue.pos.z + this.aimDirection.z * 0.25 });
        if (!centre || !ahead) return;
        const screenDirection = V2.normalize({ x: ahead.x - centre.x, z: ahead.y - centre.y });
        const dx = event.clientX - this.drag.startX, dy = event.clientY - this.drag.startY;
        const pull = Math.max(0, -(dx * screenDirection.x + dy * screenDirection.z));
        this.drag.moved = Math.max(this.drag.moved, Math.hypot(dx, dy));
        this.power = clamp(0.03 + pull / 190, 0.03, 1);
        this.pullback = drawback(this.power);
        this.updatePowerUI(); this.positionPowerFloat(event); this.schedulePrediction();
      } else if (!this.drag && !this.viewDrag && !this.placementDrag
        && event.pointerType !== 'touch'
        && !this.world.isMoving() && !this.paused && !this.placement && !this.swing) {
        // Hover aiming belongs to a bare mouse/pen pointer only: while any
        // drag is live, moves from OTHER pointers must not re-aim the locked
        // charge — and on touch the only pointers that can ever reach this
        // branch are extra fingers (touch aiming happens inside the charge
        // drag itself), so touch never hover-aims at all.
        if (this.aimsByTurning(event)) this.turnAim(event.movementX * TURN_RATE);
        else this.updateAimFromPointer(event);
      }
    }

    // Down on the shot the view turns with the aim, so a point under the
    // pointer would run away from it: there the mouse turns the aim instead.
    aimsByTurning(event) {
      return this.renderer.cameraMode === 'player' && event.pointerType !== 'touch';
    }

    pointerUp(event, cancelled = false) {
      // pointerup means every button is up, so whichever drag is still alive
      // ends here regardless of which button happened to be released last.
      if (this.viewDrag && event.pointerId === this.viewDrag.pointerId) {
        this.endViewDrag(cancelled);
        return;
      }
      if (this.placementDrag && event.pointerId === this.placementDrag.pointerId) {
        this.endPlacementDrag(cancelled);
        return;
      }
      if (!this.drag || event.pointerId !== this.drag.pointerId) return;
      this.finishChargeDrag(cancelled);
    }

    endViewDrag(cancelled) {
      const now = performance.now();
      if (!cancelled && this.viewDrag.moved < 6 && now - this.lastRightUp < 380) {
        if (this.renderer.resetOrbit()) this.toast('视角已复位');
      }
      this.lastRightUp = now;
      this.viewDrag = null;
      this.stage.classList.remove('orbiting');
    }

    finishChargeDrag(cancelled) {
      const shouldShoot = !cancelled && this.drag.moved > 11;
      this.drag = null; this.stage.classList.remove('charging');
      if (shouldShoot) this.stroke();
      if (!this.swing) this.pullback = 0;
    }

    positionPowerFloat(event) {
      const rect = this.stage.getBoundingClientRect();
      const element = $('#powerFloat');
      element.style.left = `${clamp(event.clientX - rect.left + 16, 10, rect.width - 110)}px`;
      element.style.top = `${clamp(event.clientY - rect.top - 18, 55, rect.height - 35)}px`;
      $('#dragPowerBar').style.width = `${this.power * 100}%`;
      $('#dragPowerLabel').textContent = `${Math.round(this.power * 100)}%`;
    }

    updateAimFromPointer(event) {
      const cue = this.world.getCueBall();
      if (!cue || cue.pocketed) return;
      const point = this.renderer.screenToTable(event.clientX, event.clientY, cue.radius);
      if (!point) return;
      const vector = V2.sub(point, cue.pos);
      if (V2.length(vector) < cue.radius * 1.4) return;
      this.aimDirection = V2.normalize(vector);
      if (this.aimTrim) { this.aimTrim = 0; this.updateHud(); }
      this.schedulePrediction();
    }

    setSpin(x, y) {
      let tipX = clamp(x, -0.9, 0.9), tipY = clamp(y, -0.9, 0.9);
      const length = Math.hypot(tipX, tipY);
      if (length > 0.9) { tipX *= 0.9 / length; tipY *= 0.9 / length; }
      this.tipX = tipX; this.tipY = tipY;
      this.updateSpinUI(); this.schedulePrediction();
      $$('.presets button').forEach((item) => item.classList.remove('active'));
    }

    // Positive degrees swing the aim toward the shooter's right.
    turnAim(degrees) {
      const radians = degrees * Math.PI / 180, c = Math.cos(radians), s = Math.sin(radians), d = this.aimDirection;
      this.aimDirection = V2.normalize({ x: d.x * c - d.z * s, z: d.x * s + d.z * c });
      this.schedulePrediction();
    }

    // The same as a deliberate allowance for English, kept on the read-out.
    rotateAim(degrees) {
      this.turnAim(degrees);
      this.aimTrim += degrees;
      this.updateHud();
      this.schedulePrediction();
    }

    applyKeyControls(dt) {
      if (!this.keys.size || this.swing) return;
      const has = (key) => this.keys.has(key);
      const step = dt * (this.shiftHeld ? SHIFT_BOOST : 1);
      const dTipX = (has('d') ? 1 : 0) - (has('a') ? 1 : 0);
      const dTipY = (has('w') ? 1 : 0) - (has('s') ? 1 : 0);
      const dPower = (has('e') ? 1 : 0) - (has('q') ? 1 : 0);
      const dTrim = (has('c') ? 1 : 0) - (has('z') ? 1 : 0);
      if (dTipX || dTipY) this.setSpin(this.tipX + dTipX * TIP_RATE * step, this.tipY + dTipY * TIP_RATE * step);
      if (dPower) {
        this.power = clamp(this.power + dPower * POWER_RATE * step, 0.03, 1);
        this.updatePowerUI(); this.schedulePrediction();
      }
      if (dTrim) this.rotateAim(dTrim * TRIM_RATE * step);
    }

    resetAimTrim() {
      if (!this.aimTrim) { this.toast('当前没有让点微调'); return; }
      this.rotateAim(-this.aimTrim);
      this.aimTrim = 0;
      this.updateHud();
      this.toast('让点微调已复位');
    }
  }

  App.parts.push(Input);
})(window);
