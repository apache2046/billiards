(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const App = global.CueLab;

  // The teaching overlay drawn over the table.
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
      const width = this.guideCanvas.clientWidth, height = this.guideCanvas.clientHeight;
      ctx.clearRect(0, 0, width, height);
      if (this.gridEnabled) this.drawTableGrid(ctx);
      if (this.trailsEnabled) this.drawActualTrails(ctx);
      if (this.guidesEnabled && !this.world.isMoving() && this.prediction) this.drawPrediction(ctx);
      if (this.rule.ballInHand && !this.world.isMoving() && !this.placement) this.drawBallInHand(ctx);
      this.drawEffects(ctx, time);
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
      ctx.setLineDash([]); ctx.font = '600 9px ui-monospace, monospace'; ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(5,20,16,.8)';
      const label = { kitchen: '线后自由球', d: 'D 区手中球' }[this.rule.ballInHand] || '自由球';
      const w = ctx.measureText(label).width;
      ctx.fillRect(centre.x - w / 2 - 5, centre.y - radius - 19, w + 10, 15);
      ctx.fillStyle = '#f3e3b0'; ctx.fillText(label, centre.x, centre.y - radius - 8);
      ctx.restore();
    }

    tableClip(ctx) {
      const t = this.world.table, y = 0.005;
      const points = [
        this.renderer.project({ x: -t.width / 2, y, z: -t.height / 2 }), this.renderer.project({ x: t.width / 2, y, z: -t.height / 2 }),
        this.renderer.project({ x: t.width / 2, y, z: t.height / 2 }), this.renderer.project({ x: -t.width / 2, y, z: t.height / 2 }),
      ];
      if (points.some((p) => !p)) return false;
      ctx.beginPath(); ctx.moveTo(points[0].x, points[0].y); points.slice(1).forEach((p) => ctx.lineTo(p.x, p.y)); ctx.closePath(); ctx.clip();
      return true;
    }

    drawTableGrid(ctx) {
      const t = this.world.table;
      ctx.save(); if (!this.tableClip(ctx)) { ctx.restore(); return; }
      // Solid hairlines remain readable in perspective without the moiré produced by tiny dashes.
      ctx.lineWidth = 0.55; ctx.strokeStyle = 'rgba(178, 233, 214, .075)'; ctx.setLineDash([]);
      for (let i = 1; i < 8; i += 1) {
        const x = -t.width / 2 + t.width * i / 8;
        this.screenLine(ctx, { x, z: -t.height / 2 }, { x, z: t.height / 2 });
      }
      for (let i = 1; i < 4; i += 1) {
        const z = -t.height / 2 + t.height * i / 4;
        this.screenLine(ctx, { x: -t.width / 2, z }, { x: t.width / 2, z });
      }
      ctx.fillStyle = 'rgba(203, 242, 228, .18)';
      for (let i = 1; i < 8; i += 1) {
        [-1, 1].forEach((side) => {
          const p = this.renderer.project({ x: -t.width / 2 + t.width * i / 8, y: 0.007, z: side * (t.height / 2 - 0.012) });
          if (p) { ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.PI / 4); ctx.fillRect(-2, -2, 4, 4); ctx.restore(); }
        });
      }
      ctx.restore();
    }

    screenLine(ctx, a, b, y = 0.006) {
      const pa = this.renderer.project({ x: a.x, y, z: a.z }), pb = this.renderer.project({ x: b.x, y, z: b.z });
      if (!pa || !pb) return;
      ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
    }

    drawActualTrails(ctx) {
      ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      for (const [id, path] of this.actualTrails) {
        if (path.length < 2) continue;
        // Dotted and dimmer than the solid prediction, but still readable on
        // its own while a shot runs (the prediction is hidden then).
        ctx.strokeStyle = id === 'cue' ? 'rgba(97, 244, 199, .5)' : 'rgba(229, 189, 101, .36)';
        ctx.lineWidth = id === 'cue' ? 1.7 : 1.3; ctx.setLineDash([1.5, 4.5]);
        this.drawWorldPath(ctx, path);
      }
      ctx.restore();
    }

    drawPrediction(ctx) {
      if (this.assists.trajectory) {
        ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        const firstEvent = this.prediction.firstHit;
        const targetId = firstEvent ? (firstEvent.aId === 'cue' ? firstEvent.bId : firstEvent.aId) : null;
        for (const [id, path] of this.prediction.paths) {
          if (path.length < 2) continue;
          const isCue = id === 'cue', isTarget = id === targetId;
          if (!isCue && !isTarget) continue;
          ctx.strokeStyle = isCue ? 'rgba(92, 244, 199, .86)' : 'rgba(235, 192, 94, .86)';
          ctx.shadowColor = isCue ? 'rgba(50, 238, 183, .55)' : 'rgba(229, 189, 101, .42)';
          ctx.shadowBlur = 7; ctx.lineWidth = isCue ? 2.1 : 1.8; ctx.setLineDash(isCue ? [] : [7, 4]);
          this.drawWorldPath(ctx, path);
          ctx.shadowBlur = 0; this.drawPathDots(ctx, path, isCue ? '#74f4cd' : '#ecc96d');
        }
        ctx.restore();
      }

      this.drawAimAllowance(ctx);
      this.drawCushionImpactGuide(ctx);

      const contact = this.predictedAimContact();
      if (!contact) return;
      const cue = this.world.getCueBall();
      if (this.assists.ghost) {
        const centre = this.renderer.project({ x: contact.ghost.x, y: cue.radius, z: contact.ghost.z });
        const edge = this.renderer.project({ x: contact.ghost.x + cue.radius, y: cue.radius, z: contact.ghost.z });
        if (centre && edge) {
          const radius = Math.hypot(edge.x - centre.x, edge.y - centre.y);
          ctx.save(); ctx.strokeStyle = 'rgba(238, 255, 249, .88)'; ctx.lineWidth = 1.2; ctx.setLineDash([4, 4]);
          ctx.shadowColor = 'rgba(97,244,199,.45)'; ctx.shadowBlur = 5;
          ctx.beginPath(); ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2); ctx.stroke();
          ctx.restore();
        }
      }

      if (this.assists.tangent) this.drawTangentGuide(ctx, contact);
      if (this.assists.pocket) this.drawPocketCorridor(ctx, contact);
      const labelPoint = this.renderer.project({ x: contact.ghost.x, y: cue.radius * 2.2, z: contact.ghost.z });
      if (labelPoint) {
        ctx.save(); ctx.font = '600 9px ui-monospace, monospace';
        const label = `切球 ${contact.cutAngle.toFixed(1)}°`;
        const w = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(5,20,16,.82)'; ctx.fillRect(labelPoint.x - w / 2 - 5, labelPoint.y - 11, w + 10, 17);
        ctx.fillStyle = '#d9f8ed'; ctx.textAlign = 'center'; ctx.fillText(label, labelPoint.x, labelPoint.y); ctx.restore();
      }
    }

    drawAimAllowance(ctx) {
      if (Math.abs(this.tipX) < 0.025) return;
      const cue = this.world.getCueBall();
      if (!cue || cue.pocketed) return;
      const end = V2.add(cue.pos, V2.scale(this.aimDirection, 0.48));
      ctx.save();
      ctx.strokeStyle = 'rgba(225,238,233,.32)'; ctx.lineWidth = 0.9; ctx.setLineDash([3, 5]);
      this.screenLine(ctx, cue.pos, end, 0.014);
      const p = this.renderer.project({ x: end.x, y: 0.014, z: end.z });
      if (p) {
        ctx.fillStyle = 'rgba(220,235,229,.58)'; ctx.font = '7px ui-monospace, monospace';
        ctx.fillText('原瞄向', p.x + 4, p.y - 3);
      }
      ctx.restore();
    }

    drawCushionImpactGuide(ctx) {
      const event = this.predictedRailEvent;
      if (!event?.incoming || !event?.outgoing) return;
      const incoming = V2.normalize(event.incoming);
      const outgoing = V2.normalize(event.outgoing);
      const start = V2.sub(event.position, V2.scale(incoming, 0.19));
      const end = V2.add(event.position, V2.scale(outgoing, 0.19));
      const normalEnd = V2.add(event.position, V2.scale(event.normal, 0.14));
      ctx.save(); ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
      ctx.strokeStyle = 'rgba(229,189,101,.60)'; this.screenLine(ctx, start, event.position, 0.016);
      ctx.strokeStyle = 'rgba(97,244,199,.74)'; this.screenLine(ctx, event.position, end, 0.016);
      ctx.strokeStyle = 'rgba(224,239,233,.32)'; this.screenLine(ctx, event.position, normalEnd, 0.016);
      const p = this.renderer.project({ x: event.position.x, y: 0.045, z: event.position.z });
      if (p) {
        const label = `${this.railEffectLabel(event, true)}  ${event.incidentAngle.toFixed(1)}°→${event.reboundAngle.toFixed(1)}°`;
        ctx.font = '600 8px ui-monospace, monospace';
        const width = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(5,20,16,.86)'; ctx.fillRect(p.x - width / 2 - 6, p.y - 17, width + 12, 16);
        ctx.fillStyle = '#e6f8f1'; ctx.textAlign = 'center'; ctx.fillText(label, p.x, p.y - 6);
      }
      ctx.restore();
    }

    drawWorldPath(ctx, path) {
      let started = false; ctx.beginPath();
      for (const point of path) {
        if (point.pocketed) break;
        const screen = this.renderer.project({ x: point.x, y: Math.max(0, point.y || 0) + 0.009, z: point.z });
        if (!screen) continue;
        if (!started) { ctx.moveTo(screen.x, screen.y); started = true; } else ctx.lineTo(screen.x, screen.y);
      }
      if (started) ctx.stroke();
    }

    drawPathDots(ctx, path, color) {
      ctx.fillStyle = color;
      for (let i = 18; i < path.length; i += 28) {
        if (path[i].pocketed) break;
        const p = this.renderer.project({ x: path[i].x, y: Math.max(0, path[i].y || 0) + 0.012, z: path[i].z });
        if (!p) continue;
        ctx.beginPath(); ctx.arc(p.x, p.y, 1.7, 0, Math.PI * 2); ctx.fill();
      }
    }

    drawTangentGuide(ctx, contact) {
      const tangent = V2.perp(contact.normal);
      const cuePath = this.prediction.paths.get('cue') || [];
      let sign = 1;
      if (cuePath.length > 4) {
        const last = cuePath[Math.min(cuePath.length - 1, 30)];
        const delta = V2.sub(last, contact.ghost);
        sign = V2.dot(delta, tangent) >= 0 ? 1 : -1;
      }
      const start = contact.ghost;
      const end = V2.add(start, V2.scale(tangent, 0.31 * sign));
      ctx.save(); ctx.strokeStyle = 'rgba(239, 249, 245, .54)'; ctx.lineWidth = 1; ctx.setLineDash([3, 5]);
      this.screenLine(ctx, start, end, 0.012);
      const p = this.renderer.project({ x: end.x, y: 0.012, z: end.z });
      if (p) { ctx.fillStyle = 'rgba(235,247,243,.7)'; ctx.font = '8px sans-serif'; ctx.fillText('90° 分离线', p.x + 4, p.y - 2); }
      ctx.restore();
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

    drawPocketCorridor(ctx, contact) {
      const choice = this.choosePocket(contact.ball, contact.normal);
      if (!choice || choice.angle > 72 * Math.PI / 180 || choice.obstruction) return;
      const perpendicular = V2.perp(choice.direction);
      const halfWidth = Math.max(0.008, this.world.table.pocketRadius - contact.ball.radius * 0.7);
      const startA = V2.add(contact.ball.pos, V2.scale(perpendicular, halfWidth));
      const startB = V2.add(contact.ball.pos, V2.scale(perpendicular, -halfWidth));
      const endA = V2.add(choice.pocket, V2.scale(perpendicular, halfWidth * 0.34));
      const endB = V2.add(choice.pocket, V2.scale(perpendicular, -halfWidth * 0.34));
      ctx.save(); ctx.strokeStyle = 'rgba(229,189,101,.30)'; ctx.lineWidth = 1; ctx.setLineDash([5, 6]);
      this.screenLine(ctx, startA, endA, 0.009); this.screenLine(ctx, startB, endB, 0.009);
      ctx.restore();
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
