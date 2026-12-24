(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const App = global.CueLab;

  // Linear-light colours: they are drawn into the lit scene.
  const MINT = [0.13, 0.92, 0.55], GOLD = [0.86, 0.52, 0.12], PALE = [0.80, 0.92, 0.86];
  const LIFT = 0.004;
  const on = (x, z, y = 0) => ({ x, y: Math.max(0, y) + LIFT, z });
  const lifted = (path) => {
    const end = path.findIndex((p) => p.pocketed);
    return (end < 0 ? path : path.slice(0, end)).map((p) => on(p.x, p.z, p.y));
  };

  // The teaching overlay: lines and a ghost ball that lie in the scene, with
  // labels and impact rings drawn over it.
  class Guides {
    resizeGuideCanvas() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(this.guideCanvas.clientWidth * dpr));
      const height = Math.max(1, Math.round(this.guideCanvas.clientHeight * dpr));
      if (this.guideCanvas.width !== width || this.guideCanvas.height !== height) { this.guideCanvas.width = width; this.guideCanvas.height = height; }
      this.guideContext.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    drawGuides(time) {
      this.resizeGuideCanvas();
      const ctx = this.guideContext;
      ctx.clearRect(0, 0, this.guideCanvas.clientWidth, this.guideCanvas.clientHeight);
      const resting = !this.world.isMoving();
      if (this.guidesEnabled && resting && this.prediction) this.drawPredictionLabels(ctx);
      if (this.rule.ballInHand && resting && !this.placement) this.drawBallInHand(ctx);
      this.drawEffects(ctx, time);
    }

    // The guides that lie on the table, handed to the renderer as one
    // immutable set.  Rebuilt only when something they show has changed.
    sceneGuides() {
      const resting = !this.world.isMoving(), prediction = this.guidesEnabled && resting ? this.prediction : null;
      const key = [this.gridEnabled, this.trailsEnabled && `${this.trailVersion}:${this.actualTrails.size}`, this.world.mode,
        prediction && [JSON.stringify(this.assists), this.tipX, this.aimDirection.x, this.aimDirection.z]].join('|');
      if (this.guideCache?.key !== key || this.guideCache.prediction !== prediction) {
        const guides = { id: this.guideSerial += 1, lines: [], dots: [], ghost: null };
        if (this.gridEnabled) this.gridLines(guides);
        if (this.trailsEnabled) this.trailLines(guides);
        if (prediction) this.predictionLines(guides);
        this.guideCache = { key, prediction, guides };
      }
      return this.guideCache.guides;
    }

    // A dashed ring marks a cue ball that may be picked up and placed.
    drawBallInHand(ctx) {
      const cue = this.world.getCueBall();
      if (!cue || cue.pocketed) return;
      const centre = this.renderer.project({ x: cue.pos.x, y: cue.radius, z: cue.pos.z });
      if (!centre) return;
      const radius = this.renderer.ballScreenRadius(cue) * 1.7;
      ctx.save();
      ctx.strokeStyle = 'rgba(236, 201, 109, .9)'; ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
      this.tag(ctx, { x: cue.pos.x, y: cue.radius, z: cue.pos.z }, radius + 13,
        this.rule.mayStay ? '原地打，或拖到线后' : { kitchen: '线后自由球', d: 'D 区手中球' }[this.rule.ballInHand] || '自由球');
    }

    gridLines({ lines, dots }) {
      const { width: W, height: H } = this.world.table, look = { colour: MINT, opacity: 0.16, width: 1 };
      for (let i = 1; i < 8; i += 1) {
        const x = -W / 2 + W * i / 8;
        lines.push({ ...look, points: [on(x, -H / 2), on(x, H / 2)] });
        [-1, 1].forEach((side) => dots.push({ ...on(x, side * (H / 2 - 0.012)), colour: MINT, opacity: 0.45, size: 4.5 }));
      }
      for (let i = 1; i < 4; i += 1) lines.push({ ...look, points: [on(-W / 2, -H / 2 + H * i / 4), on(W / 2, -H / 2 + H * i / 4)] });
    }

    // Where the balls actually went, fainter than a prediction.
    trailLines({ lines }) {
      for (const [id, path] of this.actualTrails) {
        const cue = id === 'cue';
        lines.push({ points: lifted(path), colour: cue ? MINT : GOLD, opacity: cue ? 0.62 : 0.40, width: cue ? 2 : 1.5, dash: [0.012, 0.012] });
      }
    }

    predictionLines(guides) {
      const { lines, dots } = guides, { firstHit, paths } = this.prediction;
      const targetId = firstHit ? (firstHit.aId === 'cue' ? firstHit.bId : firstHit.aId) : null;
      if (this.assists.trajectory) for (const id of [targetId, 'cue']) {
        const path = id && paths.get(id);
        if (!path || path.length < 2) continue;
        const cue = id === 'cue', points = lifted(path);
        lines.push({ points, colour: cue ? MINT : GOLD, opacity: 0.92, width: cue ? 2.4 : 2.1, dash: cue ? null : [0.030, 0.016], glow: 0.28, fade: 0.55 });
        // One dot every 28 samples: evenly spaced in time, so they close up as
        // the ball slows.
        for (let i = 18; i < points.length; i += 28) dots.push({ ...points[i], colour: cue ? MINT : GOLD, opacity: 0.95, size: 4 });
      }
      const cue = this.world.getCueBall(), thin = { colour: PALE, opacity: 0.55, width: 1.3, dash: [0.010, 0.012] };
      const ray = (from, to, look) => lines.push({ ...thin, ...look, points: [on(from.x, from.z), on(to.x, to.z)] });
      if (Math.abs(this.tipX) >= 0.025 && cue && !cue.pocketed) ray(cue.pos, this.originalLineEnd());
      const rail = this.predictedRailEvent;
      if (rail?.incoming && rail?.outgoing) {
        const { position } = rail, reach = (v, d) => V2.add(position, V2.scale(V2.normalize(v), d));
        ray(reach(rail.incoming, -0.19), position, { colour: GOLD, opacity: 0.8 });
        ray(position, reach(rail.outgoing, 0.19), { colour: MINT, opacity: 0.85 });
        ray(position, reach(rail.normal, 0.14), { opacity: 0.45 });
      }
      const contact = this.predictedAimContact();
      if (!contact) return;
      if (this.assists.ghost) guides.ghost = { x: contact.ghost.x, z: contact.ghost.z };
      if (this.assists.tangent) ray(contact.ghost, this.tangentEnd(contact), { opacity: 0.75 });
      if (this.assists.pocket) this.pocketCorridor(contact).forEach(([from, to]) => ray(from, to, { colour: GOLD, opacity: 0.5, dash: [0.016, 0.018] }));
    }

    // Text for the guides above, in screen space so it stays readable.
    drawPredictionLabels(ctx) {
      const cue = this.world.getCueBall();
      if (Math.abs(this.tipX) >= 0.025 && cue && !cue.pocketed) this.note(ctx, this.originalLineEnd(), '原瞄向');
      const rail = this.predictedRailEvent;
      if (rail?.incoming && rail?.outgoing) {
        this.tag(ctx, { x: rail.position.x, y: 0.045, z: rail.position.z }, 17,
          `${this.railEffectLabel(rail, true)}  ${rail.incidentAngle.toFixed(1)}°→${rail.reboundAngle.toFixed(1)}°`);
      }
      const contact = this.predictedAimContact();
      if (!contact) return;
      if (this.assists.tangent) this.note(ctx, this.tangentEnd(contact), '90° 分离线');
      this.tag(ctx, { x: contact.ghost.x, y: cue.radius * 2.4, z: contact.ghost.z }, 14, `切球 ${contact.cutAngle.toFixed(1)}°`);
    }

    tag(ctx, point, lift, label) {
      const p = this.renderer.project(point);
      if (!p) return;
      ctx.save(); ctx.font = '600 11px ui-monospace, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      const width = ctx.measureText(label).width + 14, screen = this.renderer.cssWidth;
      // Near the edge of a phone's screen the label moves in to stay readable.
      const x = p.x > 0 && p.x < screen ? clamp(p.x, width / 2 + 5, screen - width / 2 - 5) : p.x;
      ctx.fillStyle = 'rgba(8, 16, 15, .78)';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x - width / 2, p.y - lift - 9, width, 18, 5);
      else ctx.rect(x - width / 2, p.y - lift - 9, width, 18);
      ctx.fill();
      ctx.fillStyle = '#e4f7ef'; ctx.fillText(label, x, p.y - lift + 0.5);
      ctx.restore();
    }

    note(ctx, point, label) {
      const p = this.renderer.project({ x: point.x, y: 0.012, z: point.z });
      if (!p) return;
      ctx.save(); ctx.font = '10px system-ui, sans-serif'; ctx.fillStyle = 'rgba(232, 246, 240, .82)';
      ctx.shadowColor = 'rgba(0, 0, 0, .7)'; ctx.shadowBlur = 3;
      ctx.fillText(label, p.x + 5, p.y - 3);
      ctx.restore();
    }

    // The straight line of aim, for comparison with the squirted path.
    originalLineEnd() {
      return V2.add(this.world.getCueBall().pos, V2.scale(this.aimDirection, 0.48));
    }

    tangentEnd(contact) {
      const tangent = V2.perp(contact.normal), path = this.prediction.paths.get('cue') || [];
      const past = path.length > 4 ? V2.sub(path[Math.min(path.length - 1, 30)], contact.ghost) : tangent;
      return V2.add(contact.ghost, V2.scale(tangent, V2.dot(past, tangent) >= 0 ? 0.31 : -0.31));
    }

    choosePocket(ball, outgoing) {
      let best = null;
      for (const pocket of this.world.table.pockets) {
        const vector = V2.sub(pocket, ball.pos), distance = V2.length(vector), direction = V2.normalize(vector);
        const angle = Math.acos(clamp(V2.dot(direction, outgoing), -1, 1));
        const obstruction = this.world.balls.some((other) => {
          if (other.id === ball.id || other.pocketed || other.id === 'cue') return false;
          const rel = V2.sub(other.pos, ball.pos); const along = V2.dot(rel, direction);
          if (along <= 0 || along >= distance) return false;
          const side = Math.abs(V2.cross(rel, direction));
          return side < ball.radius + other.radius + 0.004;
        });
        const score = angle * 2.2 + distance * 0.12 + (obstruction ? 4 : 0);
        if (!best || score < best.score) best = { pocket, direction, distance, angle, obstruction, score };
      }
      return best;
    }

    // Two lines that bracket the object ball's way into the pocket it is
    // being cut towards, or none if that pocket is out of reach.
    pocketCorridor(contact) {
      const choice = this.choosePocket(contact.ball, contact.normal);
      if (!choice || choice.angle > 72 * Math.PI / 180 || choice.obstruction) return [];
      const across = V2.perp(choice.direction), half = Math.max(0.008, this.world.table.pocketRadius - contact.ball.radius * 0.7);
      return [1, -1].map((side) => [V2.add(contact.ball.pos, V2.scale(across, side * half)), V2.add(choice.pocket, V2.scale(across, side * half * 0.34))]);
    }

    drawEffects(ctx, time) {
      this.effects = this.effects.filter((effect) => time - effect.born < effect.life);
      this.effects.forEach((effect) => {
        // The rAF timestamp can lag performance.now() (effect.born) by a full
        // slow frame; a negative age once fed ctx.arc a negative radius,
        // which throws and permanently kills the frame loop.
        const age = Math.max(0, (time - effect.born) / effect.life);
        const p = this.renderer.project({ x: effect.position.x, y: 0.025, z: effect.position.z });
        if (!p) return;
        const color = effect.type === 'pocket' ? '229,189,101' : effect.type === 'rail' ? '190,224,212' : '97,244,199';
        ctx.save(); ctx.strokeStyle = `rgba(${color},${(1 - age) * .7})`; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(p.x, p.y, 3 + age * 15 * Math.min(effect.strength, 1.8), 0, Math.PI * 2); ctx.stroke();
        if (effect.type === 'ball') {
          for (let i = 0; i < 4; i += 1) {
            const a = i * Math.PI / 2 + age;
            ctx.beginPath(); ctx.moveTo(p.x + Math.cos(a) * 3, p.y + Math.sin(a) * 3); ctx.lineTo(p.x + Math.cos(a) * (4 + age * 10), p.y + Math.sin(a) * (4 + age * 10)); ctx.stroke();
          }
        }
        ctx.restore();
      });
    }
  }

  App.parts.push(Guides);
})(window);
