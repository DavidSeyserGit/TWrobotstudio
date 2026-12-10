/**
 * Forward / inverse kinematics for ABB 6-axis robots with a spherical wrist,
 * parameterised for the IRB 2400-16.
 *
 * Joint angles are in degrees and follow ABB conventions: all zero puts the
 * upper arm vertical, the forearm horizontal and tool0 at (940, 0, 1455) with
 * orientation [0.7071, 0, 0.7071, 0] (flange pointing along +X).
 */

import {
  DEG, X, Y, Z, clamp, wrapDeg, matFromQ, mmul, mT, qaxis, qconj, qmul, qnorm,
  poseMul, vscale, vsub,
} from "./math.js";

export const IRB2400_16 = Object.freeze({
  name: "IRB 2400-16",
  a1: 100,   // axis 1 -> axis 2, horizontal offset
  d1: 615,   // floor -> axis 2 height
  a2: 705,   // upper arm (axis 2 -> axis 3)
  a3: 135,   // axis 3 -> forearm centre line, vertical offset
  d4: 755,   // axis 3 -> wrist centre along forearm
  d6: 85,    // wrist centre -> flange
  limits: [[-180, 180], [-100, 110], [-60, 65], [-200, 200], [-120, 120], [-400, 400]],
  maxSpeed: [150, 150, 150, 360, 360, 450], // deg/s
  // Set to true if the controller reports axis 3 relative to the horizontal
  // (parallel-arm coupling) instead of relative to the upper arm.
  parallelLinkage: false,
});

const QY90 = qaxis(Y, Math.PI / 2);
const QY90_INV = qconj(QY90);

function serialJ3(model, j2, j3) {
  return model.parallelLinkage ? j3 - j2 : j3;
}

/**
 * Return the pose of every link frame plus tool0 for the given joints.
 * links[i] is the frame that axis i+1 rotates; used both for FK and drawing.
 */
export function fkFrames(model, joints) {
  const t1 = joints[0] * DEG;
  const t2 = joints[1] * DEG;
  const t3 = serialJ3(model, joints[1], joints[2]) * DEG;
  const t4 = joints[3] * DEG;
  const t5 = joints[4] * DEG;
  const t6 = joints[5] * DEG;
  const f1 = { p: [0, 0, 0], q: qaxis(Z, t1) };
  const f2 = poseMul(f1, { p: [model.a1, 0, model.d1], q: qaxis(Y, t2) });
  const f3 = poseMul(f2, { p: [0, 0, model.a2], q: qaxis(Y, t3) });
  const f4 = poseMul(f3, { p: [model.d4, 0, model.a3], q: qaxis(X, t4) });
  const f5 = poseMul(f4, { p: [0, 0, 0], q: qaxis(Y, t5) });
  const f6 = poseMul(f5, { p: [model.d6, 0, 0], q: qaxis(X, t6) });
  const tool0 = { p: f6.p, q: qnorm(qmul(f6.q, QY90)) };
  return { links: [f1, f2, f3, f4, f5, f6], tool0 };
}

/** tool0 pose (base frame) for the given joints. */
export function fk(model, joints) {
  return fkFrames(model, joints).tool0;
}

export function withinLimits(model, joints, tol = 1e-6) {
  return joints.every((j, i) => j >= model.limits[i][0] - tol && j <= model.limits[i][1] + tol);
}

/** ABB quadrant number used by cf1 / cf4 / cf6. */
export function quadrant(deg) {
  return Math.floor((deg + 1e-9) / 90);
}

/**
 * ABB cfx for a six-axis robot:
 *   bit 2 -> wrist centre behind axis 1
 *   bit 1 -> wrist centre behind the lower arm
 *   bit 0 -> axis 5 negative
 */
export function computeCfx(model, joints) {
  const { links } = fkFrames(model, joints);
  const w = links[3].p;
  const t1 = joints[0] * DEG;
  const t2 = joints[1] * DEG;
  const along = w[0] * Math.cos(t1) + w[1] * Math.sin(t1);
  const rr = along - model.a1;
  const s = w[2] - model.d1;
  const behindAxis1 = along < 0;
  const behindLowerArm = Math.cos(t2) * rr - Math.sin(t2) * s < 0;
  const axis5Neg = joints[4] < 0;
  return (behindAxis1 ? 4 : 0) + (behindLowerArm ? 2 : 0) + (axis5Neg ? 1 : 0);
}

export function confOf(model, joints) {
  return [quadrant(joints[0]), quadrant(joints[3]), quadrant(joints[5]), computeCfx(model, joints)];
}

/**
 * All inverse-kinematic solutions for a tool0 pose in the base frame.
 * Each solution: { joints, cfx, inLimits }. Turn variants of axes 4 and 6
 * (+/-360) are included when they fit the limits.
 */
export function ikAll(model, tool0, seed = null) {
  const { a1, d1, a2, a3, d4, d6 } = model;
  const R = matFromQ(qmul(tool0.q, QY90_INV));
  const xAxis = [R[0][0], R[1][0], R[2][0]];
  const w = vsub(tool0.p, vscale(xAxis, d6));
  const L3 = Math.hypot(a3, d4);
  const phi = Math.atan2(a3, d4);
  const rxy = Math.hypot(w[0], w[1]);
  const base1 = rxy < 1e-6 ? (seed ? seed[0] * DEG : 0) : Math.atan2(w[1], w[0]);
  const out = [];

  for (const back of [false, true]) {
    const t1 = back ? base1 + Math.PI : base1;
    const rr = (back ? -rxy : rxy) - a1;
    const s = w[2] - d1;
    const c = (rr * rr + s * s - a2 * a2 - L3 * L3) / (2 * a2 * L3);
    if (c < -1 - 1e-9 || c > 1 + 1e-9) continue;
    const cc = clamp(c, -1, 1);

    for (const sign of [1, -1]) {
      const q = sign * Math.acos(cc);
      const psi1 = Math.atan2(s, rr) - Math.atan2(L3 * Math.sin(q), a2 + L3 * Math.cos(q));
      const t2 = Math.PI / 2 - psi1;
      const t3 = phi - Math.PI / 2 - q;
      const R03 = matFromQ(qmul(qaxis(Z, t1), qaxis(Y, t2 + t3)));
      const M = mmul(mT(R03), R);
      const cb = clamp(M[0][0], -1, 1);
      const b = Math.acos(cb);

      const wrists = [];
      if (Math.abs(Math.sin(b)) < 1e-6) {
        // Wrist singularity: only t4 + t6 is defined. Keep t4 from the seed.
        const sum = Math.atan2(M[2][1], M[1][1]);
        const t4 = seed ? seed[3] * DEG : 0;
        wrists.push([t4, cb > 0 ? 0 : Math.PI, sum - t4]);
      } else {
        for (const t5 of [b, -b]) {
          const sb = Math.sin(t5);
          const t4 = Math.atan2(M[1][0] / sb, -M[2][0] / sb);
          const t6 = Math.atan2(M[0][1] / sb, M[0][2] / sb);
          wrists.push([t4, t5, t6]);
        }
      }

      for (const [t4, t5, t6] of wrists) {
        const j2 = t2 / DEG;
        const j3serial = t3 / DEG;
        const j3 = model.parallelLinkage ? j3serial + j2 : j3serial;
        const base = [wrapDeg(t1 / DEG), wrapDeg(j2), wrapDeg(j3), wrapDeg(t4 / DEG), wrapDeg(t5 / DEG), wrapDeg(t6 / DEG)];
        for (const d4v of [0, 360, -360]) {
          for (const d6v of [0, 360, -360]) {
            const j = [base[0], base[1], base[2], base[3] + d4v, base[4], base[5] + d6v];
            if ((d4v || d6v) && !withinLimits(model, j)) continue;
            out.push({ joints: j, cfx: computeCfx(model, j), inLimits: withinLimits(model, j) });
          }
        }
      }
    }
  }
  return out;
}

const WEIGHTS = [3, 3, 2, 1, 1, 0.5];

export function jointDistance(a, b) {
  let d = 0;
  for (let i = 0; i < 6; i++) d += WEIGHTS[i] * Math.abs(a[i] - b[i]);
  return d;
}

/**
 * Pick a solution from ikAll().
 * opts.conf  [cf1, cf4, cf6, cfx] to match (robtarget robconf), optional.
 * opts.seed  joints to stay close to, optional.
 * Returns { joints, confMatched } or null if nothing is within limits.
 */
export function chooseSolution(model, solutions, opts = {}) {
  const { conf = null, seed = null } = opts;
  let best = null;
  let bestScore = Infinity;
  for (const sol of solutions) {
    if (!sol.inLimits) continue;
    let score = seed ? jointDistance(sol.joints, seed) : 0;
    let matched = true;
    if (conf) {
      if (sol.cfx !== conf[3]) { score += 1e7; matched = false; }
      if (quadrant(sol.joints[0]) !== conf[0]) { score += 1e6; matched = false; }
      if (quadrant(sol.joints[3]) !== conf[1]) { score += 1e5; matched = false; }
      if (quadrant(sol.joints[5]) !== conf[2]) { score += 1e5; matched = false; }
    }
    if (score < bestScore) {
      bestScore = score;
      best = { joints: sol.joints, confMatched: matched };
    }
  }
  return best;
}

export function ik(model, tool0, opts = {}) {
  return chooseSolution(model, ikAll(model, tool0, opts.seed), opts);
}
