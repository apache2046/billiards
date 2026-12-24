(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;

  const TABLES = Object.freeze({
    chinese: {
      width: 2.54,
      height: 1.26,
      railWidth: 0.142,
      pocketRadius: 0.050,
      // Mouths are taken at the narrowest point between the two jaw arcs.
      // GB/T 22751-2008 (Table 1, Chinese table) specifies 84 ± 1 mm corners
      // and 86 ± 1 mm middles; the CBSA competition rules give no pocket
      // widths.  The middle is only marginally wider than the corner.
      cornerMouth: 0.085,
      sideMouth: 0.086,
      jawRadius: 0.028,
      // The middle shoulders sweep farther along the rail than into it.
      // This reference-based ellipse is separate from the corner template.
      sideJawRadius: 0.055,
      cornerShelf: 0.014,
      sideShelf: 0.003,
      cushionContactHeight: 0.037,
      cushionTopHeight: 0.042,
      cushionBackHeight: 0.056,
      railTopHeight: 0.059,
      clothNap: { x: 1, z: 0 },
      clothNapStrength: 0.035,
      clothNapDrift: 0.010,
      cueStart: -0.635,
      rackApex: 0.635,
      style: 'chinese',
      slateThickness: 0.046,
      rubberProfile: 'steel-rail-rounded',
      clothName: '中式比赛级顺毛台呢',
      name: '乔氏金腿式赛事台',
    },
    pool: {
      width: 2.54,
      height: 1.27,
      railWidth: 0.135,
      pocketRadius: 0.063,
      // WPA equipment specification: corner mouth 4.5 in, side mouth 5.0 in
      // (measured tip to tip between the cushion noses), corner facings at
      // 142° to the rail and side facings at 104°.
      cornerMouth: 0.1143,
      sideMouth: 0.127,
      cornerFacingAngle: 142,
      sideFacingAngle: 104,
      cornerFacingLength: 0.055,
      sideFacingLength: 0.042,
      jawRadius: 0.010,
      // WPA shelf ranges: 25.4–57.15 mm corner, 0–9.525 mm side.
      cornerShelf: 0.032,
      sideShelf: 0.005,
      cushionContactHeight: 0.0363,
      cushionTopHeight: 0.0405,
      cushionBackHeight: 0.048,
      railTopHeight: 0.051,
      clothNap: { x: 1, z: 0 },
      clothNapStrength: 0,
      // WPA: the head string bounds the quarter of the table nearest the
      // head rail and runs through the second diamonds; foot spot likewise.
      cueStart: -0.635,
      rackApex: 0.635,
      style: 'pool',
      name: '9 英尺美式球台',
    },
    snooker: {
      width: 3.569,
      height: 1.778,
      railWidth: 0.145,
      pocketRadius: 0.059,
      // WPBSA-style templates: rounded jaws, ~86 mm corner fall and a wider
      // straight-cut middle pocket (~103 mm); both are template-level
      // approximations since the official spec is drawing-based.
      cornerMouth: 0.086,
      sideMouth: 0.103,
      jawRadius: 0.024,
      cornerShelf: 0.012,
      sideShelf: 0.002,
      // Mathavan et al. (AJP 2009) measured a 36 mm contact height on
      // their snooker table (≈ 1.4 R, the same proportion as pool).
      cushionContactHeight: 0.036,
      cushionTopHeight: 0.040,
      cushionBackHeight: 0.046,
      railTopHeight: 0.050,
      clothNap: { x: 1, z: 0 },
      clothNapStrength: 0.028,
      // Sideways pull of the nap as a share of the rolling resistance: about
      // 1 cm on a metre rolled dead weight across the table.  Players' lore
      // fixes the direction (toward the black end); no one has published the
      // size, so it is set to the small value a tournament cloth shows.
      clothNapDrift: 0.011,
      // WPBSA: baulk line 737 mm from the bottom cushion face, D of radius
      // 292 mm, black spot 324 mm from the top cushion face.
      baulkFromCushion: 0.737,
      dRadius: 0.292,
      blackFromCushion: 0.324,
      cueStart: -3.569 / 2 + 0.737,
      style: 'snooker',
      name: '12 英尺斯诺克球台',
    },
  });

  function copyTable(table) {
    return {
      ...table,
      clothNap: { ...table.clothNap },
      pockets: table.pockets.map((p) => ({
        ...p,
        throat: p.throat ? { ...p.throat } : null,
        outward: p.outward ? { ...p.outward } : null,
      })),
      cushions: table.cushions.map((s) => ({ ...s, normal: { ...s.normal } })),
      jaws: table.jaws.map((p) => ({
        ...p,
        normal: p.normal ? { ...p.normal } : null,
        tangent: p.tangent ? { ...p.tangent } : null,
        mouthDirection: p.mouthDirection ? { ...p.mouthDirection } : null,
      })),
      jawReturns: (table.jawReturns || []).map((wall) => ({ ...wall, p0: { ...wall.p0 }, p1: { ...wall.p1 }, normal: { ...wall.normal } })),
      facings: (table.facings || []).map((f) => ({
        ...f, p0: { ...f.p0 }, p1: { ...f.p1 }, normal: { ...f.normal },
      })),
    };
  }

  function configureTable(kind) {
    const base = TABLES[kind];
    const table = { ...base, clothNap: { ...base.clothNap } };
    // A reference-shaped Chinese corner has a short round lead-in followed
    // by an oblique cloth facing. Middle jaws use an elongated quarter ellipse.
    // These construction angles approximate the reference, not a brand jig.
    table.cornerReturnAngle = 55 * Math.PI / 180;
    table.sideReturnAngle = Math.PI / 2;
    const flatFacings = Boolean(table.cornerFacingAngle);
    if (flatFacings) {
      // American pockets: the mouth is measured tip-to-tip between the sharp
      // cushion-nose points, and angled flat facings run behind them.
      table.cornerGap = table.cornerMouth / Math.sqrt(2);
      table.sideGap = table.sideMouth / 2;
    } else {
      // A jaw circle is mounted one radius behind its rail face.  This makes
      // its inner arc tangent to the straight cushion instead of bulging into
      // it.  The corner formula measures the requested mouth along the line
      // joining the two arc centres; the side-pocket centres share one line.
      table.cornerGap = (table.cornerMouth + 2 * table.jawRadius) / Math.sqrt(2) - table.jawRadius;
      table.sideGap = table.sideMouth / 2 + (table.sideJawRadius || table.jawRadius);
    }
    const hx = table.width / 2;
    const hz = table.height / 2;
    const q = table.jawRadius;
    const diagonal = Math.SQRT1_2;
    const cornerInset = (table.cornerGap - (flatFacings ? 0 : q)) / 2;
    const sideThroatOffset = flatFacings ? 0 : q;
    const cornerPocket = (sx, sz, id) => ({
      throat: { x: sx * (hx - cornerInset), z: sz * (hz - cornerInset) },
      outward: { x: sx * diagonal, z: sz * diagonal },
      type: 'corner', id,
    });
    const sidePocket = (sz, id) => ({
      throat: { x: 0, z: sz * (hz + sideThroatOffset) },
      outward: { x: 0, z: sz },
      type: 'side', id,
    });
    table.pockets = [
      cornerPocket(-1, -1, 'bl'),
      sidePocket(-1, 'bm'),
      cornerPocket(1, -1, 'br'),
      cornerPocket(-1, 1, 'tl'),
      sidePocket(1, 'tm'),
      cornerPocket(1, 1, 'tr'),
    ];
    // One aperture describes both the actual slate cut in WebGL and loss of
    // support in the solver. Rounded mouths are measured at their narrowest
    // jaw section; American mouths are measured at the facing tips.
    table.pockets.forEach((pocket) => {
      const corner = pocket.type === 'corner';
      pocket.shelfDepth = corner ? table.cornerShelf : table.sideShelf;
      pocket.radiusAcross = corner ? table.cornerMouth * 0.53 : table.sideMouth * 0.50;
      pocket.radiusAlong = corner ? 0.054 : 0.050;
      pocket.depth = 0.22;
      pocket.x = pocket.throat.x + pocket.outward.x * (pocket.shelfDepth + pocket.radiusAlong);
      pocket.z = pocket.throat.z + pocket.outward.z * (pocket.shelfDepth + pocket.radiusAlong);
    });
    // A ball whose centre is further than this (plus its radius and one
    // step of travel) inside every cushion line cannot be near any pocket:
    // max over pockets of the pocket radius plus how far its centre sits
    // inside the nearer boundary line (negative when it sits outside).
    table.pocketGuard = Math.max(...table.pockets.map((pocket) => Math.max(pocket.radiusAlong, pocket.radiusAcross)
      + Math.min(hx - Math.abs(pocket.x), hz - Math.abs(pocket.z))));
    table.cushions = [
      // Bottom and top long rails, split around the side pockets.
      { id: 'bottom-left', axis: 'x', value: -hz, min: -hx + table.cornerGap, max: -table.sideGap, normal: { x: 0, z: 1 } },
      { id: 'bottom-right', axis: 'x', value: -hz, min: table.sideGap, max: hx - table.cornerGap, normal: { x: 0, z: 1 } },
      { id: 'top-left', axis: 'x', value: hz, min: -hx + table.cornerGap, max: -table.sideGap, normal: { x: 0, z: -1 } },
      { id: 'top-right', axis: 'x', value: hz, min: table.sideGap, max: hx - table.cornerGap, normal: { x: 0, z: -1 } },
      // Short end rails.
      { id: 'left', axis: 'z', value: -hx, min: -hz + table.cornerGap, max: hz - table.cornerGap, normal: { x: 1, z: 0 } },
      { id: 'right', axis: 'z', value: hx, min: -hz + table.cornerGap, max: hz - table.cornerGap, normal: { x: -1, z: 0 } },
    ];
    table.jaws = flatFacings ? [] : table.cushions.flatMap((s) => {
      const points = s.axis === 'x'
        ? [{ x: s.min, z: s.value }, { x: s.max, z: s.value }]
        : [{ x: s.value, z: s.min }, { x: s.value, z: s.max }];
      return points.map((tangent, index) => ({
        x: tangent.x - s.normal.x * q,
        z: tangent.z - s.normal.z * q,
        tangent: { ...tangent },
        normal: { ...s.normal },
        segmentId: s.id,
        id: `jaw-${s.id}-${index}`,
        radius: q,
        radiusAlong: s.axis === 'x' && Math.abs(Math.abs(index ? s.max : s.min) - table.sideGap) < 1e-9
          ? (table.sideJawRadius || q) : q,
        // Chinese cloth-covered returns are bounded arcs followed by a
        // tangent wall into the pocket, not complete circular end caps.
        mouthDirection: table.style === 'chinese'
          ? (s.axis === 'x' ? { x: index ? 1 : -1, z: 0 } : { x: 0, z: index ? 1 : -1 })
          : null,
        sweep: s.axis === 'x' && Math.abs(Math.abs(index ? s.max : s.min) - table.sideGap) < 1e-9
          ? table.sideReturnAngle : table.cornerReturnAngle,
      }));
    });

    table.cushionBackDepth = 0.058;
    table.jawReturns = table.style === 'chinese' ? table.jaws.map((jaw) => {
      const s = Math.sin(jaw.sweep), c = Math.cos(jaw.sweep);
      const a = jaw.radiusAlong;
      const extension = a * s + (table.cushionBackDepth - q + q * c) * a * c / (q * s);
      const length = Math.hypot(q * s, a * c);
      return {
        p0: { x: jaw.x + jaw.mouthDirection.x * a * s + jaw.normal.x * q * c, z: jaw.z + jaw.mouthDirection.z * a * s + jaw.normal.z * q * c },
        p1: {
          x: jaw.tangent.x + jaw.mouthDirection.x * extension - jaw.normal.x * table.cushionBackDepth,
          z: jaw.tangent.z + jaw.mouthDirection.z * extension - jaw.normal.z * table.cushionBackDepth,
        },
        normal: { x: (jaw.mouthDirection.x * q * s + jaw.normal.x * a * c) / length, z: (jaw.mouthDirection.z * q * s + jaw.normal.z * a * c) / length },
        id: `return-${jaw.id}`,
      };
    }) : [];

    // WPA-style flat pocket facings: from each cushion end, a straight wall
    // deflects away from the rail line by (180° − facingAngle), so a corner
    // facing meets its rail at 142° and a side facing at 104°.  These walls
    // are what a rattling ball works against on tight cuts.
    table.facings = [];
    if (flatFacings) {
      table.cushions.forEach((s) => {
        [{ end: s.min, sign: -1 }, { end: s.max, sign: 1 }].forEach(({ end, sign }) => {
          const point = s.axis === 'x' ? { x: end, z: s.value } : { x: s.value, z: end };
          const along = s.axis === 'x' ? { x: sign, z: 0 } : { x: 0, z: sign };
          const isSide = Math.abs(Math.abs(end) - table.sideGap) < 1e-9;
          const angle = (isSide ? table.sideFacingAngle : table.cornerFacingAngle) * Math.PI / 180;
          const deflect = Math.PI - angle;
          const c = Math.cos(deflect), d = Math.sin(deflect);
          const direction = { x: along.x * c - s.normal.x * d, z: along.z * c - s.normal.z * d };
          const normal = { x: s.normal.x * c + along.x * d, z: s.normal.z * c + along.z * d };
          const length = isSide ? table.sideFacingLength : table.cornerFacingLength;
          table.facings.push({
            p0: point,
            p1: { x: point.x + direction.x * length, z: point.z + direction.z * length },
            normal,
            pocketType: isSide ? 'side' : 'corner',
            id: `facing-${s.id}-${sign > 0 ? 'max' : 'min'}`,
          });
        });
      });
    }
    return table;
  }

  // Open play-facing boundary of a single cloth-covered cushion. The nose
  // joins both mouth arcs tangentially, then continues to the rail backing.
  // Insets describe the rubber/cloth cross-section, never separate jaw discs.
  // Rendering and contacts use the same corner radius, middle ellipse and tangents.
  function roundedCushionContour(table, segment, inset = 0, steps = 24) {
    const q = table.jawRadius, path = [];
    const point = (along, depth, alongNormal, faceNormal) => {
      const xAxis = segment.axis === 'x';
      path.push({
        x: (xAxis ? along : segment.value) - segment.normal.x * depth,
        z: (xAxis ? segment.value : along) - segment.normal.z * depth,
        nx: (xAxis ? alongNormal : 0) + segment.normal.x * faceNormal,
        nz: (xAxis ? 0 : alongNormal) + segment.normal.z * faceNormal,
        depth,
      });
    };
    const isSide = (end) => segment.axis === 'x' && Math.abs(Math.abs(end) - table.sideGap) < 1e-9;
    const leftAngle = isSide(segment.min) ? table.sideReturnAngle : table.cornerReturnAngle;
    const rightAngle = isSide(segment.max) ? table.sideReturnAngle : table.cornerReturnAngle;
    const arcPoint = (end, sign, angle) => {
      const a = isSide(end) ? (table.sideJawRadius || q) : q;
      const s = Math.sin(angle), c = Math.cos(angle), length = Math.hypot(q * s, a * c);
      const alongNormal = q * s / length, faceNormal = a * c / length;
      point(end + sign * (a * s - inset * alongNormal), q - q * c + inset * faceNormal, sign * alongNormal, faceNormal);
    };
    point(segment.min - cushionEndExtension(table, isSide(segment.min), table.cushionBackDepth, inset), table.cushionBackDepth, -Math.sin(leftAngle), Math.cos(leftAngle));
    for (let i = steps; i >= 0; i -= 1) {
      const angle = i / steps * leftAngle;
      arcPoint(segment.min, -1, angle);
    }
    for (let i = 0; i <= steps; i += 1) {
      const angle = i / steps * rightAngle;
      arcPoint(segment.max, 1, angle);
    }
    point(segment.max + cushionEndExtension(table, isSide(segment.max), table.cushionBackDepth, inset), table.cushionBackDepth, Math.sin(rightAngle), Math.cos(rightAngle));
    return path;
  }

  function cushionEndExtension(table, side, depth, inset = 0) {
    const angle = side ? table.sideReturnAngle : table.cornerReturnAngle;
    if (side && table.sideJawRadius) return table.sideJawRadius - inset;
    return (table.jawRadius - inset) / Math.sin(angle) + (depth - table.jawRadius) / Math.tan(angle);
  }

  // Height of the rail `depth` metres behind the nose line: the rubber's nose,
  // the cloth rising to the wood, then the wooden cap.  The mesh, the stick's
  // clearance and a ball in flight all use this one profile.
  const CUSHION_RIDGE = 0.0035, RAIL_INNER = 0.056;
  function railHeight(table, depth) {
    const { cushionContactHeight: nose, cushionTopHeight: top } = table;
    if (depth < 0) return 0;
    if (depth < CUSHION_RIDGE) return nose + (top - nose) * depth / CUSHION_RIDGE;
    if (depth < RAIL_INNER) return cushionClothHeight(table, depth);
    return table.railTopHeight;
  }

  // The cloth's own slope, also where it runs in under the wooden cap.
  function cushionClothHeight(table, depth) {
    const { cushionTopHeight: top, cushionBackHeight: back, cushionBackDepth } = table;
    return top + (back - top) * (depth - CUSHION_RIDGE) / (cushionBackDepth - CUSHION_RIDGE);
  }

  // Signed aperture coordinates, with the closest lip point when requested.
  // The inexpensive ellipse test is shared with the rendering cutout.
  function pocketCoordinates(pocket, position, withEdge = false) {
    const dx = position.x - pocket.x, dz = position.z - pocket.z;
    const n = pocket.outward;
    const along = dx * n.x + dz * n.z;
    const across = -dx * n.z + dz * n.x;
    const a = pocket.radiusAlong, b = pocket.radiusAcross;
    const norm = Math.hypot(along / a, across / b);
    if (!withEdge) return { along, across, norm };
    let theta = Math.atan2(across / b, along / a);
    // Newton projection onto the ellipse. Only evaluated near a pocket, and
    // bounded to avoid the ambiguous closest point at an ellipse's centre.
    for (let i = 0; i < 5; i += 1) {
      const c = Math.cos(theta), s = Math.sin(theta);
      const ex = a * c - along, ez = b * s - across;
      const first = ex * (-a * s) + ez * b * c;
      const second = a * a * s * s + b * b * c * c - ex * a * c - ez * b * s;
      if (Math.abs(second) < 1e-9) break;
      theta -= clamp(first / second, -0.25, 0.25);
    }
    const u = a * Math.cos(theta), v = b * Math.sin(theta);
    return { along, across, norm,
      edge: { x: pocket.x + n.x * u - n.z * v, z: pocket.z + n.z * u + n.x * v },
    };
  }

  // WPBSA spots: yellow, green and brown on the baulk line at the D's
  // corners and centre (viewed from baulk, yellow on the right, +z), blue on
  // the centre spot, pink midway between blue and the top cushion face,
  // black 324 mm from it.
  function snookerSpots(table) {
    const baulk = -table.width / 2 + table.baulkFromCushion;
    return {
      baulk, dRadius: table.dRadius,
      yellow: { x: baulk, z: table.dRadius }, green: { x: baulk, z: -table.dRadius }, brown: { x: baulk, z: 0 },
      blue: { x: 0, z: 0 }, pink: { x: table.width / 4, z: 0 }, black: { x: table.width / 2 - table.blackFromCushion, z: 0 },
      // Break-off position inside the D, left of the brown.
      cue: { x: baulk - 0.07, z: -0.18 },
    };
  }

  Object.assign(Physics, { TABLES, copyTable, configureTable, CUSHION_RIDGE, RAIL_INNER, railHeight, cushionClothHeight, roundedCushionContour, cushionEndExtension, pocketCoordinates, snookerSpots });
})(window);
