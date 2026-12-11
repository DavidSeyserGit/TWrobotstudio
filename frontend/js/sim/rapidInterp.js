/**
 * RAPID interpreter for the offline simulator: executes parsed modules far
 * enough to produce motion segments, events, and diagnostics.
 */

import { parseModule } from "./rapidParser.js";
import { DEFAULT_WOBJ, SimLimitReached, Simulation, fromRapid } from "./planner.js";
import { IRB2400_16 } from "./kinematics.js";
import {
  BUILTINS, EVENT_PROCS, GENERIC_FIELDS, MOTION_ARGS, NOOP_PROCS, SCHEMA, UNKNOWN,
  deepClone, evalBinOp, evalBuiltinFunc, execMotion, exprLabel, hasUnknown, isNum, makeArray, valuesEqual,
} from "./rapidBuiltins.js";

export { UNKNOWN };

class ReturnSignal { constructor(value) { this.value = value; } }
class ExitSignal {}
class MissingSymbol extends Error {}
class StepLimit extends Error {}

export class RapidInterpreter {
  constructor(modules, sim, opts = {}) {
    this.sim = sim;
    this.modules = modules;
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

  loc(frame, line) { return { module: frame.module, line }; }

  initGlobals() {
    let pending = this.modules.flatMap((m) => m.ast.decls.map((d) => ({ d, module: m.name })));
    const declare = ({ d, module }, strict) => {
      const frame = { locals: new Map(), module, strict };
      const dims = d.dims ? d.dims.map((e) => this.eval(e, frame)) : [];
      const value = d.init ? deepClone(this.eval(d.init, frame)) : makeArray(dims, d.type);
      this.globals.set(d.name.toLowerCase(), { name: d.name, type: d.type, value, storage: d.storage, module, line: d.line });
    };
    for (let pass = 0; pass < 8 && pending.length; pass++) {
      const next = [];
      for (const item of pending) {
        try { declare(item, true); }
        catch (err) { if (!(err instanceof MissingSymbol)) throw err; next.push(item); }
      }
      if (next.length === pending.length) break;
      pending = next;
    }
    for (const item of pending) declare(item, false);
  }

  run(procName) {
    const r = this.routines.get(procName.toLowerCase());
    if (!r) { this.sim.issue("error", `Routine '${procName}' not found`, null); return; }
    if (r.params.some((p) => !p.optional)) {
      this.sim.issue("warning", `'${r.name}' has parameters; they are UNKNOWN in this simulation`, { module: r.module, line: r.line });
    }
    try {
      this.callRoutine(r, [], new Map());
    } catch (err) {
      if (err instanceof ExitSignal) return;
      if (err instanceof SimLimitReached || err instanceof StepLimit) { this.sim.issue("warning", err.message, null); return; }
      throw err;
    }
  }

  callRoutine(r, posArgs, optArgs) {
    if (++this.depth > 64) { this.depth--; throw new StepLimit("Call depth above 64 (recursion?) - simulation stopped"); }
    const frame = { locals: new Map(), module: r.module, routine: r };
    let pi = 0;
    for (const p of r.params) {
      const key = p.name.toLowerCase();
      if (p.optional) {
        if (optArgs.has(key)) frame.locals.set(key, { type: p.type, value: optArgs.get(key), storage: "VAR" });
      } else {
        frame.locals.set(key, { type: p.type, value: deepClone(pi < posArgs.length ? posArgs[pi++] : UNKNOWN), storage: "VAR" });
      }
    }
    try { this.execBlock(r.body, frame); return undefined; }
    catch (sig) { if (sig instanceof ReturnSignal) return sig.value; throw sig; }
    finally { this.depth--; }
  }

  execBlock(stmts, frame) { for (const s of stmts) this.exec(s, frame); }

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
      case "assign": this.assign(s.target, this.eval(s.expr, frame), frame, loc); return;
      case "if": {
        for (const b of s.branches) {
          const c = this.eval(b.cond, frame);
          if (c === UNKNOWN) {
            this.warnOnce("info", `IF ${exprLabel(b.cond)} can't be evaluated offline; assuming TRUE`, loc);
            this.execBlock(b.body, frame); return;
          }
          if (c === true) { this.execBlock(b.body, frame); return; }
        }
        this.execBlock(s.elseBody, frame);
        return;
      }
      case "for": {
        const from = this.eval(s.from, frame), to = this.eval(s.to, frame);
        const step = s.step ? this.eval(s.step, frame) : (isNum(from) && isNum(to) && to < from ? -1 : 1);
        const key = s.var.toLowerCase(), saved = frame.locals.get(key);
        if (!isNum(from) || !isNum(to) || !isNum(step) || step === 0) {
          this.warnOnce("info", "FOR bounds can't be evaluated offline; simulating one iteration", loc);
          frame.locals.set(key, { type: "num", value: isNum(from) ? from : 1, storage: "CONST" });
          this.execBlock(s.body, frame);
        } else {
          let count = 0;
          for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
            if (++count > 10000) { this.warnOnce("warning", "FOR loop capped at 10000 iterations", loc); break; }
            frame.locals.set(key, { type: "num", value: i, storage: "CONST" });
            this.execBlock(s.body, frame);
          }
        }
        if (saved) frame.locals.set(key, saved); else frame.locals.delete(key);
        return;
      }
      case "while": {
        for (let count = 0; ;) {
          const c = this.eval(s.cond, frame);
          if (c === UNKNOWN) {
            this.warnOnce("info", `WHILE ${exprLabel(s.cond)} can't be evaluated offline; simulating one iteration`, loc);
            this.execBlock(s.body, frame); return;
          }
          if (c !== true) return;
          if (s.cond.e === "bool") {
            this.warnOnce("info", "WHILE TRUE loop: simulating one iteration", loc);
            this.execBlock(s.body, frame); return;
          }
          if (++count > 1000) { this.warnOnce("warning", "WHILE loop capped at 1000 iterations", loc); return; }
          this.execBlock(s.body, frame);
        }
      }
      case "test": {
        const v = this.eval(s.expr, frame);
        if (v === UNKNOWN) {
          this.warnOnce("info", `TEST ${exprLabel(s.expr)} can't be evaluated offline; using the first CASE`, loc);
          this.execBlock(s.cases[0]?.body || s.def || [], frame); return;
        }
        for (const c of s.cases) {
          if (c.values.some((e) => valuesEqual(this.eval(e, frame), v))) { this.execBlock(c.body, frame); return; }
        }
        if (s.def) this.execBlock(s.def, frame);
        return;
      }
      case "return": throw new ReturnSignal(s.expr ? this.eval(s.expr, frame) : undefined);
      case "exit": this.sim.event("EXIT", loc); throw new ExitSignal();
      case "skip": this.warnOnce("info", `${s.what} is not simulated`, loc); return;
      case "call": this.callProc(s, frame, loc); return;
      default: return;
    }
  }

  splitArgs(args) {
    const pos = [], opt = new Map();
    for (const a of args) {
      if (a.name) opt.set(a.name.toLowerCase(), a.switch ? true : a.expr);
      else pos.push(a.expr);
    }
    return { pos, opt };
  }

  evalOpt(opt, name, frame) {
    const v = opt.get(name);
    return v === undefined ? undefined : v === true ? true : this.eval(v, frame);
  }

  callProc(s, frame, loc) {
    const name = s.name.toLowerCase(), { pos, opt } = this.splitArgs(s.args);
    const user = this.routines.get(name);
    if (user) {
      if (user.kind !== "PROC") this.warnOnce("warning", `${user.kind} '${user.name}' called as a procedure`, loc);
      const optVals = new Map([...opt].map(([k, v]) => [k, v === true ? true : this.eval(v, frame)]));
      this.callRoutine(user, pos.map((e) => this.eval(e, frame)), optVals);
      return;
    }
    if (name in MOTION_ARGS) {
      if (!MOTION_ARGS[name]) { this.warnOnce("info", `${s.name} (external axes) is not simulated`, loc); return; }
      execMotion(this, s, name, pos, opt, frame, loc);
      return;
    }
    switch (name) {
      case "waittime": { const t = this.eval(pos[0], frame); if (isNum(t)) this.sim.wait(t, loc); return; }
      case "confj": this.sim.confJ = !opt.has("off"); return;
      case "confl": this.sim.confL = !opt.has("off"); return;
      case "velset": {
        const ov = this.eval(pos[0], frame), mx = this.eval(pos[1], frame);
        if (isNum(ov) && isNum(mx)) this.sim.setVel(ov, mx);
        return;
      }
      case "incr": case "decr": case "add": case "clear": {
        const cur = this.eval(pos[0], frame);
        let next = UNKNOWN;
        if (name === "clear") next = 0;
        else if (isNum(cur)) {
          const delta = name === "incr" ? 1 : name === "decr" ? -1 : this.eval(pos[1], frame);
          next = isNum(delta) ? cur + delta : UNKNOWN;
        }
        this.assign(pos[0], next, frame, loc);
        return;
      }
      default: break;
    }
    if (EVENT_PROCS.has(name)) {
      const text = `${s.name} ${s.args.map((a) => (a.name ? `\\${a.name}${a.expr ? `:=${exprLabel(a.expr)}` : ""}` : exprLabel(a.expr))).join(", ")}`.trim();
      this.sim.event(text, loc);
      if (name.startsWith("wait") && name !== "waittime") this.warnOnce("info", `${s.name}: condition assumed to be met immediately`, loc);
      return;
    }
    if (!NOOP_PROCS.has(name)) this.warnOnce("info", `Unknown instruction '${s.name}' skipped`, loc);
  }

  lookup(name, frame) {
    const key = name.toLowerCase();
    return frame.locals.get(key) || this.globals.get(key) || BUILTINS.get(key) || null;
  }

  typeOf(e, frame) {
    if (e.e === "id") return this.lookup(e.name, frame)?.type || null;
    if (e.e === "index") return this.typeOf(e.base, frame);
    if (e.e === "comp") { const bt = this.typeOf(e.base, frame); return (bt && SCHEMA[bt]?.[e.field]?.[0]) || GENERIC_FIELDS[e.field]?.[0] || null; }
    if (e.e === "call") {
      const n = e.name.toLowerCase();
      if (["offs", "reltool", "crobt", "calcrobt"].includes(n)) return "robtarget";
      if (["cjointt", "calcjointt"].includes(n)) return "jointtarget";
      if (n === "orientzyx") return "orient";
      if (n === "posemult" || n === "poseinv") return "pose";
    }
    return null;
  }

  fieldIndex(baseExpr, field, frame) {
    const bt = this.typeOf(baseExpr, frame);
    return (bt && SCHEMA[bt]?.[field]?.[1]) ?? GENERIC_FIELDS[field]?.[1];
  }

  assign(target, value, frame, loc) {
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
    if (!path.length) { slot.value = deepClone(value); return; }
    if (!Array.isArray(slot.value)) return;
    let cur = slot.value;
    for (let i = 0; i < path.length; i++) {
      const step = path[i];
      const idx = step.field ? this.fieldIndex(step.base, step.field, frame) : ((n) => (isNum(n) ? n - 1 : undefined))(this.eval(step.idx[0], frame));
      if (idx === undefined || !Array.isArray(cur) || idx < 0 || idx >= cur.length) return;
      if (i === path.length - 1) cur[idx] = deepClone(value);
      else cur = cur[idx];
    }
  }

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
        const v = this.eval(e.base, frame), idx = this.fieldIndex(e.base, e.field, frame);
        return Array.isArray(v) && idx !== undefined ? v[idx] : UNKNOWN;
      }
      case "agg": return e.items.map((it) => this.eval(it, frame));
      case "un": {
        const a = this.eval(e.a, frame);
        if (a === UNKNOWN) return UNKNOWN;
        if (e.op === "NOT") return typeof a === "boolean" ? !a : UNKNOWN;
        return isNum(a) ? -a : (Array.isArray(a) && a.every(isNum) ? a.map((x) => -x) : UNKNOWN);
      }
      case "bin": {
        const a = this.eval(e.a, frame);
        if (e.op === "AND" && a === false) return false;
        if (e.op === "OR" && a === true) return true;
        const b = this.eval(e.b, frame);
        if (e.op === "AND" && b === false) return false;
        if (e.op === "OR" && b === true) return true;
        return a === UNKNOWN || b === UNKNOWN ? UNKNOWN : evalBinOp(e.op, a, b);
      }
      case "call": {
        const name = e.name.toLowerCase(), { pos, opt } = this.splitArgs(e.args);
        const user = this.routines.get(name);
        if (user && user.kind === "FUNC") {
          const optVals = new Map([...opt].map(([k, v]) => [k, v === true ? true : this.eval(v, frame)]));
          const r = this.callRoutine(user, pos.map((x) => this.eval(x, frame)), optVals);
          return r === undefined ? UNKNOWN : r;
        }
        return evalBuiltinFunc(this, name, e, pos, opt, frame);
      }
      default: return UNKNOWN;
    }
  }
}

export function listProcs(source) {
  const { module } = parseModule(source);
  return module ? module.routines.filter((r) => r.kind === "PROC" && !r.params.some((p) => !p.optional)).map((r) => ({ name: r.name, line: r.line, endLine: r.endLine })) : [];
}

export function simulateProgram({ sources, entry, model = IRB2400_16, startJoints = [0, 0, 0, 0, 30, 0], maxMotions }) {
  const sim = new Simulation(model, startJoints, { maxMotions });
  const modules = [];
  for (const src of sources) {
    const { module, errors } = parseModule(src.content || "");
    for (const err of errors) sim.issue("error", `Syntax: ${err.message}`, { module: src.module, line: err.line });
    if (module) modules.push({ name: src.module, ast: module });
  }
  const meta = { wobjs: [...sim.wobjs.values()], constants: {} };
  if (modules.length && entry) {
    const interp = new RapidInterpreter(modules, sim);
    interp.run(entry);
    const wobjMap = new Map([...sim.wobjs.values()].map((w) => [w.name.toLowerCase(), w]));
    for (const [key, g] of interp.globals) {
      if (g.type === "wobjdata" && Array.isArray(g.value) && !hasUnknown(g.value)) wobjMap.set(key, fromRapid.wobj(g.value, g.name || key));
      else if ((typeof g.value === "number" && Number.isFinite(g.value)) || typeof g.value === "boolean") meta.constants[key] = g.value;
    }
    if (!wobjMap.has("wobj0")) wobjMap.set("wobj0", DEFAULT_WOBJ);
    meta.wobjs = [...wobjMap.values()];
  }
  const res = sim.result();
  res.meta = meta;
  return res;
}
