/**
 * Offline motion planner.
 *
 * Turns RAPID motion instructions into a timed list of joint samples so the
 * viewer can animate the robot and draw the TCP path. Timing is an estimate
 * (constant speed per segment, no acceleration, no zone blending); joint speed
 * limits are respected so slow-downs near singularities show up.
 */

import {
  DEG, IDENTITY_POSE, clamp, poseInv, poseMul, qangle, qnorm, qslerp, vadd, vcross,
  vdot, vlen, vlerp, vnorm, vscale, vsub,
} from "./math.js";
import { chooseSolution, confOf, fk, ikAll, withinLimits } from "./kinematics.js";

export class SimLimitReached extends Error {}

const JUMP_DEG = 20;        // joint jump between Cartesian samples that signals a flip
const WRIST_SING_DEG = 2;   // |axis 5| below this is treated as wrist singularity

/** Convert RAPID data values (nested arrays) into planner structures. */
export const fromRapid = {
  pose(v) {
    return { p: v[0].slice(0, 3), q: qnorm(v[1]) };
  },
  robtarget(v) {
    return { p: v[0].slice(0, 3), q: qnorm(v[1]), conf: v[2] ? v[2].slice(0, 4) : null };
  },
  jointtarget(v) {
    return v[0].slice(0, 6);
  },
  tool(v, name = "tool") {
    return { name, robhold: v[0] !== false, tframe: fromRapid.pose(v[1]) };
  },
  wobj(v, name = "wobj") {
    const uframe = fromRapid.pose(v[3]);
    const oframe = fromRapid.pose(v[4]);
    return { name, robhold: v[0] === true, frame: poseMul(uframe, oframe) };
  },
  speed(v) {
    return { tcp: Number(v[0]) || 100, ori: Number(v[1]) || 500 };
  },
  zone(v) {
    return { fine: v[0] === true, radius: Number(v[1]) || 0 };
  },
};

export const DEFAULT_TOOL = Object.freeze({ name: "tool0", robhold: true, tframe: IDENTITY_POSE });
export const DEFAULT_WOBJ = Object.freeze({ name: "wobj0", robhold: false, frame: IDENTITY_POSE });

function fmtConf(c) {
  return `[${c.join(",")}]`;
}

/** World unit vector from cutter tip up toward the flange (tool -Z). */
function toolAxisUp(q) {
  const [w, x, y, z] = q;
  return [-2 * (x * z + w * y), 2 * (w * x - y * z), 2 * (x * x + y * y) - 1];
}

export class Simulation {
  constructor(model, startJoints, opts = {}) {
    this.model = model;
    this.joints = startJoints.slice();
    this.time = 0;
    this.started = false;
    const pose0 = fk(model, this.joints);
    this.samples = [{ t: 0, j: this.joints.slice(), p: pose0.p, q: pose0.q, a: toolAxisUp(pose0.q), seg: -1 }];
    this.segments = [];
    this.targets = [];
    this.issues = [];
    this._issueKeys = new Set();
    this.events = [];
    this.wobjs = new Map();
    this.velOverride = 1;
    this.velMax = Infinity;
    this.confJ = true;
    this.confL = true;
    this.lastTool = DEFAULT_TOOL;
    this.lastWobj = DEFAULT_WOBJ;
    this.maxMotions = opts.maxMotions ?? 20000;

    if (!withinLimits(model, this.joints)) {
      this.issue("warning", "Start joints are outside the axis limits", null);
    }
  }

  issue(severity, message, loc) {
    const key = `${severity}|${loc?.module}|${loc?.line}|${message}`;
    if (this._issueKeys.has(key)) return;
    this._issueKeys.add(key);
    this.issues.push({ severity, message, module: loc?.module ?? null, line: loc?.line ?? null });
  }

  event(text, loc) {
    this.events.push({ t: this.time, text, module: loc?.module ?? null, line: loc?.line ?? null });
  }

  tcpWorld(joints, tool) {
    return poseMul(fk(this.model, joints), tool.tframe);
  }

  /** Current TCP as a robtarget-like pose expressed in `wobj`. */
  currentTarget(tool = this.lastTool, wobj = this.lastWobj) {
    const world = this.tcpWorld(this.joints, tool);
    const local = poseMul(poseInv(wobj.frame), world);
    return { p: local.p, q: local.q, conf: confOf(this.model, this.joints) };
  }

  setVel(overridePct, maxTcp) {
    this.velOverride = clamp(overridePct / 100, 0.01, 1);
    this.velMax = maxTcp > 0 ? maxTcp : Infinity;
  }

  _tcpSpeed(speed) {
    return Math.max(0.1, Math.min(speed.tcp * this.velOverride, this.velMax));
  }

  _oriSpeed(speed) {
    return Math.max(0.1, speed.ori * this.velOverride);
  }

  _begin(m) {
    if (this.segments.length >= this.maxMotions) {
      throw new SimLimitReached(`Stopped after ${this.maxMotions} motions`);
    }
    if (!this.started) {
      const pose0 = this.tcpWorld(this.joints, m.tool || DEFAULT_TOOL);
      this.samples[0].p = pose0.p;
      this.samples[0].q = pose0.q;
      this.samples[0].a = toolAxisUp(pose0.q);
      this.started = true;
    }
    if (m.tool) {
      if (!m.tool.robhold) this.issue("warning", `Stationary tool '${m.tool.name}' is not simulated; treated as robot-held`, m.loc);
      this.lastTool = m.tool;
    }
    if (m.wobj) {
      if (m.wobj.robhold) this.issue("warning", `Robot-held work object '${m.wobj.name}' is not simulated`, m.loc);
      this.lastWobj = m.wobj;
      if (!this.wobjs.has(m.wobj.name)) this.wobjs.set(m.wobj.name, m.wobj);
    }
    return {
      kind: m.kind,
      loc: m.loc,
      label: m.label,
      tool: m.tool || this.lastTool,
      wobj: m.wobj || this.lastWobj,
      zone: m.zone || null,
      t0: this.time,
      startIdx: this.samples.length - 1,
      ok: true,
    };
  }

  _end(seg) {
    seg.endIdx = this.samples.length - 1;
    seg.t1 = this.time;
    this.segments.push(seg);
    return seg;
  }

  _worldTarget(target, wobj) {
    return poseMul(wobj.frame, { p: target.p, q: target.q });
  }

  _addTargetMarker(seg, label, worldPose, ok, role = "target") {
    this.targets.push({ label, pose: worldPose, ok, role, kind: seg.kind, module: seg.loc?.module, line: seg.loc?.line });
  }

  _pushSamples(seg, jointsList, durations) {
    const idx = this.segments.length;
    for (let k = 0; k < jointsList.length; k++) {
      this.time += durations[k];
      const j = jointsList[k];
      const tcp = this.tcpWorld(j, seg.tool);
      this.samples.push({ t: this.time, j, p: tcp.p, q: tcp.q, a: toolAxisUp(tcp.q), seg: idx });
    }
    if (jointsList.length) this.joints = jointsList[jointsList.length - 1].slice();
  }

  _limitMessage(solutions) {
    const names = new Set();
    for (const s of solutions) {
      s.joints.forEach((v, i) => {
        const [lo, hi] = this.model.limits[i];
        if (v < lo || v > hi) names.add(`axis ${i + 1}`);
      });
    }
    return names.size ? ` (${[...names].join(", ")} out of range)` : "";
  }

  /** Joint-interpolated move between two joint vectors. */
  _jointMove(seg, from, to, speed) {
    const deltas = to.map((v, i) => v - from[i]);
    const maxDelta = Math.max(...deltas.map(Math.abs));
    const n = clamp(Math.ceil(maxDelta / 1.5), 2, 300);
    const list = [];
    let len = 0;
    let prevP = this.tcpWorld(from, seg.tool).p;
    for (let k = 1; k <= n; k++) {
      const u = k / n;
      const j = from.map((v, i) => v + deltas[i] * u);
      list.push(j);
      const p = this.tcpWorld(j, seg.tool).p;
      len += vlen(vsub(p, prevP));
      prevP = p;
    }
    const oriDeg = qangle(this.tcpWorld(from, seg.tool).q, this.tcpWorld(to, seg.tool).q) / DEG;
    const jointTime = Math.max(...deltas.map((d, i) => Math.abs(d) / this.model.maxSpeed[i]));
    const dur = speed.time ?? Math.max(jointTime, len / this._tcpSpeed(speed), oriDeg / this._oriSpeed(speed), 1e-3);
    this._pushSamples(seg, list, list.map(() => dur / n));
  }

  /** Cartesian move along pathAt(u) -> world TCP pose, u in [0, 1]. */
  _cartesianMove(seg, pathAt, lengthMm, angleDeg, speed, target) {
    const n = clamp(Math.ceil(Math.max(lengthMm / 4, angleDeg / 2)), 2, 400);
    const nominal = speed.time ?? Math.max(lengthMm / this._tcpSpeed(speed), angleDeg / this._oriSpeed(speed), 1e-3);
    const stepNominal = nominal / n;
    const toolInv = poseInv(seg.tool.tframe);
    const list = [];
    const durations = [];
    let prev = this.joints.slice();
    let warnedJump = false;
    let warnedWrist = false;

    for (let k = 1; k <= n; k++) {
      const u = k / n;
      const tool0 = poseMul(pathAt(u), toolInv);
      const sols = ikAll(this.model, tool0, prev);
      const pick = chooseSolution(this.model, sols, { seed: prev });
      const pct = Math.round(u * 100);
      if (!pick) {
        seg.ok = false;
        const why = sols.length ? `needs joints outside limits${this._limitMessage(sols)}` : "leaves the reachable workspace";
        this.issue("error", `${seg.kind === "C" ? "MoveC" : "MoveL"} to ${seg.label}: path ${why} at ${pct}%`, seg.loc);
        break;
      }
      const j = pick.joints;
      const maxJump = Math.max(...j.map((v, i) => Math.abs(v - prev[i])));
      if (maxJump > JUMP_DEG && !warnedJump) {
        warnedJump = true;
        this.issue("warning", `${seg.label}: axis configuration flips at ${pct}% of the linear move (singularity); the controller would stop`, seg.loc);
      }
      if (Math.abs(j[4]) < WRIST_SING_DEG && !warnedWrist) {
        warnedWrist = true;
        this.issue("warning", `${seg.label}: passes through wrist singularity (axis 5 ≈ 0°) at ${pct}%`, seg.loc);
      }
      let step = stepNominal;
      if (speed.time == null) {
        for (let i = 0; i < 6; i++) step = Math.max(step, Math.abs(j[i] - prev[i]) / this.model.maxSpeed[i]);
      }
      list.push(j);
      durations.push(step);
      prev = j;
    }

    const total = durations.reduce((a, b) => a + b, 0);
    if (seg.ok && total > nominal * 1.5 && total - nominal > 0.2) {
      this.issue("info", `${seg.label}: joint speed limits slow this move from ${nominal.toFixed(1)} s to ${total.toFixed(1)} s`, seg.loc);
    }
    this._pushSamples(seg, list, durations);

    if (seg.ok && this.confL && target?.conf) {
      const reached = confOf(this.model, this.joints);
      if (!target.conf.every((c, i) => Number(c) === reached[i])) {
        this.issue("warning", `${seg.label}: reached configuration ${fmtConf(reached)} differs from robtarget ${fmtConf(target.conf)} (ConfL\\On may stop the robot)`, seg.loc);
      }
    }
  }

  moveJ(m) {
    const seg = this._begin(m);
    const world = this._worldTarget(m.target, seg.wobj);
    const tool0 = poseMul(world, poseInv(seg.tool.tframe));
    const sols = ikAll(this.model, tool0, this.joints);
    const conf = this.confJ ? m.target.conf : null;
    const pick = chooseSolution(this.model, sols, { conf, seed: this.joints });
    if (!pick) {
      seg.ok = false;
      this.issue("error", sols.length
        ? `${seg.label} needs joints outside the axis limits${this._limitMessage(sols)}`
        : `${seg.label} is out of reach`, m.loc);
    } else {
      if (conf && !pick.confMatched) {
        this.issue("warning", `${seg.label}: configuration ${fmtConf(conf)} not reachable, using ${fmtConf(confOf(this.model, pick.joints))}`, m.loc);
      }
      this._jointMove(seg, this.joints, pick.joints, m.speed);
    }
    this._addTargetMarker(seg, seg.label, world, seg.ok);
    return this._end(seg);
  }

  moveL(m) {
    const seg = this._begin(m);
    const start = this.tcpWorld(this.joints, seg.tool);
    const world = this._worldTarget(m.target, seg.wobj);
    const length = vlen(vsub(world.p, start.p));
    const angle = qangle(start.q, world.q) / DEG;
    this._cartesianMove(seg, (u) => ({ p: vlerp(start.p, world.p, u), q: qslerp(start.q, world.q, u) }), length, angle, m.speed, m.target);
    this._addTargetMarker(seg, seg.label, world, seg.ok);
    return this._end(seg);
  }

  moveC(m) {
    const seg = this._begin(m);
    const start = this.tcpWorld(this.joints, seg.tool);
    const cir = this._worldTarget(m.cir, seg.wobj);
    const world = this._worldTarget(m.target, seg.wobj);
    const p0 = start.p;
    const a = vsub(cir.p, p0);
    const b = vsub(world.p, p0);
    const axb = vcross(a, b);
    const denom = 2 * vdot(axb, axb);
    this._addTargetMarker(seg, m.cirLabel || "CirPoint", cir, true, "cir");
    if (denom < 1e-6) {
      seg.ok = false;
      this.issue("error", `MoveC to ${seg.label}: start, CirPoint and ToPoint are on one line`, m.loc);
    } else {
      const center = vadd(p0, vscale(vcross(vsub(vscale(b, vdot(a, a)), vscale(a, vdot(b, b))), axb), 1 / denom));
      const r = vlen(vsub(p0, center));
      const u0 = vnorm(vsub(p0, center));
      const nrm = vnorm(axb);
      const v0 = vcross(nrm, u0);
      let sweep = Math.atan2(vdot(vsub(world.p, center), v0), vdot(vsub(world.p, center), u0));
      if (sweep <= 0) sweep += 2 * Math.PI;
      const angle = qangle(start.q, world.q) / DEG;
      const pathAt = (u) => {
        const th = sweep * u;
        return {
          p: vadd(center, vadd(vscale(u0, r * Math.cos(th)), vscale(v0, r * Math.sin(th)))),
          q: qslerp(start.q, world.q, u),
        };
      };
      this._cartesianMove(seg, pathAt, r * sweep, angle, m.speed, m.target);
    }
    this._addTargetMarker(seg, seg.label, world, seg.ok);
    return this._end(seg);
  }

  moveAbsJ(m) {
    const seg = this._begin(m);
    const to = m.joints.map(Number);
    if (!withinLimits(this.model, to)) {
      seg.ok = false;
      const bad = to.map((v, i) => [v, i]).filter(([v, i]) => v < this.model.limits[i][0] || v > this.model.limits[i][1]);
      this.issue("error", `${seg.label}: ${bad.map(([v, i]) => `axis ${i + 1} = ${v}°`).join(", ")} outside limits`, m.loc);
    } else {
      this._jointMove(seg, this.joints, to, m.speed);
    }
    this._addTargetMarker(seg, seg.label, this.tcpWorld(seg.ok ? to : this.joints, seg.tool), seg.ok);
    return this._end(seg);
  }

  wait(seconds, loc) {
    const seg = this._begin({ kind: "Wait", loc, label: `WaitTime ${seconds}` });
    const s = Math.max(0, Number(seconds) || 0);
    if (s > 0) this._pushSamples(seg, [this.joints.slice()], [s]);
    return this._end(seg);
  }

  result() {
    return {
      model: this.model,
      samples: this.samples,
      segments: this.segments,
      targets: this.targets,
      issues: this.issues,
      events: this.events,
      wobjs: [...this.wobjs.values()],
      duration: this.time,
    };
  }
}
