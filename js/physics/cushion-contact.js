(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const { G, CUSHION_STIFFNESS, CUSHION_SUBSTEP, cushionFrame } = Physics;
  const NO_CONTACTS = Object.freeze([]);
  const deepest = (contacts) => contacts.reduce((best, c) => (c.depth > best.depth ? c : best));

  // Ball against rubber: straight cushions, jaws and pocket facings.
  class CushionContact {
    resolveCushions(ball, dt = 1 / 1000) {
      // A ball whose underside clears the cushion top sails over the rail.
      if (ball.posY > this.table.cushionTopHeight) {
        if (ball.railContact) this.finishRailContact(ball);
        return;
      }
      if (ball.railContact) {
        // Continuing contact.  The second resolver pass of the same step must
        // not integrate the same interval twice.
        if (ball.railContact.stepStamp === this.time) return;
        // The contact integrator owns this step's whole time slice: undo the
        // ballistic advance — which on a restituting ball can overshoot the
        // shallow remaining compression and would silently discard the energy
        // still stored in the spring — and let the rubber finish its push-off.
        this.integrateRailContact(ball, dt, dt);
        return;
      }
      const contacts = this.scanCushionContacts(ball);
      if (!contacts.length) return;
      if (this.restsOnCushion(ball, contacts)) {
        for (const c of contacts) {
          ball.pos.x += c.nx * c.depth;
          ball.pos.z += c.nz * c.depth;
        }
        this.reportLeaning(ball, deepest(contacts).id);
        return;
      }
      // Rewind to the true first-touch point, keeping ~10 µm of engagement so
      // the first sub-step still sees the contact it is about to compress.
      // The touch is bisected along this step's straight path rather than
      // estimated as depth / normal speed: on a round jaw a fast ball sliding
      // along the arc gains depth much faster than its normal speed alone
      // explains, the linear estimate rewound it clear of the rubber, and the
      // episode then ended before any force acted — hard balls tunnelled
      // through the jaws, making tight pockets more forgiving at speed.
      const endX = ball.pos.x, endZ = ball.pos.z;
      const engagement = (rewind) => {
        ball.pos.x = endX - ball.vel.x * rewind;
        ball.pos.z = endZ - ball.vel.z * rewind;
        const found = this.scanCushionContacts(ball);
        return found.length ? deepest(found).depth : 0;
      };
      let rewound = 0;
      if (engagement(dt) > 1e-5) {
        // The ball was already in the rubber when this step began (a
        // mid-step impulse redirected it, or it slipped through a collider
        // gap).  That penetration was never absorbed by this spring: claim
        // the whole step and snap the entry to the engagement depth, so an
        // episode only ever returns work it really accumulated — monetising
        // 4 mm of phantom compression once turned into +3.8 J.
        rewound = dt;
        const start = deepest(this.scanCushionContacts(ball));
        if (start.depth > 4e-5) {
          const pushOut = start.depth - 1e-5;
          ball.pos.x += start.nx * pushOut;
          ball.pos.z += start.nz * pushOut;
        }
      } else {
        let inside = 0, outside = dt;
        while (outside - inside > 1e-9) {
          const mid = 0.5 * (inside + outside);
          if (engagement(mid) > 1e-5) inside = mid; else outside = mid;
        }
        rewound = inside;
        engagement(rewound);
        // A contact that already runs deep where it begins is not this
        // rubber being compressed: the ball slid into the end of a cushion's
        // span (typically in flight, from behind the nose line) and the
        // depth jumped there.  Snap it to the engagement depth as above, or
        // the spring pays out energy it never stored (a 0.1 m jump once
        // launched a ball at 200 m/s).
        const found = this.scanCushionContacts(ball);
        const entry = found.length ? deepest(found) : null;
        if (entry && entry.depth > 4e-5) {
          const pushOut = entry.depth - 1e-5;
          ball.pos.x += entry.nx * pushOut;
          ball.pos.z += entry.nz * pushOut;
        }
      }
      const touch = this.scanCushionContacts(ball);
      this.beginRailContact(ball, touch.length ? touch : contacts);
      this.integrateRailContact(ball, rewound, dt);
    }

    // Resting contact: such a ball is held on the surface without exciting
    // the spring, so frozen balls stay put and never ring against the rubber.
    restsOnCushion(ball, contacts) {
      const { depth, nx, nz } = deepest(contacts);
      return depth < 2e-5 && Math.abs(ball.vel.x * nx + ball.vel.z * nz) < 0.006;
    }

    // It never pressed the rubber in, so there is no rebound to report, but it
    // has reached a cushion and the rules count that (CBSA §9.2).
    reportLeaning(ball, cushionId) {
      if (ball.leaning === cushionId) return;
      ball.leaning = cushionId;
      this.emit({ type: 'railTouch', ballId: ball.id, cushionId, frozen: Boolean(ball.frozenRails?.includes(cushionId)), position: { ...ball.pos } });
    }

    // Ids of the cushion pieces within `slack` of the ball's surface.
    railsTouching(ball, slack) {
      return this.scanCushionContacts({ pos: ball.pos, radius: ball.radius + slack }).map((contact) => contact.id);
    }

    // Pure contact geometry.  Straight cushion planes, round jaw arcs and flat
    // pocket facings all reduce to a unit normal plus a penetration depth; the
    // jaw owns the mouth side of each straight-to-round tangent so a grazing
    // ball never collects two conflicting normals.
    scanCushionContacts(ball) {
      const R = ball.radius;
      // Every cushion plane lies on the table outline and every jaw, return
      // and facing behind it, so a centre more than R inside the outline
      // touches nothing.  This is the common case by far.
      const clearance = R + 1e-4;
      if (Math.abs(ball.pos.x) < this.table.width / 2 - clearance && Math.abs(ball.pos.z) < this.table.height / 2 - clearance) return NO_CONTACTS;
      const contacts = [];
      for (const segment of this.table.cushions) {
        const coordinate = segment.axis === 'x' ? ball.pos.x : ball.pos.z;
        if (coordinate < segment.min - 1e-6 || coordinate > segment.max + 1e-6) continue;
        const bx = segment.axis === 'x' ? ball.pos.x : segment.value;
        const bz = segment.axis === 'x' ? segment.value : ball.pos.z;
        const signedDistance = (ball.pos.x - bx) * segment.normal.x + (ball.pos.z - bz) * segment.normal.z;
        if (signedDistance < R) {
          contacts.push({ nx: segment.normal.x, nz: segment.normal.z, depth: R - signedDistance, id: segment.id });
        }
      }
      for (const jaw of this.table.jaws) {
        const dx = ball.pos.x - jaw.x, dz = ball.pos.z - jaw.z;
        if (jaw.mouthDirection) {
          const along = dx * jaw.mouthDirection.x + dz * jaw.mouthDirection.z;
          const front = dx * jaw.normal.x + dz * jaw.normal.z;
          if (along < -1e-6 || front * Math.sin(jaw.sweep) - along * Math.cos(jaw.sweep) < -1e-6) continue;
          if (jaw.radiusAlong !== jaw.radius) {
            const a = jaw.radiusAlong, b = jaw.radius;
            if (along > a + R || front > b + R) continue;
            // Closest point on the exposed ellipse, not radial distance to
            // its centre. The ball offset is along the ellipse's normal.
            let angle = Math.atan2(along * b, front * a);
            for (let i = 0; i < 8; i += 1) {
              const s = Math.sin(angle), c = Math.cos(angle);
              const ex = a * s - along, ey = b * c - front;
              const first = ex * a * c - ey * b * s;
              const second = a * a * c * c + b * b * s * s - ex * a * s - ey * b * c;
              if (Math.abs(second) < 1e-12) break;
              const next = clamp(angle - clamp(first / second, -0.25, 0.25), 0, jaw.sweep);
              if (Math.abs(next - angle) < 1e-12) { angle = next; break; }
              angle = next;
            }
            const s = Math.sin(angle), c = Math.cos(angle), length = Math.hypot(b * s, a * c);
            const na = b * s / length, nf = a * c / length;
            const distance = (along - a * s) * na + (front - b * c) * nf;
            if (distance < R) contacts.push({ nx: jaw.mouthDirection.x * na + jaw.normal.x * nf, nz: jaw.mouthDirection.z * na + jaw.normal.z * nf, depth: R - distance, id: jaw.id });
            continue;
          }
        }
        const distanceSq = dx * dx + dz * dz;
        const contactRadius = R + (jaw.radius || 0);
        if (distanceSq >= contactRadius * contactRadius || distanceSq < 1e-12) continue;
        const distance = Math.sqrt(distanceSq);
        contacts.push({ nx: dx / distance, nz: dz / distance, depth: contactRadius - distance, id: jaw.id || 'jaw' });
      }
      for (const wall of this.table.jawReturns || []) {
        const dx = wall.p1.x - wall.p0.x, dz = wall.p1.z - wall.p0.z;
        const length = Math.hypot(dx, dz);
        const bx = ball.pos.x - wall.p0.x, bz = ball.pos.z - wall.p0.z;
        const along = (bx * dx + bz * dz) / length;
        if (along < -1e-6 || along > length + 1e-6) continue;
        const distance = bx * wall.normal.x + bz * wall.normal.z;
        if (distance > -R && distance < R) contacts.push({ nx: wall.normal.x, nz: wall.normal.z, depth: R - distance, id: wall.id });
      }
      for (const facing of this.table.facings || []) {
        const ex = facing.p1.x - facing.p0.x, ez = facing.p1.z - facing.p0.z;
        const lengthSq = ex * ex + ez * ez;
        const relX = ball.pos.x - facing.p0.x, relZ = ball.pos.z - facing.p0.z;
        const t = clamp((relX * ex + relZ * ez) / lengthSq, 0, 1);
        const dx = relX - ex * t, dz = relZ - ez * t;
        const distanceSq = dx * dx + dz * dz;
        if (distanceSq >= R * R || distanceSq < 1e-12) continue;
        const distance = Math.sqrt(distanceSq);
        const nx = dx / distance, nz = dz / distance;
        // Ignore approaches from the back of the wall (inside the pocket body).
        if (nx * facing.normal.x + nz * facing.normal.z < -0.2) continue;
        contacts.push({ nx, nz, depth: R - distance, id: facing.id });
      }
      return contacts;
    }

    // The rail is not a rigid wall: the rubber nose compresses one to a few
    // millimetres over roughly a millisecond and returns most of the stored
    // energy.  A contact lives as an episode on the ball (ball.railContact):
    // each fixed step contributes exactly its own dt of Hunt-Crossley
    // integration on a sub-grid of min(CUSHION_SUBSTEP, dt), so slow-motion
    // steps refine the contact resolution and the compression visibly evolves
    // across frames instead of resolving atomically inside one step.  The
    // spring-damper produces speed-dependent restitution by itself, Coulomb
    // friction at the raised nose follows the slip found at first touch (see
    // integrateRailContact), and the closing report carries the physical
    // compression depth and contact time.  The nose sits above the centre, so part of the
    // normal force is driven into the slate; its partial return is the
    // visible hop off the rail on firm square hits, and a jumping ball
    // striking below its centre is deflected upward instead.
    beginRailContact(ball, contacts) {
      const primary = deepest(contacts), approach = -(ball.vel.x * primary.nx + ball.vel.z * primary.nz);
      const R = ball.radius;
      const noseHeight = clamp(this.table.cushionContactHeight - R - Math.max(0, ball.posY), -R * 0.49, R * 0.49);
      const reach = Math.sqrt(Math.max(R * R - noseHeight * noseHeight, R * R * 0.72));
      const rotationalNormal = noseHeight * (ball.omega.x * primary.nz - ball.omega.z * primary.nx);
      const followRatio = clamp(-rotationalNormal / Math.max(approach, 0.16), -0.75, 0.75);
      ball.railContact = {
        id: primary.id, nx: primary.nx, nz: primary.nz,
        vinX: ball.vel.x, vinZ: ball.vel.z, approach,
        noseHeight, reach, horizontal: reach / R, vertical: -noseHeight / R,
        followRatio,
        // Unlike followRatio (a nose-height term), 1 means natural roll.
        spinRatio: approach > 0.02 ? R * (ball.omega.z * primary.nx - ball.omega.x * primary.nz) / approach : 0,
        sideSurfaceSpeed: ball.omega.y * reach,
        linearTangentSpeed: -ball.vel.x * primary.nz + ball.vel.z * primary.nx,
        // Spin acts through the two friction contacts, not a second empirical
        // spin-dependent multiplier on the rubber's material damping.
        chi: this.params.cushionHysteresis,
        viscosity: this.params.cushionViscosity,
        // Per-collider friction state, fixed at that collider's first touch.
        grip: {},
        entryEnergy: 0.5 * ball.mass * (ball.vel.x ** 2 + ball.velY ** 2 + ball.vel.z ** 2)
          + 0.5 * ball.inertia * (ball.omega.x ** 2 + ball.omega.y ** 2 + ball.omega.z ** 2),
        maxDepth: 0, contactTime: 0, downImpulse: 0,
        startY: ball.posY,
        stepStamp: -1,
      };
    }

    // Force and torque of the rubber, the nose friction and the loaded slate
    // on the ball over one sub-step h.
    railLoad(ball, contacts, h) {
      const contact = ball.railContact;
      const { noseHeight, reach, horizontal, vertical, chi, viscosity } = contact;
      const mu = this.params.frictionCushion;
      // The rubber is compressed along the tilted contact normal.  A ball in
      // flight moves vertically during the contact: rising along an upward-
      // tilted normal eases the compression and sinking deepens it, so the
      // force stays conservative.  Measuring only the horizontal depth let the
      // vertical component push a rising ball for free — balls launched off
      // the nose to a metre or more, with energy rising by half.  On the slate
      // posY never changes in an episode and this is the plain depth.
      const tilt = vertical / horizontal;
      const lift = ball.posY - contact.startY;
      let fx = 0, fy = 0, fz = 0, torqueX = 0, torqueY = 0, torqueZ = 0;
      for (const c of contacts) {
        contact.maxDepth = Math.max(contact.maxDepth, c.depth);
        const depth = c.depth - tilt * lift;
        if (!(depth > 0)) continue;
        const rate = -(ball.vel.x * c.nx + ball.vel.z * c.nz) - tilt * ball.velY;
        const fn = CUSHION_STIFFNESS * depth * Math.sqrt(depth) * (1 + chi * rate) + viscosity * rate;
        if (!(fn > 0)) continue;
        // The contact normal points from the nose through the ball centre:
        // mostly horizontal push-back plus a slate-ward vertical component.
        fx += fn * c.nx * horizontal;
        fz += fn * c.nz * horizontal;
        fy += fn * vertical;
        const armX = -c.nx * reach, armY = noseHeight, armZ = -c.nz * reach;
        const surfX = ball.vel.x + ball.omega.y * armZ - ball.omega.z * armY;
        const surfY = ball.velY + ball.omega.z * armX - ball.omega.x * armZ;
        const surfZ = ball.vel.z + ball.omega.x * armY - ball.omega.y * armX;
        const tX = -c.nz, tZ = c.nx;
        const frame = cushionFrame(c.nx, c.nz, vertical);
        const slipT = surfX * tX + surfZ * tZ;
        const slipY = surfX * frame.up.x + surfY * frame.up.y + surfZ * frame.up.z;
        // Friction direction and budget come from the slip at this
        // collider's first touch (Han 2005, as used by pooltool): Coulomb
        // sliding along that direction until the impulse that would have
        // stopped the initial slip is spent.  The contact does not stick
        // and reverse as the tilted normal load lifts the ball's surface
        // past the nose, so the incoming top/back spin leaves its mark —
        // roll in comes out near stun, stun in with some roll (Dr Dave
        // HSV B.15) — and a rolling ball keeps most of its along-rail speed
        // (measured rebound angles, TP B.11).  A sticking re-grip made
        // every straight-in impact leave with the same slight draw.
        let grip = contact.grip[c.id];
        if (!grip) {
          const slipMag = Math.hypot(slipT, slipY);
          grip = contact.grip[c.id] = { dirT: 0, dirY: 0, budget: 0, spent: 0, mobility: 1 };
          if (slipMag >= 1e-6) {
            grip.dirT = slipT / slipMag; grip.dirY = slipY / slipMag;
            const sX = grip.dirT * tX + grip.dirY * frame.up.x, sY = grip.dirY * frame.up.y, sZ = grip.dirT * tZ + grip.dirY * frame.up.z;
            const crossX = armY * sZ - armZ * sY, crossY = armZ * sX - armX * sZ, crossZ = armX * sY - armY * sX;
            // Effective mobility along the slip direction: the slate carries the
            // vertical linear reaction, so only the in-plane share moves mass.
            const onSlate = !ball.pocketFall && ball.posY <= 1e-9 && ball.velY <= 1e-6;
            const mobility = (sX * sX + sZ * sZ + (onSlate ? 0 : sY * sY)) / ball.mass
              + (crossX * crossX + crossY * crossY + crossZ * crossZ) / ball.inertia;
            grip.mobility = Math.max(mobility, 1e-9);
            grip.budget = slipMag / grip.mobility;
          }
        }
        // Only while the contact still slides that way: friction never
        // pushes along the slip, so it cannot feed energy into the ball,
        // and within a sub-step it stops where that slip would reach zero.
        const along = grip.dirT * slipT + grip.dirY * slipY;
        if (grip.spent >= grip.budget || along <= 0) continue;
        const sX = grip.dirT * tX + grip.dirY * frame.up.x, sY = grip.dirY * frame.up.y, sZ = grip.dirT * tZ + grip.dirY * frame.up.z;
        const friction = Math.min(mu * fn, (grip.budget - grip.spent) / h, along / (h * grip.mobility));
        grip.spent += friction * h;
        const ffX = -friction * sX;
        const ffY = -friction * sY;
        const ffZ = -friction * sZ;
        fx += ffX;
        fy += ffY;
        fz += ffZ;
        torqueX += armY * ffZ - armZ * ffY;
        torqueY += armZ * ffX - armX * ffZ;
        torqueZ += armX * ffY - armY * ffX;
      }
      // Mathavan (2010): the slate is a second loaded friction contact
      // during a cushion impact — the nose drives the ball downward and
      // cloth friction at the bottom patch works against mg plus that
      // extra load for the whole episode (the per-step cloth solver stands
      // aside while the episode owns the ball).
      if (!ball.pocketFall && ball.posY <= 1e-9 && ball.velY <= 1e-6) {
        const slateLoad = Math.max(0, ball.mass * G - fy);
        const R = ball.radius;
        const slipX = ball.vel.x + ball.omega.z * R;
        const slipZ = ball.vel.z - ball.omega.x * R;
        const slip = Math.hypot(slipX, slipZ);
        if (slip > 1e-6 && slateLoad > 0) {
          // In-plane mobility of the bottom patch is 1/m + R²/I = 7/(2m).
          const holdForce = slip / (h * (7 / (2 * ball.mass)));
          const friction = Math.min(this.params.muSlide * slateLoad, holdForce);
          const fxSlate = -friction * slipX / slip;
          const fzSlate = -friction * slipZ / slip;
          fx += fxSlate;
          fz += fzSlate;
          torqueX += -R * fzSlate;
          torqueZ += R * fxSlate;
        }
      }
      return { fx, fy, fz, torqueX, torqueY, torqueZ };
    }

    integrateRailContact(ball, budget, dt) {
      const contact = ball.railContact, baseStep = Math.min(CUSHION_SUBSTEP, dt);
      let consumed = 0;
      let engaged = true;
      for (let i = 0; i < 220 && consumed < budget - 1e-12; i += 1) {
        const contacts = this.scanCushionContacts(ball);
        if (!contacts.length) { engaged = false; break; }
        const h = Math.min(baseStep, budget - consumed);
        const { fx, fy, fz, torqueX, torqueY, torqueZ } = this.railLoad(ball, contacts, h);
        ball.vel.x += fx / ball.mass * h;
        ball.vel.z += fz / ball.mass * h;
        if (fy < 0 && !ball.pocketFall && ball.posY <= 1e-9 && ball.velY <= 1e-6) contact.downImpulse -= fy * h;
        else ball.velY += fy / ball.mass * h;
        ball.omega.x += torqueX / ball.inertia * h;
        ball.omega.y += torqueY / ball.inertia * h;
        ball.omega.z += torqueZ / ball.inertia * h;
        ball.pos.x += ball.vel.x * h;
        ball.pos.z += ball.vel.z * h;
        consumed += h;
      }
      contact.contactTime += consumed;
      contact.stepStamp = this.time;
      ball.state = 'sliding';
      if (!engaged) {
        // The rubber let go inside this step: spend the remaining rewound
        // time ballistically, then report the whole episode.
        const leftover = budget - consumed;
        if (leftover > 0) {
          ball.pos.x += ball.vel.x * leftover;
          ball.pos.z += ball.vel.z * leftover;
        }
        this.finishRailContact(ball);
      }
    }

    finishRailContact(ball) {
      const contact = ball.railContact;
      ball.railContact = null;
      // Empirical compliance return, not a prediction of the rigid-slate
      // contact equations. Limit it to energy actually lost in the episode:
      // a visual hop must never create mechanical energy.
      if (contact.downImpulse > 0 && ball.posY <= 1e-9) {
        const remaining = 0.5 * ball.mass * (ball.vel.x ** 2 + ball.velY ** 2 + ball.vel.z ** 2)
          + 0.5 * ball.inertia * (ball.omega.x ** 2 + ball.omega.y ** 2 + ball.omega.z ** 2);
        const allowance = Math.sqrt(Math.max(0, 2 * (contact.entryEnergy - remaining) / ball.mass));
        const hop = Math.min(0.13 * contact.downImpulse / ball.mass, allowance);
        if (hop > 0.24) ball.velY = Math.max(ball.velY, Math.min(hop, 0.9));
      }

      let english = 'neutral';
      if (Math.abs(contact.sideSurfaceSpeed) > 0.035) {
        if (Math.abs(contact.linearTangentSpeed) < 0.045) english = 'side';
        else english = contact.linearTangentSpeed * contact.sideSurfaceSpeed < 0 ? 'running' : 'reverse';
      }
      const tX = -contact.nz, tZ = contact.nx;
      const reboundNormal = ball.vel.x * contact.nx + ball.vel.z * contact.nz;
      const reboundTangent = ball.vel.x * tX + ball.vel.z * tZ;
      const incidentAngle = Math.atan2(Math.abs(contact.linearTangentSpeed), Math.max(1e-7, contact.approach)) * 180 / Math.PI;
      const reboundAngle = Math.atan2(Math.abs(reboundTangent), Math.max(1e-7, reboundNormal)) * 180 / Math.PI;
      const previousTravel = ball.railTravel;
      const returned = Boolean(previousTravel && previousTravel.id === contact.id && previousTravel.spinRatio > 1.15
        && previousTravel.maxDistance > 0.005 && previousTravel.reversed);
      const event = {
        type: 'cushion', ballId: ball.id, cushionId: contact.id, speed: Math.abs(contact.approach),
        // Still pressed against a cushion it was frozen to at the stroke.
        frozen: Boolean(ball.frozenRails && ball.frozenRails.includes(contact.id)),
        impulse: ball.mass * (Math.max(0, contact.approach) + Math.max(0, reboundNormal)),
        position: { ...ball.pos }, normal: { x: contact.nx, z: contact.nz },
        english,
        // 'stick': the rail took out the whole first-touch slip (Han's
        // sticking case); 'slide': it was still slipping when the ball left.
        frictionMode: Object.values(contact.grip).some((grip) => grip.budget > 0 && grip.spent >= grip.budget * 0.999) ? 'stick' : 'slide',
        followRatio: contact.followRatio,
        spinRatio: contact.spinRatio,
        returned, returnDistance: returned ? previousTravel.maxDistance : 0,
        // Observed speed ratio, not the material restitution. Spin can return
        // rotational energy to translation, so do not hide a ratio above 1.
        restitution: contact.approach > 0.02 ? Math.max(0, reboundNormal / contact.approach) : 0,
        compression: contact.maxDepth, contactTime: contact.contactTime,
        incidentAngle, reboundAngle, angleChange: reboundAngle - incidentAngle,
        incoming: { x: contact.vinX, z: contact.vinZ },
        outgoing: { x: ball.vel.x, z: ball.vel.z },
      };
      this.lastCushionEvent = event;
      ball.railTravel = { id: contact.id, x: ball.pos.x, z: ball.pos.z, nx: contact.nx, nz: contact.nz,
        spinRatio: contact.spinRatio, maxDistance: 0, reversed: false };

      const key = `rail:${ball.id}:${contact.id}`;
      const previous = this.collisionCooldown.get(key) || -1;
      if (this.time - previous > 0.035) {
        this.collisionCooldown.set(key, this.time);
        this.emit(event);
      }
    }
  }

  Physics.worldParts.push(CushionContact);
})(window);
