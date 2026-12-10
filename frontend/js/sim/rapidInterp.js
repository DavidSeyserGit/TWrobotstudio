/**
 * RAPID interpreter for the offline simulator.
 *
 * Executes the parsed program far enough to produce the robot's motion:
 * data declarations, routine calls (with parameters), loops, conditions,
 * assignments and the common motion instructions. Anything that depends on
 * the outside world (I/O, operator input) is reported and skipped.
 */

import { parseModule } from "./rapidParser.js";
import { DEFAULT_TOOL, DEFAULT_WOBJ, SimLimitReached, Simulation, fromRapid } from "./planner.js";
import { IRB2400_16, confOf, fk, ik } from "./kinematics.js";
import { X, Y, Z, matFromQ, poseInv, poseMul, qaxis, qmul, qnorm, qrot, vadd, vlen, vsub } from "./math.js";

export const UNKNOWN = Symbol("unknown");

const E9 = 9e9;
const EXTAX = [E9, E9, E9, E9, E9, E9];

class ReturnSignal { constructor(value) { this.value = value; } }
class ExitSignal {}
class MissingSymbol extends Error {}
class StepLimit extends Error {}

function deepClone(v) {
  return Array.isArray(v) ? v.map(deepClone) : v;
}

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
const BUILTINS = buildBuiltins();

/** Record component schema: type -> field -> [fieldType, index]. */
const SCHEMA = {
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
const GENERIC_FIELDS = {};
for (const [type, fields] of Object.entries(SCHEMA)) {
  for (const [f, [ft, idx]] of Object.entries(fields)) {
    if (!(f in GENERIC_FIELDS)) GENERIC_FIELDS[f] = [ft, idx, type];
  }
}

function defaultValue(type) {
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

function makeArray(dims, type) {
  if (!dims.length) return defaultValue(type);
  const [n, ...rest] = dims;
  return Array.from({ length: Math.max(0, n | 0) }, () => makeArray(rest, type));
}

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

function valuesEqual(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => valuesEqual(x, b[i]));
  return a === b;
}

function hasUnknown(v) {
  return v === UNKNOWN || (Array.isArray(v) && v.some(hasUnknown));
}

function exprLabel(e) {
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

const MOTION_ARGS = {
  movej: ["J", ["to", "speed", "zone", "tool"]],
  movel: ["L", ["to", "speed", "zone", "tool"]],
  movec: ["C", ["cir", "to", "speed", "zone", "tool"]],
  moveabsj: ["AbsJ", ["joints", "speed", "zone", "tool"]],
  movejdo: ["J", ["to", "speed", "zone", "tool"]],
  moveldo: ["L", ["to", "speed", "zone", "tool"]],
  movecdo: ["C", ["cir", "to", "speed", "zone", "tool"]],
  movejao: ["J", ["to", "speed", "zone", "tool"]],
  movelao: ["L", ["to", "speed", "zone", "tool"]],
  movejgo: ["J", ["to", "speed", "zone", "tool"]],
  movelgo: ["L", ["to", "speed", "zone", "tool"]],
  movejsync: ["J", ["to", "speed", "zone", "tool"]],
  movelsync: ["L", ["to", "speed", "zone", "tool"]],
  movecsync: ["C", ["cir", "to", "speed", "zone", "tool"]],
  moveextj: null,
  triggj: ["J", ["to", "speed", "trigg", "zone", "tool"]],
  triggl: ["L", ["to", "speed", "trigg", "zone", "tool"]],
  triggc: ["C", ["cir", "to", "speed", "trigg", "zone", "tool"]],
  searchl: ["L", ["signal", "searchpoint", "to", "speed", "tool"]],
  searchc: ["C", ["signal", "searchpoint", "cir", "to", "speed", "tool"]],
};

const EVENT_PROCS = new Set([
  "set", "reset", "setdo", "pulsedo", "setao", "setgo", "invertdo", "waitdi", "waitdo", "waitai", "waitao",
  "waitgi", "waitgo", "waituntil", "tpwrite", "stop", "break", "gripload", "waitsyncTask", "waitload",
]);
const NOOP_PROCS = new Set([
  "singarea", "accset", "pathacclim", "tperase", "stopmove", "startmove", "idelete", "isignaldi", "isignaldo",
  "itimer", "isleep", "iwatch", "ienable", "idisable", "connect", "triggio", "triggequip", "triggint",
  "triggcheckio", "triggdatareset", "worldaccLim", "errwrite", "elogwrite", "tpshow", "load", "unload",
  "waitwobj", "dropwobj", "eoffsoff", "eoffson", "pdispoff", "corrclear", "softact", "softdeact", "motionsup",
]);

/**
 * Interpreter over a set of parsed modules.
 */
export class RapidInterpreter {
  constructor(modules, sim, opts = {}) {
    this.sim = sim;
    this.modules = modules; // [{ name, ast }]
    this.maxSteps = opts.maxSteps ?? 2000000;
    this.steps = 0;
    this.depth = 0;
    this.globals = new Map();
    this.routines = new Map();
    this.warned = new Set();
    for (const m of modules) {
      for (const r of m.ast.routines) {
        const key = r.name.toLowerCase();
        if (!this.routines.has(key)) this.routines.set(key, { ...r, module: m.name });
      }
    }
    this.initGlobals();
  }

  warnOnce(severity, message, loc) {
    const key = `${loc?.module}:${loc?.line}:${message}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.sim.issue(severity, message, loc);
  }

  initGlobals() {
    let pending = [];
    for (const m of this.modules) {
      for (const d of m.ast.decls) pending.push({ d, module: m.name });
    }
    const declare = ({ d, module }, strict) => {
      const frame = { locals: new Map(), module, strict };
      const dims = d.dims ? d.dims.map((e) => this.eval(e, frame)) : [];
      const value = d.init ? deepClone(this.eval(d.init, frame)) : makeArray(dims, d.type);
      this.globals.set(d.name.toLowerCase(), { name: d.name, type: d.type, value, storage: d.storage, module, line: d.line });
    };
    // Declarations may reference each other in any order, so resolve in passes.
    for (let pass = 0; pass < 8 && pending.length; pass++) {
      const next = [];
      for (const item of pending) {
        try {
          declare(item, true);
        } catch (err) {
          if (!(err instanceof MissingSymbol)) throw err;
          next.push(item);
        }
      }
      if (next.length === pending.length) break;
      pending = next;
    }
    for (const item of pending) declare(item, false);
  }

  /** Run `procName` and return when it finishes, exits, or hits a limit. */
  run(procName) {
    const r = this.routines.get(procName.toLowerCase());
    if (!r) {
      this.sim.issue("error", `Routine '${procName}' not found`, null);
      return;
    }
    const required = r.params.filter((p) => !p.optional);
    if (required.length) {
      this.sim.issue("warning", `'${r.name}' has parameters; they are UNKNOWN in this simulation`, { module: r.module, line: r.line });
    }
    try {
      this.callRoutine(r, [], new Map(), null);
    } catch (err) {
      if (err instanceof ExitSignal) return;
      if (err instanceof SimLimitReached || err instanceof StepLimit) {
        this.sim.issue("warning", err.message, null);
        return;
      }
      throw err;
    }
  }

  callRoutine(r, posArgs, optArgs, callerLoc) {
    if (++this.depth > 64) {
      this.depth--;
      throw new StepLimit("Call depth above 64 (recursion?) - simulation stopped");
    }
    const frame = { locals: new Map(), module: r.module, routine: r };
    let pi = 0;
    for (const p of r.params) {
      const key = p.name.toLowerCase();
      if (p.optional) {
        if (optArgs.has(key)) frame.locals.set(key, { type: p.type, value: optArgs.get(key), storage: "VAR" });
      } else {
        const v = pi < posArgs.length ? posArgs[pi++] : UNKNOWN;
        frame.locals.set(key, { type: p.type, value: deepClone(v), storage: "VAR" });
      }
    }
    try {
      this.execBlock(r.body, frame);
      return undefined;
    } catch (sig) {
      if (sig instanceof ReturnSignal) return sig.value;
      throw sig;
    } finally {
      this.depth--;
    }
  }

  execBlock(stmts, frame) {
    for (const s of stmts) this.exec(s, frame);
  }

  loc(frame, line) {
    return { module: frame.module, line };
  }

  exec(s, frame) {
    if (++this.steps > this.maxSteps) throw new StepLimit(`Stopped after ${this.maxSteps} statements (endless loop?)`);
    const loc = this.loc(frame, s.line);
    switch (s.k) {
      case "decl": {
        const dims = s.dims ? s.dims.map((e) => this.eval(e, frame)) : [];
        const value = s.init ? deepClone(this.eval(s.init, frame)) : makeArray(dims, s.type);
        frame.locals.set(s.name.toLowerCase(), { type: s.type, value, storage: s.storage });
        return;
      }
      case "assign":
        this.assign(s.target, this.eval(s.expr, frame), frame, loc);
        return;
      case "if": {
        for (const b of s.branches) {
          const c = this.eval(b.cond, frame);
          if (c === UNKNOWN) {
            this.warnOnce("info", `IF ${exprLabel(b.cond)} can't be evaluated offline; assuming TRUE`, loc);
            this.execBlock(b.body, frame);
            return;
          }
          if (c === true) {
            this.execBlock(b.body, frame);
            return;
          }
        }
        this.execBlock(s.elseBody, frame);
        return;
      }
      case "for": {
        const from = this.eval(s.from, frame);
        const to = this.eval(s.to, frame);
        const step = s.step ? this.eval(s.step, frame) : (isNum(from) && isNum(to) && to < from ? -1 : 1);
        const key = s.var.toLowerCase();
        const saved = frame.locals.get(key);
        if (!isNum(from) || !isNum(to) || !isNum(step) || step === 0) {
          this.warnOnce("info", "FOR bounds can't be evaluated offline; simulating one iteration", loc);
          frame.locals.set(key, { type: "num", value: isNum(from) ? from : 1, storage: "CONST" });
          this.execBlock(s.body, frame);
        } else {
          let count = 0;
          for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
            if (++count > 10000) {
              this.warnOnce("warning", "FOR loop capped at 10000 iterations", loc);
              break;
            }
            frame.locals.set(key, { type: "num", value: i, storage: "CONST" });
            this.execBlock(s.body, frame);
          }
        }
        if (saved) frame.locals.set(key, saved); else frame.locals.delete(key);
        return;
      }
      case "while": {
        let count = 0;
        for (;;) {
          const c = this.eval(s.cond, frame);
          if (c === UNKNOWN) {
            this.warnOnce("info", `WHILE ${exprLabel(s.cond)} can't be evaluated offline; simulating one iteration`, loc);
            this.execBlock(s.body, frame);
            return;
          }
          if (c !== true) return;
          if (s.cond.e === "bool") {
            this.warnOnce("info", "WHILE TRUE loop: simulating one iteration", loc);
            this.execBlock(s.body, frame);
            return;
          }
          if (++count > 1000) {
            this.warnOnce("warning", "WHILE loop capped at 1000 iterations", loc);
            return;
          }
          this.execBlock(s.body, frame);
        }
      }
      case "test": {
        const v = this.eval(s.expr, frame);
        if (v === UNKNOWN) {
          this.warnOnce("info", `TEST ${exprLabel(s.expr)} can't be evaluated offline; using the first CASE`, loc);
          this.execBlock(s.cases[0]?.body || s.def || [], frame);
          return;
        }
        for (const c of s.cases) {
          if (c.values.some((e) => valuesEqual(this.eval(e, frame), v))) {
            this.execBlock(c.body, frame);
            return;
          }
        }
        if (s.def) this.execBlock(s.def, frame);
        return;
      }
      case "return":
        throw new ReturnSignal(s.expr ? this.eval(s.expr, frame) : undefined);
      case "exit":
        this.sim.event("EXIT", loc);
        throw new ExitSignal();
      case "skip":
        this.warnOnce("info", `${s.what} is not simulated`, loc);
        return;
      case "call":
        this.callProc(s, frame, loc);
        return;
      default:
        return;
    }
  }

  splitArgs(args) {
    const pos = [];
    const opt = new Map();
    for (const a of args) {
      if (a.name) opt.set(a.name.toLowerCase(), a.switch ? true : a.expr);
      else pos.push(a.expr);
    }
    return { pos, opt };
  }

  evalOpt(opt, name, frame) {
    const v = opt.get(name);
    if (v === undefined) return undefined;
    return v === true ? true : this.eval(v, frame);
  }

  callProc(s, frame, loc) {
    const name = s.name.toLowerCase();
    const { pos, opt } = this.splitArgs(s.args);
    const user = this.routines.get(name);
    if (user) {
      if (user.kind !== "PROC") {
        this.warnOnce("warning", `${user.kind} '${user.name}' called as a procedure`, loc);
      }
      const posVals = pos.map((e) => this.eval(e, frame));
      const optVals = new Map();
      for (const [k, v] of opt) optVals.set(k, v === true ? true : this.eval(v, frame));
      this.callRoutine(user, posVals, optVals, loc);
      return;
    }

    if (name in MOTION_ARGS) {
      if (!MOTION_ARGS[name]) {
        this.warnOnce("info", `${s.name} (external axes) is not simulated`, loc);
        return;
      }
      this.motion(s, name, pos, opt, frame, loc);
      return;
    }

    switch (name) {
      case "waittime": {
        const t = this.eval(pos[0], frame);
        if (isNum(t)) this.sim.wait(t, loc);
        return;
      }
      case "confj":
      case "confl": {
        const on = !opt.has("off");
        if (name === "confj") this.sim.confJ = on; else this.sim.confL = on;
        return;
      }
      case "velset": {
        const ov = this.eval(pos[0], frame);
        const mx = this.eval(pos[1], frame);
        if (isNum(ov) && isNum(mx)) this.sim.setVel(ov, mx);
        return;
      }
      case "incr":
      case "decr":
      case "add":
      case "clear": {
        const target = pos[0];
        const cur = this.eval(target, frame);
        let next = UNKNOWN;
        if (name === "clear") next = 0;
        else if (isNum(cur)) {
          if (name === "incr") next = cur + 1;
          else if (name === "decr") next = cur - 1;
          else {
            const add = this.eval(pos[1], frame);
            next = isNum(add) ? cur + add : UNKNOWN;
          }
        }
        this.assign(target, next, frame, loc);
        return;
      }
      default:
        break;
    }

    if (EVENT_PROCS.has(name)) {
      const text = `${s.name} ${s.args.map((a) => (a.name ? `\\${a.name}${a.expr ? `:=${exprLabel(a.expr)}` : ""}` : exprLabel(a.expr))).join(", ")}`.trim();
      this.sim.event(text, loc);
      if (name.startsWith("wait") && name !== "waittime") {
        this.warnOnce("info", `${s.name}: condition assumed to be met immediately`, loc);
      }
      return;
    }
    if (NOOP_PROCS.has(name)) return;
    this.warnOnce("info", `Unknown instruction '${s.name}' skipped`, loc);
  }

  motion(s, name, pos, opt, frame, loc) {
    const [kind, layout] = MOTION_ARGS[name];
    const arg = {};
    layout.forEach((role, i) => { arg[role] = pos[i]; });
    if (name.startsWith("search")) {
      this.warnOnce("info", `${s.name}: search assumed not to trigger; robot moves to ToPoint`, loc);
    }

    const toolExpr = arg.tool;
    const toolVal = toolExpr ? this.eval(toolExpr, frame) : UNKNOWN;
    const wobjExpr = opt.get("wobj");
    const wobjVal = wobjExpr && wobjExpr !== true ? this.eval(wobjExpr, frame) : null;
    const speedVal = arg.speed ? this.eval(arg.speed, frame) : UNKNOWN;
    const zoneVal = arg.zone ? this.eval(arg.zone, frame) : null;

    const fail = (msg) => this.sim.issue("error", `${s.name}: ${msg}; motion skipped`, loc);

    if (hasUnknown(toolVal) || !Array.isArray(toolVal)) return fail(`tool '${exprLabel(toolExpr)}' can't be resolved`);
    if (wobjVal !== null && (hasUnknown(wobjVal) || !Array.isArray(wobjVal))) return fail(`work object '${exprLabel(wobjExpr)}' can't be resolved`);
    if (!Array.isArray(speedVal) || !isNum(speedVal[0])) return fail(`speed '${exprLabel(arg.speed)}' can't be resolved`);

    const speed = fromRapid.speed(speedVal);
    const vOpt = this.evalOpt(opt, "v", frame);
    if (isNum(vOpt)) speed.tcp = vOpt;
    const tOpt = this.evalOpt(opt, "t", frame);
    if (isNum(tOpt)) speed.time = tOpt;
    const zone = Array.isArray(zoneVal) ? fromRapid.zone(zoneVal) : null;
    const zOpt = this.evalOpt(opt, "z", frame);
    if (zone && isNum(zOpt)) zone.radius = zOpt;

    const m = {
      kind,
      loc,
      speed,
      zone,
      tool: fromRapid.tool(toolVal, exprLabel(toolExpr)),
      wobj: wobjVal ? fromRapid.wobj(wobjVal, exprLabel(wobjExpr)) : DEFAULT_WOBJ,
    };

    if (kind === "AbsJ") {
      const jt = this.eval(arg.joints, frame);
      if (hasUnknown(jt) || !Array.isArray(jt?.[0])) return fail(`joint target '${exprLabel(arg.joints)}' can't be resolved`);
      m.joints = fromRapid.jointtarget(jt);
      m.label = exprLabel(arg.joints);
      this.sim.moveAbsJ(m);
      return;
    }

    const to = this.eval(arg.to, frame);
    if (hasUnknown(to) || !Array.isArray(to?.[0]) || !Array.isArray(to?.[1])) return fail(`target '${exprLabel(arg.to)}' can't be resolved`);
    m.target = fromRapid.robtarget(to);
    m.label = exprLabel(arg.to);

    if (kind === "C") {
      const cir = this.eval(arg.cir, frame);
      if (hasUnknown(cir) || !Array.isArray(cir?.[0])) return fail(`CirPoint '${exprLabel(arg.cir)}' can't be resolved`);
      m.cir = fromRapid.robtarget(cir);
      m.cirLabel = exprLabel(arg.cir);
      this.sim.moveC(m);
    } else if (kind === "J") {
      this.sim.moveJ(m);
    } else {
      this.sim.moveL(m);
    }
  }

  // ---- variables -----------------------------------------------------------

  lookup(name, frame) {
    const key = name.toLowerCase();
    return frame.locals.get(key) || this.globals.get(key) || BUILTINS.get(key) || null;
  }

  typeOf(e, frame) {
    switch (e.e) {
      case "id": return this.lookup(e.name, frame)?.type || null;
      case "index": return this.typeOf(e.base, frame);
      case "comp": {
        const bt = this.typeOf(e.base, frame);
        const f = bt && SCHEMA[bt]?.[e.field];
        return f ? f[0] : GENERIC_FIELDS[e.field]?.[0] || null;
      }
      case "call": {
        const n = e.name.toLowerCase();
        if (["offs", "reltool", "crobt", "calcrobt"].includes(n)) return "robtarget";
        if (["cjointt", "calcjointt"].includes(n)) return "jointtarget";
        if (["orientzyx"].includes(n)) return "orient";
        if (["posemult", "poseinv"].includes(n)) return "pose";
        return null;
      }
      default: return null;
    }
  }

  fieldIndex(baseExpr, field, frame) {
    const bt = this.typeOf(baseExpr, frame);
    const f = bt && SCHEMA[bt]?.[field];
    if (f) return f[1];
    return GENERIC_FIELDS[field]?.[1];
  }

  assign(target, value, frame, loc) {
    // Flatten target into root id + path.
    const path = [];
    let node = target;
    while (node.e !== "id") {
      if (node.e === "index") path.unshift({ idx: node.idx, base: node.base });
      else if (node.e === "comp") path.unshift({ field: node.field, base: node.base });
      else return;
      node = node.base;
    }
    let slot = this.lookup(node.name, frame);
    if (!slot) {
      this.warnOnce("warning", `Assignment to undeclared '${node.name}'`, loc);
      slot = { type: null, value: UNKNOWN, storage: "VAR" };
      frame.locals.set(node.name.toLowerCase(), slot);
    }
    if (slot.builtin) return;
    if (slot.storage === "CONST") this.warnOnce("warning", `Assignment to CONST '${node.name}'`, loc);
    if (!path.length) {
      slot.value = deepClone(value);
      return;
    }
    if (!Array.isArray(slot.value)) return;
    let container = slot.value;
    for (let i = 0; i < path.length; i++) {
      const step = path[i];
      let idx;
      if (step.field) idx = this.fieldIndex(step.base, step.field, frame);
      else {
        const n = this.eval(step.idx[0], frame);
        idx = isNum(n) ? n - 1 : undefined;
      }
      if (idx === undefined || !Array.isArray(container) || idx < 0 || idx >= container.length) return;
      if (i === path.length - 1) container[idx] = deepClone(value);
      else container = container[idx];
    }
  }

  // ---- expressions ---------------------------------------------------------

  eval(e, frame) {
    if (!e) return UNKNOWN;
    switch (e.e) {
      case "num": case "str": case "bool": return e.v;
      case "id": {
        const slot = this.lookup(e.name, frame);
        if (slot) return slot.value;
        if (frame.strict) throw new MissingSymbol(e.name);
        this.warnOnce("info", `'${e.name}' is not declared in the open modules (treated as unknown)`, this.loc(frame, e.line));
        return UNKNOWN;
      }
      case "index": {
        let v = this.eval(e.base, frame);
        for (const ie of e.idx) {
          const n = this.eval(ie, frame);
          if (!Array.isArray(v) || !isNum(n) || n < 1 || n > v.length) return UNKNOWN;
          v = v[n - 1];
        }
        return v;
      }
      case "comp": {
        const v = this.eval(e.base, frame);
        const idx = this.fieldIndex(e.base, e.field, frame);
        if (!Array.isArray(v) || idx === undefined) return UNKNOWN;
        return v[idx];
      }
      case "agg": return e.items.map((it) => this.eval(it, frame));
      case "un": {
        const a = this.eval(e.a, frame);
        if (a === UNKNOWN) return UNKNOWN;
        if (e.op === "NOT") return typeof a === "boolean" ? !a : UNKNOWN;
        if (isNum(a)) return -a;
        if (Array.isArray(a) && a.every(isNum)) return a.map((x) => -x);
        return UNKNOWN;
      }
      case "bin": return this.evalBin(e, frame);
      case "call": return this.evalCall(e, frame);
      default: return UNKNOWN;
    }
  }

  evalBin(e, frame) {
    const a = this.eval(e.a, frame);
    if (e.op === "AND" && a === false) return false;
    if (e.op === "OR" && a === true) return true;
    const b = this.eval(e.b, frame);
    if (e.op === "AND" && b === false) return false;
    if (e.op === "OR" && b === true) return true;
    if (a === UNKNOWN || b === UNKNOWN) return UNKNOWN;
    const vec = Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3 && a.every(isNum) && b.every(isNum);
    switch (e.op) {
      case "+":
        if (typeof a === "string" && typeof b === "string") return a + b;
        if (vec) return vadd(a, b);
        return isNum(a) && isNum(b) ? a + b : UNKNOWN;
      case "-":
        if (vec) return vsub(a, b);
        return isNum(a) && isNum(b) ? a - b : UNKNOWN;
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

  evalCall(e, frame) {
    const name = e.name.toLowerCase();
    const { pos, opt } = this.splitArgs(e.args);
    const user = this.routines.get(name);
    if (user && user.kind === "FUNC") {
      const posVals = pos.map((x) => this.eval(x, frame));
      const optVals = new Map();
      for (const [k, v] of opt) optVals.set(k, v === true ? true : this.eval(v, frame));
      const r = this.callRoutine(user, posVals, optVals, this.loc(frame, e.line));
      return r === undefined ? UNKNOWN : r;
    }
    const P = (i) => this.eval(pos[i], frame);
    const O = (n) => this.evalOpt(opt, n, frame);
    const nums = (...xs) => xs.every(isNum);
    const deg = Math.PI / 180;

    switch (name) {
      case "offs": {
        const p = P(0); const x = P(1); const y = P(2); const z = P(3);
        if (!Array.isArray(p) || !Array.isArray(p[0]) || !nums(x, y, z)) return UNKNOWN;
        const r = deepClone(p);
        r[0] = [p[0][0] + x, p[0][1] + y, p[0][2] + z];
        return r;
      }
      case "reltool": {
        const p = P(0); const x = P(1); const y = P(2); const z = P(3);
        if (!Array.isArray(p) || !Array.isArray(p[0]) || !nums(x, y, z)) return UNKNOWN;
        const q = qnorm(p[1]);
        const r = deepClone(p);
        r[0] = vadd(p[0], qrot(q, [x, y, z]));
        let rot = q;
        const rx = O("rx"); const ry = O("ry"); const rz = O("rz");
        if (isNum(rx)) rot = qmul(rot, qaxis(X, rx * deg));
        if (isNum(ry)) rot = qmul(rot, qaxis(Y, ry * deg));
        if (isNum(rz)) rot = qmul(rot, qaxis(Z, rz * deg));
        r[1] = qnorm(rot);
        return r;
      }
      case "crobt": {
        const toolV = O("tool");
        const wobjV = O("wobj");
        const tool = Array.isArray(toolV) ? fromRapid.tool(toolV) : this.sim.lastTool;
        const wobj = Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : this.sim.lastWobj;
        const t = this.sim.currentTarget(tool, wobj);
        return [t.p, t.q, t.conf, EXTAX.slice()];
      }
      case "cjointt": return [this.sim.joints.slice(), EXTAX.slice()];
      case "calcrobt": {
        const jt = P(0); const toolV = P(1); const wobjV = O("wobj");
        if (!Array.isArray(jt?.[0]) || !Array.isArray(toolV)) return UNKNOWN;
        const tool = fromRapid.tool(toolV);
        const wobj = Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : DEFAULT_WOBJ;
        const j = jt[0].slice(0, 6);
        const local = poseMul(poseInv(wobj.frame), poseMul(fk(this.sim.model, j), tool.tframe));
        return [local.p, local.q, confOf(this.sim.model, j), EXTAX.slice()];
      }
      case "calcjointt": {
        const rt = P(0); const toolV = P(1); const wobjV = O("wobj");
        if (!Array.isArray(rt?.[0]) || !Array.isArray(toolV)) return UNKNOWN;
        const tool = fromRapid.tool(toolV);
        const wobj = Array.isArray(wobjV) ? fromRapid.wobj(wobjV) : DEFAULT_WOBJ;
        const t = fromRapid.robtarget(rt);
        const tool0 = poseMul(poseMul(wobj.frame, { p: t.p, q: t.q }), poseInv(tool.tframe));
        const s = ik(this.sim.model, tool0, { conf: t.conf, seed: this.sim.joints });
        return s ? [s.joints, EXTAX.slice()] : UNKNOWN;
      }
      case "orientzyx": {
        const z = P(0); const y = P(1); const x = P(2);
        if (!nums(x, y, z)) return UNKNOWN;
        return qnorm(qmul(qmul(qaxis(Z, z * deg), qaxis(Y, y * deg)), qaxis(X, x * deg)));
      }
      case "eulerzyx": {
        const q = P(0);
        if (!Array.isArray(q) || q.length !== 4) return UNKNOWN;
        const m = matFromQ(q);
        if (opt.has("x")) return Math.atan2(m[2][1], m[2][2]) / deg;
        if (opt.has("y")) return Math.asin(Math.max(-1, Math.min(1, -m[2][0]))) / deg;
        return Math.atan2(m[1][0], m[0][0]) / deg;
      }
      case "norient": {
        const q = P(0);
        return Array.isArray(q) && q.length === 4 ? qnorm(q) : UNKNOWN;
      }
      case "posemult": {
        const a = P(0); const b = P(1);
        if (!Array.isArray(a?.[0]) || !Array.isArray(b?.[0])) return UNKNOWN;
        const r = poseMul(fromRapid.pose(a), fromRapid.pose(b));
        return [r.p, r.q];
      }
      case "poseinv": {
        const a = P(0);
        if (!Array.isArray(a?.[0])) return UNKNOWN;
        const r = poseInv(fromRapid.pose(a));
        return [r.p, r.q];
      }
      case "posevect": {
        const a = P(0); const v = P(1);
        if (!Array.isArray(a?.[0]) || !Array.isArray(v)) return UNKNOWN;
        const pp = fromRapid.pose(a);
        return vadd(pp.p, qrot(pp.q, v));
      }
      case "distance": {
        const a = P(0); const b = P(1);
        return Array.isArray(a) && Array.isArray(b) ? vlen(vsub(a, b)) : UNKNOWN;
      }
      case "abs": { const x = P(0); return isNum(x) ? Math.abs(x) : UNKNOWN; }
      case "sqrt": { const x = P(0); return isNum(x) && x >= 0 ? Math.sqrt(x) : UNKNOWN; }
      case "sin": { const x = P(0); return isNum(x) ? Math.sin(x * deg) : UNKNOWN; }
      case "cos": { const x = P(0); return isNum(x) ? Math.cos(x * deg) : UNKNOWN; }
      case "tan": { const x = P(0); return isNum(x) ? Math.tan(x * deg) : UNKNOWN; }
      case "asin": { const x = P(0); return isNum(x) ? Math.asin(x) / deg : UNKNOWN; }
      case "acos": { const x = P(0); return isNum(x) ? Math.acos(x) / deg : UNKNOWN; }
      case "atan": { const x = P(0); return isNum(x) ? Math.atan(x) / deg : UNKNOWN; }
      case "atan2": { const y = P(0); const x = P(1); return nums(x, y) ? Math.atan2(y, x) / deg : UNKNOWN; }
      case "pow": { const b = P(0); const x = P(1); return nums(b, x) ? Math.pow(b, x) : UNKNOWN; }
      case "exp": { const x = P(0); return isNum(x) ? Math.exp(x) : UNKNOWN; }
      case "round":
      case "trunc": {
        const x = P(0);
        const dec = O("dec");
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
      case "numtostr": {
        const x = P(0); const d = P(1);
        return nums(x, d) ? x.toFixed(d) : UNKNOWN;
      }
      case "strlen": { const s = P(0); return typeof s === "string" ? s.length : UNKNOWN; }
      case "present": {
        const a = pos[0];
        return a?.e === "id" ? frame.locals.has(a.name.toLowerCase()) : UNKNOWN;
      }
      default:
        this.warnOnce("info", `Function '${e.name}' is not simulated (value unknown)`, this.loc(frame, e.line));
        return UNKNOWN;
    }
  }
}

/** List PROCs without required parameters in a module source (for the UI). */
export function listProcs(source) {
  const { module } = parseModule(source);
  if (!module) return [];
  return module.routines
    .filter((r) => r.kind === "PROC" && !r.params.some((p) => !p.optional))
    .map((r) => ({ name: r.name, line: r.line, endLine: r.endLine }));
}

/**
 * Parse and simulate a program.
 *
 * sources: [{ module, content }] - the module names are used in issue locations.
 * entry:   PROC name to run.
 */
export function simulateProgram({ sources, entry, model = IRB2400_16, startJoints = [0, 0, 0, 0, 30, 0], maxMotions }) {
  const sim = new Simulation(model, startJoints, { maxMotions });
  const modules = [];
  for (const src of sources) {
    const { module, errors } = parseModule(src.content || "");
    for (const err of errors) sim.issue("error", `Syntax: ${err.message}`, { module: src.module, line: err.line });
    if (module) modules.push({ name: src.module, ast: module });
  }
  let meta = { wobjs: [...sim.wobjs.values()], constants: {} };
  if (modules.length && entry) {
    const interp = new RapidInterpreter(modules, sim);
    interp.run(entry);
    const wobjMap = new Map();
    for (const w of sim.wobjs.values()) wobjMap.set(w.name.toLowerCase(), w);
    for (const [key, g] of interp.globals) {
      if (g.type === "wobjdata" && Array.isArray(g.value) && !hasUnknown(g.value)) {
        wobjMap.set(key, fromRapid.wobj(g.value, g.name || key));
      } else if ((typeof g.value === "number" && Number.isFinite(g.value)) || typeof g.value === "boolean") {
        meta.constants[key] = g.value;
      }
    }
    if (!wobjMap.has("wobj0")) wobjMap.set("wobj0", DEFAULT_WOBJ);
    meta.wobjs = [...wobjMap.values()];
  }
  const res = sim.result();
  res.meta = meta;
  return res;
}
