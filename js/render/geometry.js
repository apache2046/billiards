(function (global) {
  'use strict';

  const { clamp } = global.BilliardsMath;
  const Physics = global.BilliardsPhysics;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};

  // Mesh generators: plain arrays of positions, normals, uvs and indices, so
  // they run (and are tested) without a GPU.  Triangles wind counter-clockwise
  // seen from outside.

  function cubeGeometry() {
    const positions = [], normals = [], uvs = [], indices = [];
    const faces = [
      { n: [1, 0, 0], v: [[1,-1,-1],[1,1,-1],[1,1,1],[1,-1,1]] },
      { n: [-1, 0, 0], v: [[-1,-1,1],[-1,1,1],[-1,1,-1],[-1,-1,-1]] },
      { n: [0, 1, 0], v: [[-1,1,-1],[-1,1,1],[1,1,1],[1,1,-1]] },
      { n: [0, -1, 0], v: [[-1,-1,1],[-1,-1,-1],[1,-1,-1],[1,-1,1]] },
      { n: [0, 0, 1], v: [[1,-1,1],[1,1,1],[-1,1,1],[-1,-1,1]] },
      { n: [0, 0, -1], v: [[-1,-1,-1],[-1,1,-1],[1,1,-1],[1,-1,-1]] },
    ];
    faces.forEach((face, f) => {
      const base = f * 4;
      face.v.forEach((v, i) => { positions.push(...v); normals.push(...face.n); uvs.push(i === 0 || i === 3 ? 0 : 1, i < 2 ? 0 : 1); });
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    });
    return { positions, normals, uvs, indices };
  }

  function sphereGeometry(latitudes = 30, longitudes = 44) {
    const positions = [], normals = [], uvs = [], indices = [];
    for (let lat = 0; lat <= latitudes; lat += 1) {
      const v = lat / latitudes;
      const phi = v * Math.PI;
      const y = Math.cos(phi), ring = Math.sin(phi);
      for (let lon = 0; lon <= longitudes; lon += 1) {
        const u = lon / longitudes;
        const theta = u * Math.PI * 2;
        const x = Math.cos(theta) * ring, z = Math.sin(theta) * ring;
        positions.push(x, y, z); normals.push(x, y, z); uvs.push(u, v);
      }
    }
    for (let lat = 0; lat < latitudes; lat += 1) {
      for (let lon = 0; lon < longitudes; lon += 1) {
        const a = lat * (longitudes + 1) + lon, b = a + longitudes + 1;
        // Counter-clockwise from OUTSIDE the sphere.  The old (a, b, a+1)
        // order was inverted: back-face culling then showed the far
        // hemisphere's inner wall, mirroring textures and making every
        // rolling ball appear to spin backwards.
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
    return { positions, normals, uvs, indices };
  }

  function circleGeometry(segments = 48) {
    const positions = [0, 0, 0], normals = [0, 1, 0], uvs = [0.5, 0.5], indices = [];
    for (let i = 0; i <= segments; i += 1) {
      const angle = i / segments * Math.PI * 2;
      const x = Math.cos(angle), z = Math.sin(angle);
      positions.push(x, 0, z); normals.push(0, 1, 0); uvs.push(x * 0.5 + 0.5, z * 0.5 + 0.5);
    }
    // Counter-clockwise when viewed from above (+Y), matching the renderer's back-face culling.
    for (let i = 1; i <= segments; i += 1) indices.push(0, i + 1, i);
    return { positions, normals, uvs, indices };
  }

  // Straight cylinders and truncated cones share one generator: the top ring
  // (+Y) uses topRadius so a cone mesh can be scaled by its tip radius alone.
  function cylinderGeometry(segments = 40, topRadius = 1, bottomRadius = 1) {
    const positions = [], normals = [], uvs = [], indices = [];
    const topCenter = positions.length / 3;
    positions.push(0, 1, 0); normals.push(0, 1, 0); uvs.push(0.5, 0.5);
    for (let i = 0; i <= segments; i += 1) {
      const angle = i / segments * Math.PI * 2, x = Math.cos(angle), z = Math.sin(angle);
      positions.push(x * topRadius, 1, z * topRadius); normals.push(0, 1, 0); uvs.push(x * 0.5 + 0.5, z * 0.5 + 0.5);
    }
    for (let i = 0; i < segments; i += 1) indices.push(topCenter, topCenter + i + 2, topCenter + i + 1);

    const bottomCenter = positions.length / 3;
    positions.push(0, -1, 0); normals.push(0, -1, 0); uvs.push(0.5, 0.5);
    for (let i = 0; i <= segments; i += 1) {
      const angle = i / segments * Math.PI * 2, x = Math.cos(angle), z = Math.sin(angle);
      positions.push(x * bottomRadius, -1, z * bottomRadius); normals.push(0, -1, 0); uvs.push(x * 0.5 + 0.5, z * 0.5 + 0.5);
    }
    for (let i = 0; i < segments; i += 1) indices.push(bottomCenter, bottomCenter + i + 1, bottomCenter + i + 2);

    const slopeY = (bottomRadius - topRadius) / 2;
    for (let i = 0; i < segments; i += 1) {
      const a = i / segments * Math.PI * 2, b = (i + 1) / segments * Math.PI * 2;
      const x0 = Math.cos(a), z0 = Math.sin(a), x1 = Math.cos(b), z1 = Math.sin(b);
      const base = positions.length / 3;
      positions.push(
        x0 * bottomRadius, -1, z0 * bottomRadius, x0 * topRadius, 1, z0 * topRadius,
        x1 * topRadius, 1, z1 * topRadius, x1 * bottomRadius, -1, z1 * bottomRadius,
      );
      const push = (x, z) => {
        const len = Math.hypot(x, slopeY, z) || 1;
        normals.push(x / len, slopeY / len, z / len);
      };
      push(x0, z0); push(x0, z0); push(x1, z1); push(x1, z1);
      uvs.push(i / segments, 0, i / segments, 1, (i + 1) / segments, 1, (i + 1) / segments, 0);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return { positions, normals, uvs, indices };
  }

  // Flat XZ pie/annulus sector, +Y normal, bisector along +X: pocket plates,
  // pocket holes and the snooker D arc all come from this one generator.
  function sectorGeometry(segments, sweep, innerRatio = 0) {
    const positions = [], normals = [], uvs = [], indices = [];
    const start = -sweep / 2;
    if (innerRatio <= 0) {
      positions.push(0, 0, 0); normals.push(0, 1, 0); uvs.push(0.5, 0.5);
      for (let i = 0; i <= segments; i += 1) {
        const angle = start + i / segments * sweep;
        const x = Math.cos(angle), z = Math.sin(angle);
        positions.push(x, 0, z); normals.push(0, 1, 0); uvs.push(x * 0.5 + 0.5, z * 0.5 + 0.5);
      }
      for (let i = 1; i <= segments; i += 1) indices.push(0, i + 1, i);
      return { positions, normals, uvs, indices };
    }
    for (let i = 0; i <= segments; i += 1) {
      const angle = start + i / segments * sweep;
      const x = Math.cos(angle), z = Math.sin(angle);
      positions.push(x * innerRatio, 0, z * innerRatio, x, 0, z);
      normals.push(0, 1, 0, 0, 1, 0);
      uvs.push(x * innerRatio * 0.5 + 0.5, z * innerRatio * 0.5 + 0.5, x * 0.5 + 0.5, z * 0.5 + 0.5);
    }
    for (let i = 0; i < segments; i += 1) {
      const a = i * 2;
      indices.push(a, a + 3, a + 1, a, a + 2, a + 3);
    }
    return { positions, normals, uvs, indices };
  }

  // Replace each corner of a convex polygon by an arc: radii[i] belongs to
  // points[i], 0 keeps it sharp.
  function roundedProfile(points, radii, steps = 5) {
    const out = [];
    points.forEach((p, i) => {
      const radius = radii[i];
      if (!radius) { out.push(p); return; }
      const towards = (q) => { const l = Math.hypot(q[0] - p[0], q[1] - p[1]); return [(q[0] - p[0]) / l, (q[1] - p[1]) / l]; };
      const u = towards(points[(i + points.length - 1) % points.length]), w = towards(points[(i + 1) % points.length]);
      const half = Math.acos(clamp(u[0] * w[0] + u[1] * w[1], -1, 1)) / 2;
      const bisector = [u[0] + w[0], u[1] + w[1]], length = Math.hypot(...bisector);
      const centre = p.map((v, k) => v + bisector[k] / length * radius / Math.sin(half));
      const reach = radius / Math.tan(half);
      const from = Math.atan2(p[1] + u[1] * reach - centre[1], p[0] + u[0] * reach - centre[0]);
      const to = Math.atan2(p[1] + w[1] * reach - centre[1], p[0] + w[0] * reach - centre[0]);
      const sweep = Math.atan2(Math.sin(to - from), Math.cos(to - from));
      for (let k = 0; k <= steps; k += 1) {
        const angle = from + sweep * k / steps;
        out.push([centre[0] + Math.cos(angle) * radius, centre[1] + Math.sin(angle) * radius]);
      }
    });
    return out;
  }

  // A convex cross-section swept along X, the profile given counter-clockwise
  // as [depth, height].  Edges meeting at less than about 35 degrees share a
  // normal, so arcs shade as curves and corners stay crisp.  The ends are
  // square at `half`, or mitred so that a corner's two prisms just meet.
  function prismGeometry(profile, half = 1, mitred = false) {
    const mesh = emptyGeometry(), { positions, normals, uvs, indices } = mesh, n = profile.length;
    const edges = profile.map(([z0, y0], i) => {
      const [z1, y1] = profile[(i + 1) % n], length = Math.hypot(y1 - y0, z1 - z0);
      return [-(z1 - z0) / length, (y1 - y0) / length];
    });
    const shared = (a, b) => {
      if (a[0] * b[0] + a[1] * b[1] < 0.82) return null;
      const length = Math.hypot(a[0] + b[0], a[1] + b[1]);
      return [(a[0] + b[0]) / length, (a[1] + b[1]) / length];
    };
    const face = (vertices, facing) => {
      const offset = positions.length / 3;
      vertices.forEach((v, i) => { positions.push(...v); normals.push(...facing[i % facing.length]); uvs.push(i > 1 ? 1 : 0, i % 3 ? 1 : 0); });
      for (let i = 1; i < vertices.length - 1; i += 1) indices.push(offset, offset + i, offset + i + 1);
    };
    edges.forEach((edge, i) => {
      const [z0, y0] = profile[i], [z1, y1] = profile[(i + 1) % n];
      const start = [0, ...(shared(edges[(i + n - 1) % n], edge) || edge)], end = [0, ...(shared(edge, edges[(i + 1) % n]) || edge)];
      const x0 = mitred ? half + z0 : half, x1 = mitred ? half + z1 : half;
      face([[-x0, y0, z0], [x0, y0, z0], [x1, y1, z1], [-x1, y1, z1]], [start, start, end, end]);
    });
    if (mitred) return mesh;
    face(profile.map(([z, y]) => [-half, y, z]), [[-1, 0, 0]]);
    face([...profile].reverse().map(([z, y]) => [half, y, z]), [[1, 0, 0]]);
    return mesh;
  }

  // Inward-facing, open tube: unlike a capped cylinder it actually lets a
  // full-size ball disappear below the slate. +X is the pocket's back.
  function pocketLinerGeometry(segments = 64, sweep = Math.PI * 2, bottomRadius = 0.88) {
    const positions = [], normals = [], uvs = [], indices = [];
    for (let i = 0; i <= segments; i += 1) {
      const angle = -sweep / 2 + i / segments * sweep;
      const x = Math.cos(angle), z = Math.sin(angle);
      positions.push(x, 0, z, x * bottomRadius, -1, z * bottomRadius);
      const length = Math.hypot(1, 1 - bottomRadius);
      normals.push(-x / length, (1 - bottomRadius) / length, -z / length, -x / length, (1 - bottomRadius) / length, -z / length);
      uvs.push(i / segments * 4, 0, i / segments * 4, 1);
      if (i < segments) {
        const a = i * 2;
        indices.push(a, a + 1, a + 3, a, a + 3, a + 2);
      }
    }
    return { positions, normals, uvs, indices };
  }

  // A turned profile of [radius, y] pairs swept about +Y, capped at both ends:
  // cut into flat facets like the vase of a Joy golden leg, or round.
  function latheGeometry(profile, facets = 12, round = false) {
    const positions = [], normals = [], uvs = [], indices = [];
    const top = profile.at(-1)[1];
    const point = (r, y, a) => [Math.cos(a) * r, y, Math.sin(a) * r];
    for (let band = 0; band < profile.length - 1; band += 1) {
      const [r0, y0] = profile[band], [r1, y1] = profile[band + 1];
      for (let i = 0; i < facets; i += 1) {
        const a0 = i / facets * Math.PI * 2, a1 = (i + 1) / facets * Math.PI * 2;
        const quad = [point(r0, y0, a0), point(r1, y1, a0), point(r1, y1, a1), point(r0, y0, a1)];
        const mid = (a0 + a1) / 2, slope = (r0 - r1) / Math.hypot(r1 - r0, y1 - y0);
        const along = Math.sqrt(Math.max(0, 1 - slope * slope));
        const facing = (a) => [Math.cos(a) * along, slope, Math.sin(a) * along];
        const base = positions.length / 3;
        quad.forEach((v, k) => {
          positions.push(...v); normals.push(...facing(round ? (k > 1 ? a1 : a0) : mid));
          uvs.push((i + (k > 1 ? 1 : 0)) / facets, (k === 1 || k === 2 ? y1 : y0) / top);
        });
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
    [[profile[0], -1], [profile.at(-1), 1]].forEach(([[r, y], up]) => {
      const centre = positions.length / 3;
      positions.push(0, y, 0); normals.push(0, up, 0); uvs.push(0.5, 0.5);
      for (let i = 0; i <= facets; i += 1) {
        const a = i / facets * Math.PI * 2;
        positions.push(...point(r, y, a)); normals.push(0, up, 0); uvs.push(0.5 + Math.cos(a) / 2, 0.5 + Math.sin(a) / 2);
      }
      for (let i = 0; i < facets; i += 1) {
        if (up > 0) indices.push(centre, centre + i + 2, centre + i + 1);
        else indices.push(centre, centre + i + 1, centre + i + 2);
      }
    });
    return { positions, normals, uvs, indices };
  }

  function emptyGeometry() {
    return { positions: [], normals: [], uvs: [], indices: [] };
  }

  // A smooth indexed surface between matching curves. A separate call per
  // cross-section band retains the fine crease at a cushion's rubber nose.
  function appendSurface(mesh, rows, normalAt) {
    const start = mesh.positions.length / 3, count = rows[0].length;
    rows.forEach((row) => row.forEach((p) => {
      mesh.positions.push(...p); mesh.normals.push(0, 0, 0); mesh.uvs.push(p[0], p[2]);
    }));
    const triangle = (a, b, c, hint) => {
      const p = mesh.positions;
      const u = [0, 1, 2].map((d) => p[b * 3 + d] - p[a * 3 + d]);
      const v = [0, 1, 2].map((d) => p[c * 3 + d] - p[a * 3 + d]);
      let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (Math.hypot(...n) < 1e-14) return;
      if (n.reduce((sum, value, d) => sum + value * hint[d], 0) < 0) {
        [b, c] = [c, b]; n = n.map((value) => -value);
      }
      mesh.indices.push(a, b, c);
      [a, b, c].forEach((index) => n.forEach((value, d) => { mesh.normals[index * 3 + d] += value; }));
    };
    for (let i = 0; i < rows.length - 1; i += 1) {
      for (let j = 0; j < count - 1; j += 1) {
        const a = start + i * count + j, b = a + count, hint = normalAt(j, i);
        triangle(a, b, b + 1, hint); triangle(a, b + 1, a + 1, hint);
      }
    }
    for (let i = start; i < mesh.positions.length / 3; i += 1) {
      const length = Math.hypot(...mesh.normals.slice(i * 3, i * 3 + 3));
      for (let d = 0; d < 3; d += 1) mesh.normals[i * 3 + d] /= length || 1;
    }
  }

  // Plan of one cushion `inset` metres behind its nose surface, as strips that
  // meet at hard edges.  Every point sits on the surface the balls touch.
  function cushionOutline(table, segment, inset) {
    if (table.style === 'chinese') return [Physics.roundedCushionContour(table, segment, inset)];
    const n = segment.normal, back = table.cushionBackDepth;
    const point = (along, depth, na, nf) => (segment.axis === 'x'
      ? { x: along, z: segment.value - n.z * depth, nx: na, nz: n.z * nf, depth }
      : { x: segment.value - n.x * depth, z: along, nx: n.x * nf, nz: na, depth });
    if (table.style === 'snooker') {
      // Round jaws: the nose line runs into the arc of the jaw and on around
      // it, then back to the rail out of sight.
      const q = table.jawRadius, last = 2 * Math.PI / 3, steps = 26, r = q - inset, path = [];
      const jaw = (end, sign, angle) => point(end + sign * r * Math.sin(angle), q - r * Math.cos(angle), sign * Math.sin(angle), Math.cos(angle));
      path.push(point(segment.min - r * Math.sin(last), back, -1, 0));
      for (let i = steps; i >= 0; i -= 1) path.push(jaw(segment.min, -1, i / steps * last));
      for (let i = 0; i <= steps; i += 1) path.push(jaw(segment.max, 1, i / steps * last));
      path.push(point(segment.max + r * Math.sin(last), back, 1, 0));
      return [path];
    }
    // Flat pocket facings, cut straight across the cushion's ends.
    const ends = [[segment.min, -1], [segment.max, 1]].map(([end, sign]) => {
      const facing = table.facings.find((f) => f.id === `facing-${segment.id}-${sign > 0 ? 'max' : 'min'}`);
      const along = segment.axis === 'x' ? 'x' : 'z', across = segment.axis === 'x' ? 'z' : 'x';
      const run = facing.p1[along] - end, depth = Math.abs(facing.p1[across] - segment.value);
      const na = facing.normal[along], nf = facing.normal[across] * n[across];
      const at = (t) => point(end + run * t, depth * t, na, nf);
      return { nose: point(end + run * inset / depth, inset, 0, 1), side: [at(inset / depth), at(1), point(end + run, back, sign, 0)] };
    });
    return [ends[0].side.reverse(), [ends[0].nose, ends[1].nose], ends[1].side];
  }

  // The cloth-covered body of one cushion: undercut base, rounded nose, and
  // the cloth sloping up to where it disappears under the wooden cap.
  function cushionGeometry(table, segment) {
    const mesh = emptyGeometry(), back = table.cushionBackDepth;
    const nose = table.cushionContactHeight, ridge = Physics.CUSHION_RIDGE, top = table.cushionTopHeight;
    const height = (depth) => Physics.cushionClothHeight(table, depth);
    const levels = [[0.009, -0.002], [0.006, 0.018], [0.0014, nose - 0.006], [0, nose], [0.0009, nose + (top - nose) * 0.55], [ridge, null]];
    const outlines = levels.map(([inset]) => cushionOutline(table, segment, inset));
    outlines[0].forEach((_, strip) => {
      const paths = outlines.map((outline) => outline[strip]);
      const rows = paths.map((path, i) => path.map((p) => [p.x, levels[i][1] ?? height(p.depth), p.z]));
      const facing = (j) => [paths[0][j].nx, 0, paths[0][j].nz];
      // The undercut and the nose are smooth within themselves; the crease
      // between them is where the cloth is pulled tight over the rubber.
      appendSurface(mesh, rows.slice(0, 2), facing);
      appendSurface(mesh, rows.slice(1), facing);
    });
    const rim = outlines.at(-1).flat(), mid = (segment.min + segment.max) / 2, depth = back * 0.65;
    const centre = [
      (segment.axis === 'x' ? mid : segment.value) - segment.normal.x * depth, height(depth),
      (segment.axis === 'x' ? segment.value : mid) - segment.normal.z * depth,
    ];
    const boundary = rim.map((p) => [p.x, height(p.depth), p.z]);
    boundary.push(boundary[0]);
    appendSurface(mesh, [boundary, boundary.map(() => centre)], () => [0, 1, 0]);
    return mesh;
  }

  // Reference-shaped Chinese pocket irons. Straight wood caps terminate at
  // these brackets; the cloth returns sit inside a broad, open U, rather than
  // meeting a little circular ring cut into an uninterrupted wooden corner.
  function chinesePocketGeometry(table, pocket, steps = 64) {
    const plate = emptyGeometry(), facing = emptyGeometry(), clothReturns = emptyGeometry();
    const railTop = table.railTopHeight, rail = table.railWidth;
    const inner = Physics.RAIL_INNER, corner = pocket.type === 'corner';
    const joint = -table.cornerGap + Physics.cushionEndExtension(table, false, inner, 0.0035);
    const sideJoint = table.sideMouth * 0.68;
    const axis = pocket.outward, perpendicular = { x: -axis.z, z: axis.x };
    const centre = { x: pocket.x, z: pocket.z };
    const cornerCentre = { x: Math.sign(axis.x) * table.width / 2, z: Math.sign(axis.z) * table.height / 2 };
    const pc = corner ? (pocket.x - cornerCentre.x) * Math.sign(axis.x) : pocket.z * Math.sign(axis.z) - table.height / 2;
    const endpointAlong = corner ? (joint + inner - 2 * pc) * Math.SQRT1_2 : inner - pc;
    const endpointAcross = corner ? (inner - joint) * Math.SQRT1_2
      : table.sideGap - Physics.cushionEndExtension(table, true, inner, 0.0035);
    const a = pocket.radiusAlong + (corner ? 0.007 : 0.001);
    const angle = Math.acos(clamp(endpointAlong / a, -0.99, 0.99));
    const b = endpointAcross / Math.sin(angle);
    const innerPoints = [], outerPoints = [], bottomPoints = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps, theta = -angle + 2 * angle * t;
      const c = Math.cos(theta), s = Math.sin(theta);
      innerPoints.push([centre.x + axis.x * a * c + perpendicular.x * b * s, railTop, centre.z + axis.z * a * c + perpendicular.z * b * s]);
      bottomPoints.push([centre.x + axis.x * pocket.radiusAlong * c + perpendicular.x * pocket.radiusAcross * s, -0.004, centre.z + axis.z * pocket.radiusAlong * c + perpendicular.z * pocket.radiusAcross * s]);
      let x, z;
      if (corner) {
        // Quarter-round outside corner with straight ends that exactly butt
        // against the two wooden cap sections.
        const radius = 0.082, arcCentre = rail - radius;
        const straight = arcCentre - joint, arc = radius * Math.PI / 2, length = 2 * straight + arc;
        const distance = t * length;
        if (distance < straight) { x = rail; z = joint + distance; }
        else if (distance <= straight + arc) {
          const turn = (distance - straight) / radius;
          x = arcCentre + radius * Math.cos(turn); z = arcCentre + radius * Math.sin(turn);
        } else { x = arcCentre - (distance - straight - arc); z = rail; }
        // The local curve runs right-hand joint → rear → left-hand joint.
        // Reflection is determined by the pocket basis, not triangle winding.
        const along = (x + z - 2 * pc) * Math.SQRT1_2, across = (z - x) * Math.SQRT1_2;
        outerPoints.push([centre.x + axis.x * along + perpendicular.x * across, railTop, centre.z + axis.z * along + perpendicular.z * across]);
      } else {
        const radius = 0.014, straight = rail - inner - radius;
        const cross = 2 * (sideJoint - radius), arc = radius * Math.PI / 2;
        let distance = t * (2 * straight + 2 * arc + cross);
        if (distance < straight) { x = -sideJoint; z = inner + distance; }
        else if ((distance -= straight) < arc) {
          const turn = distance / radius;
          x = -sideJoint + radius - radius * Math.cos(turn); z = rail - radius + radius * Math.sin(turn);
        } else if ((distance -= arc) < cross) { x = -sideJoint + radius + distance; z = rail; }
        else if ((distance -= cross) < arc) {
          const turn = distance / radius;
          x = sideJoint - radius + radius * Math.sin(turn); z = rail - radius + radius * Math.cos(turn);
        } else { distance -= arc; x = sideJoint; z = rail - radius - distance; }
        outerPoints.push([centre.x + perpendicular.x * x + axis.x * (z - pc), railTop, centre.z + perpendicular.z * x + axis.z * (z - pc)]);
      }
    }
    // Rolled edges, a substantial skirt, and a dark leather funnel below the
    // bracket.  The slate aperture remains the solver's exact ellipse.
    const roll = (edge, across, radius, count) => Array.from({ length: count + 1 }, (_, k) => {
      const turn = k / count * Math.PI / 2, step = radius * (1 - Math.sin(turn)), y = railTop - radius * (1 - Math.cos(turn));
      return edge.map((p, i) => [p[0] + across[i][0] * step, y, p[2] + across[i][1] * step]);
    });
    const outward = innerPoints.map((p, i) => {
      const dx = outerPoints[i][0] - p[0], dz = outerPoints[i][2] - p[2], length = Math.hypot(dx, dz);
      return [dx / length, dz / length];
    });
    const outerRoll = roll(outerPoints, outward.map(([x, z]) => [-x, -z]), 0.005, 5);
    const innerRoll = roll(innerPoints, outward, 0.0025, 4);
    const bottom = outerPoints.map((p) => [p[0], -0.033, p[2]]);
    const outNormal = (j) => [outward[j][0], 0, outward[j][1]];
    appendSurface(plate, [innerRoll[0], outerRoll[0]], () => [0, 1, 0]);
    appendSurface(plate, outerRoll, (j) => [outward[j][0], 0.1, outward[j][1]]);
    appendSurface(plate, innerRoll, (j) => [-outward[j][0], 0.1, -outward[j][1]]);
    appendSurface(plate, [outerRoll.at(-1), bottom], outNormal);
    appendSurface(facing, [innerRoll.at(-1), bottomPoints], (j) => [centre.x - innerPoints[j][0], 0, centre.z - innerPoints[j][2]]);
    // Close the two small cheeks where cloth folds from the cushion backing
    // to the slate lip. Without them, an oblique view exposes the cabinet
    // through a triangular seam between the cushion and the leather boot.
    [0, steps].forEach((index) => {
      const target = innerPoints[index], lip = bottomPoints[index];
      let closest = null;
      table.cushions.forEach((segment) => {
        const path = Physics.roundedCushionContour(table, segment, 0.0035);
        [0, path.length - 1].forEach((end) => {
          const p = path[end], distance = Math.hypot(p.x - target[0], p.z - target[2]);
          if (!closest || distance < closest.distance) closest = { segment, end, distance };
        });
      });
      const rows = [[0.009, -0.002], [0.006, 0.018], [0, table.cushionContactHeight], [Physics.CUSHION_RIDGE, table.cushionBackHeight]].map(([inset, y]) => {
        const p = Physics.roundedCushionContour(table, closest.segment, inset)[closest.end];
        const t = (y - lip[1]) / (target[1] - lip[1]);
        return [[p.x, y, p.z], [lip[0] + (target[0] - lip[0]) * t, y, lip[2] + (target[2] - lip[2]) * t]];
      });
      appendSurface(clothReturns, rows, () => [centre.x - target[0], 0, centre.z - target[2]]);
    });
    return { plate, facing, clothReturns };
  }

  Render.geometry = {
    cubeGeometry, sphereGeometry, circleGeometry, cylinderGeometry, sectorGeometry, prismGeometry, roundedProfile,
    pocketLinerGeometry, latheGeometry, cushionOutline, cushionGeometry, chinesePocketGeometry,
  };
})(window);
