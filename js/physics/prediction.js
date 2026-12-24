(function (global) {
  'use strict';

  const { V2, clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;

  // Previews: the same world, cloned and run ahead of the stroke.
  class Prediction {
    findAimContact(direction) {
      const cue = this.getCueBall();
      if (!cue || cue.pocketed) return null;
      const d = V2.normalize(direction);
      let best = null;
      for (const ball of this.balls) {
        if (ball.id === 'cue' || ball.pocketed) continue;
        const mx = cue.pos.x - ball.pos.x, mz = cue.pos.z - ball.pos.z;
        const radius = cue.radius + ball.radius;
        const b = mx * d.x + mz * d.z;
        const c = mx * mx + mz * mz - radius * radius;
        if (c > 0 && b > 0) continue;
        const discriminant = b * b - c;
        if (discriminant < 0) continue;
        const t = -b - Math.sqrt(discriminant);
        if (t < 0 || (best && t >= best.distance)) continue;
        const ghost = { x: cue.pos.x + d.x * t, z: cue.pos.z + d.z * t };
        const normal = V2.normalize(V2.sub(ball.pos, ghost));
        const dot = clamp(V2.dot(d, normal), -1, 1);
        best = { ball, distance: t, ghost, normal, cutAngle: Math.acos(dot) * 180 / Math.PI };
      }
      return best;
    }

    // A preview is a resumable run on a clone: begin it, advance it in
    // wall-clock slices, read a result at any point.  The UI spreads a long
    // shot over several frames this way instead of stalling one of them.
    beginPrediction(options, maxTime = 12) {
      const clone = this.clone(true);
      const events = [];
      clone.onEvent((event) => events.push(event));
      if (!clone.strike(options)) return null;
      return {
        clone, events, maxTime, step: 0, stillFrames: 0, done: false,
        initial: new Map(clone.balls.map((b) => [b.id, { ...b.pos }])),
        paths: new Map(clone.balls.map((b) => [b.id, [{ ...b.pos, y: b.posY, t: 0 }]])),
      };
    }

    // Returns true once the balls have stopped or maxTime is covered.  The
    // deadline is only checked between whole steps, so a run split into any
    // number of slices samples exactly the same path as one uninterrupted run.
    advancePrediction(job, budgetMs = 40) {
      const dt = 1 / 1000;
      const sampleEvery = 16;
      const clock = typeof performance !== 'undefined' ? performance : Date;
      const deadline = clock.now() + budgetMs;
      const { clone, paths, initial } = job;
      while (!job.done) {
        if (!(clone.shotTime < job.maxTime && job.step < job.maxTime / dt)) { job.done = true; break; }
        clone.step(dt);
        if (job.step % sampleEvery === 0) {
          clone.balls.forEach((ball) => {
            const path = paths.get(ball.id);
            const start = initial.get(ball.id);
            const moved = Math.hypot(ball.pos.x - start.x, ball.pos.z - start.z) > 0.0015;
            if ((moved || path.length > 1 || ball.id === 'cue') && path.length < 780) {
              path.push({ x: ball.pos.x, y: ball.posY, z: ball.pos.z, t: clone.shotTime, pocketed: ball.pocketed, sink: ball.sinkDepth });
            }
          });
        }
        if (!clone.isMoving()) job.stillFrames += 1; else job.stillFrames = 0;
        if (job.stillFrames > 10) { job.done = true; break; }
        job.step += 1;
        if ((job.step & 63) === 0 && clock.now() > deadline) break;
      }
      return job.done;
    }

    // A run cut off while balls still move reports truncated:true so the UI
    // can say "≥" instead of passing the cut-off off as the rest position (a
    // 6 s scratch must not read as a safe stop).
    predictionResult(job) {
      const paths = new Map([...job.paths].filter(([id, path]) => path.length > 1 || id === 'cue'));
      const events = job.events.slice();
      const firstHit = events.filter((e) => e.type === 'ball-ball' && (e.aId === 'cue' || e.bId === 'cue'))
        .reduce((first, e) => (!first || e.touchTime < first.touchTime ? e : first), null);
      const cuePath = paths.get('cue') || [];
      let cueDistance = 0;
      for (let i = 1; i < cuePath.length; i += 1) cueDistance += Math.hypot(cuePath[i].x - cuePath[i - 1].x, cuePath[i].z - cuePath[i - 1].z);
      return { paths, events, firstHit, cueDistance, duration: job.clone.shotTime, truncated: job.clone.isMoving() };
    }

    // Aiming previews must never stall the pointer: cap the wall-clock cost.
    predictShot(options, maxTime = 12, budgetMs = 40) {
      const job = this.beginPrediction(options, maxTime);
      if (!job) return { paths: new Map(), events: [], firstHit: null, cueDistance: 0, duration: 0, truncated: false };
      this.advancePrediction(job, budgetMs);
      return this.predictionResult(job);
    }
  }

  Physics.worldParts.push(Prediction);
})(window);
