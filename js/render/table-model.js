(function (global) {
  'use strict';

  const { Mat4, clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};
  const { linearRgb, normalMatrix, FLOOR } = Render;
  const G = Render.geometry;

  // What stands in the scene besides the balls: a flat list of parts, each a
  // mesh with a placement, a material and its finish.  Built once per table and
  // colour scheme, without touching the GPU.

  const PALETTES = {
    club: { wood: '#4e3222', cloth: '#1a6f4b' },
    blue: { wood: '#3a2c25', cloth: '#22788f' },
    classic: { wood: '#7a4826', cloth: '#2c7c3f' },
  };
  const GOLD = [0.90, 0.58, 0.22];       // polished irons and rings
  const CHAMPAGNE = [0.86, 0.56, 0.24];  // lacquered trims, posts and legs
  const LEATHER = '#3b2a20';

  // Rotation about +Y taking a mesh's +X axis to `direction` (unit, XZ).
  const yaw = (direction) => {
    const angle = Math.atan2(-direction.z, direction.x);
    return [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];
  };
  const at = (x, y, z) => ({ x, y, z });
  const box = (x, y, z, hx, hy, hz) => Mat4.translationScale(at(x, y, z), at(hx, hy, hz));

  // Joy aprons are a deep red-brown: the theme's rail wood, darkened and
  // pulled toward mahogany so every colour scheme keeps one family of wood.
  const apronWood = (wood) => linearRgb(wood).map((c, i) => c * 0.32 + [0.050, 0.0085, 0.0050][i] * 0.55);

  const SHARED_MESHES = {
    cube: () => G.cubeGeometry(),
    disc: () => G.circleGeometry(64),
    cylinder: () => G.cylinderGeometry(40),
    shaft: () => G.cylinderGeometry(40, 1, 1.95),
    liner: () => G.pocketLinerGeometry(64),
    slateLip: () => G.pocketLinerGeometry(64, Math.PI * 2, 1.06),
    pocketBack: () => G.pocketLinerGeometry(40, Math.PI, 1),
    pocketCollar: () => G.sectorGeometry(40, Math.PI, 1 / 1.16),
    pocketTrim: () => G.sectorGeometry(40, Math.PI, 0.975),
    // Joy golden leg, floor to cabinet (metres): round foot, ring, a faceted
    // vase swelling low, a collar under the corner block.
    goldenLeg: () => G.latheGeometry([
      [0.058, 0], [0.063, 0.012], [0.063, 0.030], [0.052, 0.042], [0.061, 0.056], [0.056, 0.072],
      [0.074, 0.110], [0.088, 0.180], [0.087, 0.250], [0.078, 0.330], [0.064, 0.410],
      [0.071, 0.428], [0.071, 0.446], [0.060, 0.462], [0.062, 0.530],
    ], 12),
    // Turned mahogany leg of a full-size snooker table.
    turnedLeg: () => G.latheGeometry([
      [0.050, 0], [0.060, 0.008], [0.060, 0.040], [0.047, 0.052], [0.050, 0.062], [0.064, 0.085], [0.068, 0.100], [0.060, 0.115],
      [0.069, 0.150], [0.080, 0.230], [0.083, 0.300], [0.078, 0.370], [0.064, 0.430], [0.058, 0.448],
      [0.076, 0.462], [0.080, 0.476], [0.076, 0.490], [0.066, 0.500], [0.066, 0.530],
    ], 48, true),
  };

  function tableModel(table, theme) {
    const { width: W, height: H, railWidth: rail, railTopHeight: railTop } = table;
    const chinese = table.style === 'chinese', snooker = table.style === 'snooker';
    const palette = PALETTES[theme] || PALETTES.club;
    const cloth = linearRgb(palette.cloth), wood = linearRgb(palette.wood), leather = linearRgb(LEATHER);
    const nap = chinese || snooker ? 'nap' : 'worsted', fibre = chinese ? 0.045 : snooker ? 0.05 : 0.0;
    const meshes = {}, parts = [], identity = Mat4.identity();
    const add = (mesh, model, material, tint, finish = [], extra = {}) => {
      parts.push({ mesh, model, normal: normalMatrix(model), material, tint: [...tint, 1], finish: [0, 0, 0, 0].map((v, i) => finish[i] ?? v), cut: false, detail: null, ...extra });
    };
    const clothPart = (mesh, model, bed = 0, cut = false) => add(mesh, model, 'cloth', cloth, [bed, fibre, snooker ? 20 : 24], { detail: nap, cut });
    const woodPart = (mesh, model, tint, finish = [0.10], cut = false) => add(mesh, model, 'wood', tint, finish, { detail: 'wood', cut });
    const metalPart = (mesh, model, tint, rough, flake, cut = false) => add(mesh, model, 'metal', tint, [rough, flake], { detail: 'brushed', cut });
    const leatherPart = (mesh, model, tint = leather) => add(mesh, model, 'leather', tint, [], { detail: 'leather' });

    add('cube', box(0, FLOOR - 0.02, 0, 14, 0.02, 14), 'floor', Render.CARPET, [], { detail: 'carpet' });

    // Slate and cloth continue under the mouth returns and pocket irons: a bed
    // ending at the cushion backing would leave see-through wedges there.
    const lap = chinese ? rail * 0.75 : 0.045;
    clothPart('cube', box(0, -0.023, 0, W / 2 + lap, 0.023, H / 2 + lap), 1, true);
    table.cushions.forEach((segment) => {
      meshes[`cushion-${segment.id}`] = G.cushionGeometry(table, segment);
      clothPart(`cushion-${segment.id}`, identity);
    });

    // Rails: a wooden cap with an eased top edge over the cushion's backing.
    const inner = Physics.RAIL_INNER, low = -0.036;
    const profile = G.roundedProfile([[inner, low], [rail, low], [rail, railTop], [inner, railTop]], [0, 0.002, 0.005, 0.003]);
    const railOn = (segment, min, max) => {
      const mid = (min + max) / 2, along = yaw({ x: -segment.normal.z, z: segment.normal.x });
      const place = segment.axis === 'x' ? at(mid, 0, segment.value) : at(segment.value, 0, mid);
      return { along, place, half: (max - min) / 2 };
    };
    if (chinese) {
      // Six separate caps with real open ends at the pocket irons, and Joy's
      // champagne lines along their outer face.
      meshes.rail = G.prismGeometry(profile);
      table.cushions.forEach((segment) => {
        const reach = (end) => (segment.axis === 'x' && Math.abs(Math.abs(end) - table.sideGap) < 1e-9
          ? table.sideGap - table.sideMouth * 0.68 : Physics.cushionEndExtension(table, false, inner, Physics.CUSHION_RIDGE));
        const { along, place, half } = railOn(segment, segment.min - reach(segment.min), segment.max + reach(segment.max));
        woodPart('rail', Mat4.fromTRS(place, along, at(half, 1, 1)), wood);
        [[railTop - 0.013, 0.0022], [-0.026, 0.0045]].forEach(([y, height]) => {
          const face = at(place.x - segment.normal.x * (rail + 0.0008), y, place.z - segment.normal.z * (rail + 0.0008));
          metalPart('cube', Mat4.fromTRS(face, along, at(half, height, 0.0012)), CHAMPAGNE, 0.08, 0.5);
        });
      });
    } else {
      const sights = snooker ? 0 : 1;
      meshes.longRail = G.prismGeometry(profile, W / 2, true);
      meshes.shortRail = G.prismGeometry(profile, H / 2, true);
      [-1, 1].forEach((side) => {
        woodPart('longRail', Mat4.fromTRS(at(0, 0, side * H / 2), yaw({ x: side, z: 0 }), 1), wood, [0.10, sights], true);
        woodPart('shortRail', Mat4.fromTRS(at(side * W / 2, 0, 0), yaw({ x: 0, z: -side }), 1), wood, [0.10, sights], true);
      });
    }

    // Pockets: open slate cuts with a cloth-covered bevel over a net or boot.
    // The same ellipse controls physical support.
    table.pockets.forEach((pocket) => {
      const spin = yaw(pocket.outward);
      const model = (y, height, scale = 1) => Mat4.fromTRS(at(pocket.x, y, pocket.z), spin, at(pocket.radiusAlong * scale, height, pocket.radiusAcross * scale));
      const netted = chinese || snooker;
      if (netted) {
        add('liner', model(-0.004, pocket.depth), 'net', [0.80, 0.77, 0.68], [3, 8]);
        add('disc', model(-pocket.depth + 0.002, 1, 0.89), 'net', [0.80, 0.77, 0.68], [3.5, 3.5]);
      } else {
        leatherPart('liner', model(-0.004, pocket.depth), [0.012, 0.012, 0.013]);
        leatherPart('disc', model(-pocket.depth + 0.002, 1, 0.89), [0.004, 0.004, 0.004]);
      }
      clothPart('slateLip', model(0.0001, 0.005));
      if (chinese) {
        const { plate, facing, clothReturns } = G.chinesePocketGeometry(table, pocket);
        Object.assign(meshes, { [`iron-${pocket.id}`]: plate, [`facing-${pocket.id}`]: facing, [`cheeks-${pocket.id}`]: clothReturns });
        leatherPart(`facing-${pocket.id}`, identity);
        clothPart(`cheeks-${pocket.id}`, identity);
        metalPart(`iron-${pocket.id}`, identity, GOLD, 0.10, 0.42);
      } else {
        leatherPart('pocketBack', model(railTop, railTop));
        leatherPart('pocketCollar', model(railTop + 0.0005, 1, 1.16));
        metalPart('pocketTrim', model(railTop + 0.0008, 1, 1.16), GOLD, 0.08, 0.35);
      }
    });

    // Cabinet and legs.
    const set = snooker ? 0.92 : 0.82, apronX = W / 2 + rail * set, apronZ = H / 2 + rail * set, legX = W / 2 - 0.24, legZ = H / 2 - 0.15;
    if (chinese) {
      // One deep mahogany apron framed top and bottom in champagne gold, over
      // six faceted golden legs, each under a gold post set into the apron.
      const bottom = -0.215, top = low, mid = (bottom + top) / 2, half = (top - bottom) / 2;
      woodPart('cube', box(0, mid, 0, apronX, half, apronZ), apronWood(palette.wood), [0.07], true);
      [[top - 0.005, 0.0045], [bottom + 0.007, 0.007]].forEach(([y, height]) => {
        metalPart('cube', box(0, y, 0, apronX + 0.004, height, apronZ + 0.004), CHAMPAGNE, 0.08, 0.55, true);
      });
      [-1, 0, 1].forEach((sx) => [-1, 1].forEach((sz) => {
        const x = sx * legX, z = sz * (apronZ - 0.075), foot = FLOOR - 0.005;
        metalPart('cube', box(x, mid, z, 0.072, half + 0.004, 0.083), CHAMPAGNE, 0.10, 0.60, true);
        metalPart('goldenLeg', Mat4.translationScale(at(x, foot, z), at(1, (bottom - foot) / 0.53, 1)), CHAMPAGNE, 0.09, 0.58, true);
      }));
    } else {
      const body = wood.map((c) => c * 0.62);
      woodPart('cube', box(0, -0.114, 0, apronX, 0.078, apronZ), body, [0.08], true);
      metalPart('cube', box(0, -0.193, 0, apronX + 0.003, 0.003, apronZ + 0.003), snooker ? GOLD : [0.22, 0.225, 0.235], 0.10, 0.5, true);
      woodPart('cube', box(0, -0.28, 0, W / 2 + rail * 0.28, 0.086, H / 2 + rail * 0.28), body.map((c) => c * 0.7), [0.08], true);
      const columns = snooker ? [-1, -1 / 3, 1 / 3, 1] : [-1, 1];
      columns.forEach((sx) => [-1, 1].forEach((sz) => {
        if (snooker) woodPart('turnedLeg', Mat4.translationScale(at(sx * legX, FLOOR, sz * legZ), at(1.12, (-0.36 - FLOOR) / 0.53, 1.12)), wood.map((c) => c * 0.8), [0.04, 0, 1]);
        else {
          woodPart('cube', box(sx * legX, -0.59, sz * legZ, 0.092, 0.225, 0.092), body, [0.05, 0, 1]);
          metalPart('cube', box(sx * legX, FLOOR + 0.0125, sz * legZ, 0.080, 0.0125, 0.080), [0.30, 0.30, 0.31], 0.15, 0.4);
        }
      }));
    }
    return { meshes, parts, cloth, wood };
  }

  // Potted balls stay in the net or boot until somebody takes them out: the
  // first lies at the bottom, the next ones lean on it left and right.  After
  // four the pocket is full to the slate and the rest are taken as removed.
  // Returns Map(id -> { x, y, z }), y being the ball's centre.
  function pocketNest(world) {
    const nest = new Map();
    world.table.pockets.forEach((pocket) => {
      const inside = world.balls.filter((ball) => ball.pocketed && ball.pocketId === pocket.id).sort((a, b) => a.pottedAt - b.pottedAt);
      let height = 0, before = 0;
      inside.slice(0, 4).forEach((ball, k) => {
        const R = ball.radius, side = k === 0 ? 0 : (k % 2 ? 1 : -1) * (pocket.radiusAlong * 0.88 - R);
        height = k === 0 ? 0.004 - pocket.depth + R : height + Math.sqrt(4 * R * R - (side - before) ** 2);
        before = side;
        nest.set(ball.id, { x: pocket.x + pocket.outward.x * side, y: height, z: pocket.z + pocket.outward.z * side });
      });
    });
    return nest;
  }

  // The canopy's housing and its lit diffusers, only in shot from below: from
  // the broadcast angle the camera looks down past it.
  function canopyParts(lamp) {
    const [x0, z0, x1, z1] = lamp.outline, rim = 0.07;
    const part = (model, material, tint, finish = [0, 0, 0, 0], detail = null) => ({ mesh: 'cube', model, normal: normalMatrix(model), material, tint: [...tint, 1], finish, cut: false, detail });
    return [
      part(box((x0 + x1) / 2, lamp.height + 0.046, (z0 + z1) / 2, (x1 - x0) / 2 + rim, 0.045, (z1 - z0) / 2 + rim), 'metal', [0.05, 0.05, 0.052], [0.2, 0.6, 0, 0], 'brushed'),
      ...lamp.panels.map(([a, b, c, d]) => part(box((a + c) / 2, lamp.height, (b + d) / 2, (c - a) / 2, 0.001, (d - b) / 2), 'emissive', [lamp.radiance, lamp.radiance * 0.97, lamp.radiance * 0.9])),
    ];
  }

  // ---- The stick

  // Pose shared by the mesh and its shadow: the tip face sits just behind the
  // tip-offset contact point, the butt 1.35 m further back.  `pullback` moves
  // it along its axis; negative values follow through past the contact.
  function stickPose(world, { ball, direction, elevation = 0, pullback = 0, tipX = 0, tipY = 0 }) {
    const spec = world.getCueSpec(), angle = elevation * Math.PI / 180;
    const c = Math.cos(angle), s = Math.sin(angle), R = world.params.radius;
    const f = at(direction.x * c, -s, direction.z * c), up = at(direction.x * s, c, direction.z * s), side = at(-direction.z, 0, direction.x);
    // Aimed at the actual contact point, so the selected English or draw is
    // visible on the table, not just in the panel.
    const reach = 0.82 * R, depth = R * Math.sqrt(Math.max(0.2, 1 - (tipX * tipX + tipY * tipY) * 0.82 * 0.82));
    const contact = at(
      ball.x + side.x * tipX * reach + up.x * tipY * reach - f.x * depth,
      R + up.y * tipY * reach - f.y * depth,
      ball.z + side.z * tipX * reach + up.z * tipY * reach - f.z * depth,
    );
    const start = 0.005 + pullback, point = (distance) => at(contact.x - f.x * distance, contact.y - f.y * distance, contact.z - f.z * distance);
    const tipRadius = spec.tipDiameter / 2;
    return { f, up, side, contact, start, tipRadius, buttRadius: tipRadius * 2.9, tip: point(start), butt: point(start + 1.3485), spec, tipSpec: world.getTipSpec() };
  }

  // Sections from the tip back: length, front radius, back radius, material.
  // A slim Chinese or snooker cue is ash with a brass ferrule and ebony spliced
  // into the butt; the American one maple with a joint, wrap and sleeve.
  function stickParts(stick) {
    const { f, up, side, contact, tipRadius: r, spec, tipSpec } = stick, slim = spec.id !== 'large';
    const joint = r * 1.05 * 1.95, taper = (d) => joint * (1 + 0.42 * d / 0.60);
    const tipTint = linearRgb({ soft: '#7d5c42', hard: '#4d3626' }[tipSpec.id] || '#6b4c36');
    const wood = (kind, tint, extra = 0) => ['cue', tint, [kind, extra, 0, 0]], brass = ['metal', GOLD, [0.03, 0.1, 0, 0], 'brushed'];
    const ebony = [0.0085, 0.0062, 0.0052];
    const sections = [
      [0.0075, r, r, 'cue', tipTint, [4, 0.004, 0, 0]],
      [0.020, r * 1.02, r * 1.02, ...(slim ? brass : wood(0, [0.86, 0.83, 0.74]))],
      [0.70, r * 1.05, joint, ...wood(slim ? 1 : 2, slim ? [0.60, 0.385, 0.18] : [0.70, 0.49, 0.26])],
      [0.011, joint * 1.02, joint * 1.02, ...(slim ? wood(1, [0.60, 0.385, 0.18]) : ['metal', [0.62, 0.63, 0.65], [0.02, 0.05, 0, 0], 'brushed'])],
    ];
    let along = 0;
    (slim
      ? [[0.25, ...wood(3, ebony, 0.94)], [0.006, ...brass], [0.26, ...wood(3, ebony)], [0.006, ...brass], [0.078, ...wood(3, ebony)]]
      : [[0.25, ...wood(3, [0.10, 0.030, 0.014], 0.80)], [0.006, ...brass], [0.26, ...wood(4, [0.030, 0.030, 0.032], 0.26)], [0.006, ...brass], [0.078, ...wood(3, [0.10, 0.030, 0.014])]]
    ).forEach(([length, ...look]) => { sections.push([length, taper(along), taper(along + length), ...look]); along += length; });
    sections.push([0.010, joint * 1.30, joint * 1.30, 'cue', [0.010, 0.010, 0.010], [0, 0, 0, 0]]);
    let cursor = stick.start;
    return sections.map(([length, front, back, material, tint, finish, detail = null]) => {
      const centre = cursor + length / 2;
      cursor += length;
      const model = new Float32Array([
        side.x * front, side.y * front, side.z * front, 0,
        f.x * length / 2, f.y * length / 2, f.z * length / 2, 0,
        up.x * front, up.y * front, up.z * front, 0,
        contact.x - f.x * centre, contact.y - f.y * centre, contact.z - f.z * centre, 1,
      ]);
      return { mesh: 'cone', ratio: back / front, model, normal: normalMatrix(model), material, tint: [...tint, 1], finish, cut: false, detail };
    });
  }

  Render.CARPET = [0.040, 0.047, 0.060];
  Object.assign(Render, { SHARED_MESHES, tableModel, pocketNest, canopyParts, stickPose, stickParts, clampZoom: (zoom) => clamp(zoom, 0.45, 1.75) });
})(window);
