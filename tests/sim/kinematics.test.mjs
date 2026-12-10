import { test } from "node:test";
import assert from "node:assert/strict";
import { IRB2400_16, fk, ikAll, ik, confOf } from "../../frontend/js/sim/kinematics.js";
import { qangle, vlen, vsub } from "../../frontend/js/sim/math.js";

const M = IRB2400_16;
const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);

test("zero pose matches ABB calibration position", () => {
  const p = fk(M, [0, 0, 0, 0, 0, 0]);
  close(p.p[0], 940); close(p.p[1], 0); close(p.p[2], 1455);
  close(p.q[0], Math.SQRT1_2); close(p.q[2], Math.SQRT1_2);
});

test("axis 5 = 90 points tool straight down", () => {
  const p = fk(M, [0, 0, 0, 0, 90, 0]);
  // tool0 z axis should be -Z => q = [0,0,1,0]
  assert.ok(qangle(p.q, [0, 0, 1, 0]) < 1e-9);
  close(p.p[0], 855); close(p.p[2], 1455 - 85);
});

test("IK round trips random in-limit poses incl. configuration", () => {
  let seedRand = 42;
  const rnd = () => (seedRand = (seedRand * 16807) % 2147483647) / 2147483647;
  let n = 0;
  for (let k = 0; k < 500; k++) {
    const j = M.limits.map(([lo, hi]) => lo + (hi - lo) * rnd());
    if (Math.abs(j[4]) < 3) continue;
    const pose = fk(M, j);
    const sols = ikAll(M, pose, j);
    assert.ok(sols.length > 0, "no solutions");
    for (const s of sols) {
      const pp = fk(M, s.joints);
      assert.ok(vlen(vsub(pp.p, pose.p)) < 1e-6, "pos mismatch");
      assert.ok(qangle(pp.q, pose.q) < 1e-6, "ori mismatch");
    }
    const pick = ik(M, pose, { conf: confOf(M, j), seed: j });
    assert.ok(pick && pick.confMatched, `conf not matched for ${j}`);
    pick.joints.forEach((v, i) => close(v, j[i], 1e-5));
    n++;
  }
  assert.ok(n > 400);
});
