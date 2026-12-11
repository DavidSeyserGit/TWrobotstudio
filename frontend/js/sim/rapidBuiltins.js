/**
 * Built-in RAPID types, schema tables, constants, binary operators, and standard
 * functions (Offs, RelTool, CRobT, CJointT, OrientZYX, EulerZYX, math, etc.).
 */

import { DEFAULT_WOBJ, fromRapid } from "./planner.js";
import { confOf, fk, ik } from "./kinematics.js";
import { X, Y, Z, matFromQ, poseInv, poseMul, qaxis, qmul, qnorm, qrot, vadd, vlen, vsub } from "./math.js";

export const UNKNOWN = Symbol("unknown");
export const EXTAX = [9e9, 9e9, 9e9, 9e9, 9e9, 9e9];

export const deepClone = (v) => (Array.isArray(v) ? v.map(deepClone) : v);
export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const hasUnknown = (v) => v === UNKNOWN || (Array.isArray(v) && v.some(hasUnknown));
export const valuesEqual = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => valuesEqual(x, b[i])) : a === b);

function buildBuiltins() {
  const g = new Map();
  const def = (name, type, value) => g.set(name.toLowerCase(), { type, value, storage: "CONST", builtin: true });
  def("tool0", "tooldata", [true, [[0, 0, 0], [1, 0, 0, 0]], [0.001, [0, 0, 0.001], [1, 0, 0, 0], 0, 0, 0]]);
  def("wobj0", "wobjdata", [false, true, "", [[0, 0, 0], [1, 0, 0, 0]], [[0, 0, 0], [1, 0, 0, 0]]]);
  def("load0", "loaddata", [0.001, [0, 0, 0.001], [1, 0, 0, 0], 0, 0, 0]);
  def("pi", "num", Math.PI);
  for (const v of [5, 10, 20, 30, 40, 50, 60, 80, 100, 150, 200, 300, 400, 500, 600, 800, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 7000]) {
    def(`v${v}`, "speeddata", [v, 500, 5000, 1000]);
  }
  def("vmax", "speeddata", [5000, 500, 5000, 1000]);
  def("fine", "zonedata", [true, 0, 0, 0, 0, 0, 0]);
  def("z0", "zonedata", [false, 0.3, 0.3, 0.3, 0.03, 0.3, 0.03]);
  def("z1", "zonedata", [false, 1, 1, 1, 0.1, 1, 0.1]);
  for (const z of [5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 150, 200]) {
    def(`z${z}`, "zonedata", [false, z, 1.5 * z, 1.5 * z, 0.15 * z, 1.5 * z, 0.15 * z]);
  }
  return g;
}
export const BUILTINS = buildBuiltins();

export const SCHEMA = {
  robtarget: { trans: ["pos", 0], rot: ["orient", 1], robconf: ["confdata", 2], extax: ["extjoint", 3] },
  jointtarget: { robax: ["robjoint", 0], extax: ["extjoint", 1] },
  pose: { trans: ["pos", 0], rot: ["orient", 1] },
  pos: { x: ["num", 0], y: ["num", 1], z: ["num", 2] },
  orient: { q1: ["num", 0], q2: ["num", 1], q3: ["num", 2], q4: ["num", 3] },
  confdata: { cf1: ["num", 0], cf4: ["num", 1], cf6: ["num", 2], cfx: ["num", 3] },
  robjoint: { rax_1: ["num", 0], rax_2: ["num", 1], rax_3: ["num", 2], rax_4: ["num", 3], rax_5: ["num", 4], rax_6: ["num", 5] },
  extjoint: { eax_a: ["num", 0], eax_b: ["num", 1], eax_c: ["num", 2], eax_d: ["num", 3], eax_e: ["num", 4], eax_f: ["num", 5] },
  tooldata: { robhold: ["bool", 0], tframe: ["pose", 1], tload: ["loaddata", 2] },
  wobjdata: { robhold: ["bool", 0], ufprog: ["bool", 1], ufmec: ["string", 2], uframe: ["pose", 3], oframe: ["pose", 4] },
  speeddata: { v_tcp: ["num", 0], v_ori: ["num", 1], v_leax: ["num", 2], v_reax: ["num", 3] },
  zonedata: { finep: ["bool", 0], pzone_tcp: ["num", 1], pzone_ori: ["num", 2], pzone_eax: ["num", 3], zone_ori: ["num", 4], zone_leax: ["num", 5], zone_reax: ["num", 6] },
  loaddata: { mass: ["num", 0], cog: ["pos", 1], aom: ["orient", 2], ix: ["num", 3], iy: ["num", 4], iz: ["num", 5] },
};

export const GENERIC_FIELDS = {};
for (const [type, fields] of Object.entries(SCHEMA)) {
  for (const [f, [ft, idx]] of Object.entries(fields)) {
    if (!(f in GENERIC_FIELDS)) GENERIC_FIELDS[f] = [ft, idx, type];
  }
}

export function defaultValue(type) {
  switch (type) {
    case "num": case "dnum": return 0;
    case "bool": return false;
    case "string": return "";
    case "pos": return [0, 0, 0];
    case "orient": return [1, 0, 0, 0];
    case "pose": return [[0, 0, 0], [1, 0, 0, 0]];
    case "confdata": return [0, 0, 0, 0];
    case "robtarget": return [[0, 0, 0], [1, 0, 0, 0], [0, 0, 0, 0], EXTAX.slice()];
    case "jointtarget": return [[0, 0, 0, 0, 0, 0], EXTAX.slice()];
    case "tooldata": return deepClone(BUILTINS.get("tool0").value);
    case "wobjdata": return deepClone(BUILTINS.get("wobj0").value);
    case "speeddata": return [100, 500, 5000, 1000];
    case "zonedata": return deepClone(BUILTINS.get("fine").value);
    case "loaddata": return deepClone(BUILTINS.get("load0").value);
    default: return UNKNOWN;
  }
}

export function makeArray(dims, type) {
  if (!dims.length) return defaultValue(type);
  const [n, ...rest] = dims;
  return Array.from({ length: Math.max(0, n | 0) }, () => makeArray(rest, type));
}

export function exprLabel(e) {
  if (!e) return "?";
  switch (e.e) {
    case "id": return e.name;
    case "index": return `${exprLabel(e.base)}{${e.idx.map(exprLabel).join(",")}}`;
    case "comp": return `${exprLabel(e.base)}.${e.field}`;
    case "num": return String(e.v);
    case "str": return `"${e.v}"`;
    case "bool": return e.v ? "TRUE" : "FALSE";
    case "call": return `${e.name}(${e.args.filter((a) => a.expr && !a.name).map((a) => exprLabel(a.expr)).join(",")})`;
    case "agg": return "[...]";
    case "un": return `${e.op === "NOT" ? "NOT " : e.op}${exprLabel(e.a)}`;
    case "bin": return `${exprLabel(e.a)}${e.op}${exprLabel(e.b)}`;
    default: return "?";
  }
}

const J_ARGS = ["J", ["to", "speed", "zone", "tool"]];
const L_ARGS = ["L", ["to", "speed", "zone", "tool"]];
const C_ARGS = ["C", ["cir", "to", "speed", "zone", "tool"]];

export const MOTION_ARGS = {
  movej: J_ARGS, movel: L_ARGS, movec: C_ARGS, moveabsj: ["AbsJ", ["joints", "speed", "zone", "tool"]],
  movejdo: J_ARGS, moveldo: L_ARGS, movecdo: C_ARGS,
  movejao: J_ARGS, movelao: L_ARGS, movejgo: J_ARGS, movelgo: L_ARGS,
  movejsync: J_ARGS, movelsync: L_ARGS, movecsync: C_ARGS, moveextj: null,
  triggj: ["J", ["to", "speed", "trigg", "zone", "tool"]],
  triggl: ["L", ["to", "speed", "trigg", "zone", "tool"]],
  triggc: ["C", ["cir", "to", "speed", "trigg", "zone", "tool"]],
  searchl: ["L", ["signal", "searchpoint", "to", "speed", "tool"]],
  searchc: ["C", ["signal", "searchpoint", "cir", "to", "speed", "tool"]],
};

export const EVENT_PROCS = new Set([
  "set", "reset", "setdo", "pulsedo", "setao", "setgo", "invertdo", "waitdi", "waitdo", "waitai", "waitao",
  "waitgi", "waitgo", "waituntil", "tpwrite", "stop", "break", "gripload", "waitsyncTask", "waitload",
]);

export const NOOP_PROCS = new Set([
  "singarea", "accset", "pathacclim", "tperase", "stopmove", "startmove", "idelete", "isignaldi", "isignaldo",
  "itimer", "isleep", "iwatch", "ienable", "idisable", "connect", "triggio", "triggequip", "triggint",
  "triggcheckio", "triggdatareset", "worldaccLim", "errwrite", "elogwrite", "tpshow", "load", "unload",
  "waitwobj", "dropwobj", "eoffsoff", "eoffson", "pdispoff", "corrclear", "softact", "softdeact", "motionsup",
]);

export function evalBinOp(op, a, b) {
  const vec = Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3 && a.every(isNum) && b.every(isNum);
  switch (op) {
    case "+": return typeof a === "string" && typeof b === "string" ? a + b : vec ? vadd(a, b) : (isNum(a) && isNum(b) ? a + b : UNKNOWN);
    case "-": return vec ? vsub(a, b) : (isNum(a) && isNum(b) ? a - b : UNKNOWN);
    case "*":
      if (isNum(a) && Array.isArray(b) && b.length === 3 && b.every(isNum)) return b.map((x) => x * a);
      if (isNum(b) && Array.isArray(a) && a.length === 3 && a.every(isNum)) return a.map((x) => x * b);
      if (Array.isArray(a) && Array.isArray(b) && a.length === 4 && b.length === 4) return qmul(a, b);
      return isNum(a) && isNum(b) ? a * b : UNKNOWN;
    case "/": return isNum(a) && isNum(b) && b !== 0 ? a / b : UNKNOWN;
    case "DIV": return isNum(a) && isNum(b) && b !== 0 ? Math.trunc(a / b) : UNKNOWN;
    case "MOD": return isNum(a) && isNum(b) && b !== 0 ? a % b : UNKNOWN;
    case "=": return valuesEqual(a, b);
    case "<>": return !valuesEqual(a, b);
    case "<": return isNum(a) && isNum(b) ? a < b : UNKNOWN;
    case ">": return isNum(a) && isNum(b) ? a > b : UNKNOWN;
    case "<=": return isNum(a) && isNum(b) ? a <= b : UNKNOWN;
    case ">=": return isNum(a) && isNum(b) ? a >= b : UNKNOWN;
    case "AND": return typeof a === "boolean" && typeof b === "boolean" ? a && b : UNKNOWN;
    case "OR": return typeof a === "boolean" && typeof b === "boolean" ? a || b : UNKNOWN;
    case "XOR": return typeof a === "boolean" && typeof b === "boolean" ? a !== b : UNKNOWN;
    default: return UNKNOWN;
  }
}

export function evalBuiltinFunc(interp, name, e, pos, opt, frame) {
  const P = (i) => interp.eval(pos[i], frame);
  const O = (n) => interp.evalOpt(opt, n, frame);
  const nums = (...xs) => xs.every(isNum);
  const deg = Math.PI / 180;

  switch (name) {
    case "offs": {
      const p = P(0), x = P(1), y = P(2), z = P(3);
      if (!Array.isArray(p?.[0]) || !nums(x, y, z)) return UNKNOWN;
      const r = deepClone(p);
      r[0] = [p[0][0] + x, p[0][1] + y, p[0][2] + z];
      return r;
    }
    case "reltool": {
      const p = P(0), x = P(1), y = P(2), z = P(3);
      if (!Array.isArray(p?.[0]) || !nums(x, y, z)) return UNKNOWN;
      const q = qnorm(p[1]), r = deepClone(p);
      r[0] = vadd(p[0], qrot(q, [x, y, z]));
      let rot = q;
      const rx = O("rx"), ry = O("ry"), rz = O("rz");
      if (isNum(rx)) rot = qmul(rot, qaxis(X, rx * deg));
      if (isNum(ry)) rot = qmul(rot, qaxis(Y, ry * deg));
      if (isNum(rz)) rot = qmul(rot, qaxis(Z, rz * deg));
      r[1] = qnorm(rot);
      return r;
    }
    case "crobt": {
      const toolV = O("tool"), wobjV = O("wobj");
      const t = interp.sim.currentTarget(
        Array.isArray(toolV) ? fromRapid.tool(toolV) : interp.sim.lastTool,
        Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : interp.sim.lastWobj
      );
      return [t.p, t.q, t.conf, EXTAX.slice()];
    }
    case "cjointt": return [interp.sim.joints.slice(), EXTAX.slice()];
    case "calcrobt": {
      const jt = P(0), toolV = P(1), wobjV = O("wobj");
      if (!Array.isArray(jt?.[0]) || !Array.isArray(toolV)) return UNKNOWN;
      const wobj = Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : DEFAULT_WOBJ;
      const j = jt[0].slice(0, 6);
      const local = poseMul(poseInv(wobj.frame), poseMul(fk(interp.sim.model, j), fromRapid.tool(toolV).tframe));
      return [local.p, local.q, confOf(interp.sim.model, j), EXTAX.slice()];
    }
    case "calcjointt": {
      const rt = P(0), toolV = P(1), wobjV = O("wobj");
      if (!Array.isArray(rt?.[0]) || !Array.isArray(toolV)) return UNKNOWN;
      const wobj = Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : DEFAULT_WOBJ;
      const t = fromRapid.robtarget(rt);
      const tool0 = poseMul(poseMul(wobj.frame, { p: t.p, q: t.q }), poseInv(fromRapid.tool(toolV).tframe));
      const s = ik(interp.sim.model, tool0, { conf: t.conf, seed: interp.sim.joints });
      return s ? [s.joints, EXTAX.slice()] : UNKNOWN;
    }
    case "orientzyx": {
      const z = P(0), y = P(1), x = P(2);
      return nums(x, y, z) ? qnorm(qmul(qmul(qaxis(Z, z * deg), qaxis(Y, y * deg)), qaxis(X, x * deg))) : UNKNOWN;
    }
    case "eulerzyx": {
      const q = P(0);
      if (!Array.isArray(q) || q.length !== 4) return UNKNOWN;
      const m = matFromQ(q);
      if (opt.has("x")) return Math.atan2(m[2][1], m[2][2]) / deg;
      if (opt.has("y")) return Math.asin(Math.max(-1, Math.min(1, -m[2][0]))) / deg;
      return Math.atan2(m[1][0], m[0][0]) / deg;
    }
    case "norient": { const q = P(0); return Array.isArray(q) && q.length === 4 ? qnorm(q) : UNKNOWN; }
    case "posemult": { const a = P(0), b = P(1); if (!Array.isArray(a?.[0]) || !Array.isArray(b?.[0])) return UNKNOWN; const r = poseMul(fromRapid.pose(a), fromRapid.pose(b)); return [r.p, r.q]; }
    case "poseinv": { const a = P(0); if (!Array.isArray(a?.[0])) return UNKNOWN; const r = poseInv(fromRapid.pose(a)); return [r.p, r.q]; }
    case "posevect": { const a = P(0), v = P(1); if (!Array.isArray(a?.[0]) || !Array.isArray(v)) return UNKNOWN; const pp = fromRapid.pose(a); return vadd(pp.p, qrot(pp.q, v)); }
    case "distance": { const a = P(0), b = P(1); return Array.isArray(a) && Array.isArray(b) ? vlen(vsub(a, b)) : UNKNOWN; }
    case "abs": { const x = P(0); return isNum(x) ? Math.abs(x) : UNKNOWN; }
    case "sqrt": { const x = P(0); return isNum(x) && x >= 0 ? Math.sqrt(x) : UNKNOWN; }
    case "sin": { const x = P(0); return isNum(x) ? Math.sin(x * deg) : UNKNOWN; }
    case "cos": { const x = P(0); return isNum(x) ? Math.cos(x * deg) : UNKNOWN; }
    case "tan": { const x = P(0); return isNum(x) ? Math.tan(x * deg) : UNKNOWN; }
    case "asin": { const x = P(0); return isNum(x) ? Math.asin(x) / deg : UNKNOWN; }
    case "acos": { const x = P(0); return isNum(x) ? Math.acos(x) / deg : UNKNOWN; }
    case "atan": { const x = P(0); return isNum(x) ? Math.atan(x) / deg : UNKNOWN; }
    case "atan2": { const y = P(0), x = P(1); return nums(x, y) ? Math.atan2(y, x) / deg : UNKNOWN; }
    case "pow": { const b = P(0), x = P(1); return nums(b, x) ? Math.pow(b, x) : UNKNOWN; }
    case "exp": { const x = P(0); return isNum(x) ? Math.exp(x) : UNKNOWN; }
    case "round":
    case "trunc": {
      const x = P(0), dec = O("dec");
      if (!isNum(x)) return UNKNOWN;
      const f = Math.pow(10, isNum(dec) ? dec : 0);
      return (name === "round" ? Math.round(x * f) : Math.trunc(x * f)) / f;
    }
    case "dim": {
      let a = P(0); const d = P(1);
      if (!isNum(d)) return UNKNOWN;
      for (let i = 1; i < d; i++) a = Array.isArray(a) ? a[0] : null;
      return Array.isArray(a) ? a.length : UNKNOWN;
    }
    case "numtostr": { const x = P(0), d = P(1); return nums(x, d) ? x.toFixed(d) : UNKNOWN; }
    case "strlen": { const s = P(0); return typeof s === "string" ? s.length : UNKNOWN; }
    case "present": return pos[0]?.e === "id" ? frame.locals.has(pos[0].name.toLowerCase()) : UNKNOWN;
    default:
      interp.warnOnce("info", `Function '${e.name}' is not simulated (value unknown)`, interp.loc(frame, e.line));
      return UNKNOWN;
  }
}

export function execMotion(interp, s, name, pos, opt, frame, loc) {
  const [kind, layout] = MOTION_ARGS[name], arg = {};
  layout.forEach((role, i) => { arg[role] = pos[i]; });
  if (name.startsWith("search")) interp.warnOnce("info", `${s.name}: search assumed not to trigger; robot moves to ToPoint`, loc);

  const toolVal = arg.tool ? interp.eval(arg.tool, frame) : UNKNOWN;
  const wobjExpr = opt.get("wobj"), wobjVal = wobjExpr && wobjExpr !== true ? interp.eval(wobjExpr, frame) : null;
  const speedVal = arg.speed ? interp.eval(arg.speed, frame) : UNKNOWN;
  const zoneVal = arg.zone ? interp.eval(arg.zone, frame) : null;
  const fail = (msg) => interp.sim.issue("error", `${s.name}: ${msg}; motion skipped`, loc);

  if (hasUnknown(toolVal) || !Array.isArray(toolVal)) return fail(`tool '${exprLabel(arg.tool)}' can't be resolved`);
  if (wobjVal !== null && (hasUnknown(wobjVal) || !Array.isArray(wobjVal))) return fail(`work object '${exprLabel(wobjExpr)}' can't be resolved`);
  if (!Array.isArray(speedVal) || !isNum(speedVal[0])) return fail(`speed '${exprLabel(arg.speed)}' can't be resolved`);

  const speed = fromRapid.speed(speedVal);
  const vOpt = interp.evalOpt(opt, "v", frame), tOpt = interp.evalOpt(opt, "t", frame), zOpt = interp.evalOpt(opt, "z", frame);
  if (isNum(vOpt)) speed.tcp = vOpt;
  if (isNum(tOpt)) speed.time = tOpt;
  const zone = Array.isArray(zoneVal) ? fromRapid.zone(zoneVal) : null;
  if (zone && isNum(zOpt)) zone.radius = zOpt;

  const m = {
    kind, loc, speed, zone,
    tool: fromRapid.tool(toolVal, exprLabel(arg.tool)),
    wobj: wobjVal ? fromRapid.wobj(wobjVal, exprLabel(wobjExpr)) : DEFAULT_WOBJ,
  };
  if (kind === "AbsJ") {
    const jt = interp.eval(arg.joints, frame);
    if (hasUnknown(jt) || !Array.isArray(jt?.[0])) return fail(`joint target '${exprLabel(arg.joints)}' can't be resolved`);
    m.joints = fromRapid.jointtarget(jt); m.label = exprLabel(arg.joints);
    interp.sim.moveAbsJ(m); return;
  }
  const to = interp.eval(arg.to, frame);
  if (hasUnknown(to) || !Array.isArray(to?.[0]) || !Array.isArray(to?.[1])) return fail(`target '${exprLabel(arg.to)}' can't be resolved`);
  m.target = fromRapid.robtarget(to); m.label = exprLabel(arg.to);
  if (kind === "C") {
    const cir = interp.eval(arg.cir, frame);
    if (hasUnknown(cir) || !Array.isArray(cir?.[0])) return fail(`CirPoint '${exprLabel(arg.cir)}' can't be resolved`);
    m.cir = fromRapid.robtarget(cir); m.cirLabel = exprLabel(arg.cir);
    interp.sim.moveC(m);
  } else if (kind === "J") interp.sim.moveJ(m);
  else interp.sim.moveL(m);
}
