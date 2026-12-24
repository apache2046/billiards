(function (global) {
  'use strict';

  const { Mat4, clamp, lerp } = global.BilliardsMath;
  const Render = global.BilliardsRenderer = global.BilliardsRenderer || {};

  // A camera pose is a point looked at, a direction from it to the eye, how
  // much of the scene fits (half height at the target, metres) and a field of
  // view.  The plan view is the same camera from very far away through a very
  // long lens, so every move between views is one smooth blend.
  const BROADCAST_FOV = 36 * Math.PI / 180;
  const PLAN_FOV = 3 * Math.PI / 180;
  const PLAYER_FOV = 44 * Math.PI / 180;

  // view: { mode, table, aspect, zoom, orbit: { yaw, pitch } | null, address }
  // address: { x, z, direction } of the cue ball and stroke, for 'player'.
  function cameraPose({ mode, table, aspect, zoom, orbit, address }) {
    const length = table.width;
    if (mode === 'top') {
      const half = Math.max(table.height * 0.74, length * 0.63 / aspect);
      return { target: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: Math.PI / 2, half: half * zoom, fov: PLAN_FOV };
    }
    if (mode === 'player' && address) {
      // Standing behind the shot: eye a little above the stick, looking past
      // the cue ball towards where it is going.
      const { direction } = address, ahead = 0.42, pitch = orbit ? orbit.pitch : 0.27;
      const distance = 1.55 * zoom * clamp(1.5 / aspect, 1, 2);
      return {
        target: { x: address.x + direction.x * ahead, y: 0.03, z: address.z + direction.z * ahead },
        yaw: Math.atan2(-direction.x, -direction.z) + (orbit ? orbit.yaw : 0), pitch, half: distance * Math.tan(PLAYER_FOV / 2), fov: PLAYER_FOV,
      };
    }
    // Broadcast view.  Wide stages sit closer; narrow ones back off so the
    // whole table always fits.
    const fit = clamp(2.15 / Math.max(aspect, 0.5), 1, 4.4), target = { x: 0, y: -0.04, z: length * 0.035 };
    const off = { x: -length * 0.02 - target.x, y: length * 0.82 * fit * zoom - target.y, z: length * 0.72 * fit * zoom - target.z };
    const distance = Math.hypot(off.x, off.y, off.z);
    return {
      target, yaw: orbit ? orbit.yaw : Math.atan2(off.x, off.z), pitch: orbit ? orbit.pitch : Math.asin(off.y / distance),
      half: distance * Math.tan(BROADCAST_FOV / 2), fov: BROADCAST_FOV,
    };
  }

  function blendPoses(a, b, t) {
    const turn = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
    return {
      target: { x: lerp(a.target.x, b.target.x, t), y: lerp(a.target.y, b.target.y, t), z: lerp(a.target.z, b.target.z, t) },
      yaw: a.yaw + turn * t, pitch: lerp(a.pitch, b.pitch, t), half: Math.exp(lerp(Math.log(a.half), Math.log(b.half), t)),
      fov: Math.exp(lerp(Math.log(a.fov), Math.log(b.fov), t)),
    };
  }

  // Eye position and view-projection matrix of a pose.
  function cameraMatrices(pose, aspect) {
    const { target, yaw, pitch, half, fov } = pose, distance = half / Math.tan(fov / 2);
    const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(pitch), cp = Math.cos(pitch);
    const eye = { x: target.x + sy * cp * distance, y: target.y + sp * distance, z: target.z + cy * cp * distance };
    // Up is where the view tilts towards, defined straight down as well.
    const up = { x: -sy * sp, y: cp, z: -cy * sp };
    const near = Math.max(0.04, distance - 4), far = distance + 16;
    return { eye, viewProjection: Mat4.multiply(Mat4.perspective(fov, aspect, near, far), Mat4.lookAt(eye, target, up)) };
  }

  Object.assign(Render, { cameraPose, blendPoses, cameraMatrices });
})(window);
