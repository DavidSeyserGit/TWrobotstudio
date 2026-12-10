/**
 * Tolerant RAPID parser for the offline simulator.
 *
 * It understands enough of the language to follow program flow: module data
 * declarations, PROC/FUNC/TRAP routines, IF/FOR/WHILE/TEST, assignments,
 * procedure calls with RAPID's `\Opt:=value` arguments, and expressions.
 * Parse errors are collected per statement so one bad line does not stop the
 * rest of the module from simulating.
 */

const PUNCT = [":=", "<=", ">=", "<>", "+", "-", "*", "/", "<", ">", "=", "(", ")", "[", "]", "{", "}", ",", ";", ":", ".", "\\", "%", "|"];

export class RapidSyntaxError extends Error {
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

export function tokenize(src) {
  const toks = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "!") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < n) {
        if (src[j] === '"' && src[j + 1] === '"') { s += '"'; j += 2; continue; }
        if (src[j] === '"' || src[j] === "\n") break;
        s += src[j++];
      }
      toks.push({ t: "str", v: s, line });
      i = j + 1;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i, i + 40));
    if (num && /[\d.]/.test(c)) {
      toks.push({ t: "num", v: parseFloat(num[0]), line });
      i += num[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j++;
      const raw = src.slice(i, j);
      toks.push({ t: "id", v: raw, u: raw.toUpperCase(), line });
      i = j;
      continue;
    }
    const p = PUNCT.find((op) => src.startsWith(op, i));
    if (p) {
      toks.push({ t: "p", v: p, line });
      i += p.length;
      continue;
    }
    // Unknown character: skip it but keep going.
    i++;
  }
  toks.push({ t: "eof", v: "", line });
  return toks;
}

const STORAGE = new Set(["VAR", "PERS", "CONST"]);
const BLOCK_END = new Set([
  "ENDPROC", "ENDFUNC", "ENDTRAP", "ENDIF", "ELSE", "ELSEIF", "ENDFOR", "ENDWHILE",
  "ENDTEST", "CASE", "DEFAULT", "ERROR", "UNDO", "BACKWARD", "ENDMODULE",
]);

class Parser {
  constructor(toks, errors) {
    this.toks = toks;
    this.i = 0;
    this.errors = errors;
  }

  get tok() { return this.toks[this.i]; }
  peek(k = 1) { return this.toks[Math.min(this.i + k, this.toks.length - 1)]; }
  next() { return this.toks[this.i++]; }
  isKw(u, tok = this.tok) { return tok.t === "id" && tok.u === u; }
  isP(v, tok = this.tok) { return tok.t === "p" && tok.v === v; }

  expectP(v) {
    if (!this.isP(v)) throw new RapidSyntaxError(`expected '${v}' but found '${this.tok.v || this.tok.t}'`, this.tok.line);
    return this.next();
  }

  expectKw(u) {
    if (!this.isKw(u)) throw new RapidSyntaxError(`expected ${u} but found '${this.tok.v || this.tok.t}'`, this.tok.line);
    return this.next();
  }

  expectId() {
    if (this.tok.t !== "id") throw new RapidSyntaxError(`expected identifier but found '${this.tok.v || this.tok.t}'`, this.tok.line);
    return this.next();
  }

  /** Skip to just after the next ';' (error recovery). */
  recover() {
    while (this.tok.t !== "eof" && !this.isP(";")) {
      if (this.tok.t === "id" && BLOCK_END.has(this.tok.u)) return;
      this.i++;
    }
    if (this.isP(";")) this.i++;
  }

  error(err) {
    this.errors.push({ message: err.message, line: err.line ?? this.tok.line });
  }

  parseModule() {
    while (this.tok.t !== "eof" && !this.isKw("MODULE")) this.i++;
    if (this.tok.t === "eof") throw new RapidSyntaxError("no MODULE found", 1);
    const line = this.next().line;
    const name = this.expectId().v;
    if (this.isP("(")) {
      while (!this.isP(")") && this.tok.t !== "eof") this.i++;
      this.next();
    }
    const mod = { name, line, decls: [], routines: [] };
    while (this.tok.t !== "eof" && !this.isKw("ENDMODULE")) {
      const start = this.i;
      try {
        this.parseModuleItem(mod);
      } catch (err) {
        if (!(err instanceof RapidSyntaxError)) throw err;
        this.error(err);
        if (this.i === start) this.i++;
        this.recover();
      }
    }
    return mod;
  }

  parseModuleItem(mod) {
    if (this.isKw("LOCAL") || this.isKw("TASK")) this.next();
    const tok = this.tok;
    if (tok.t === "id" && STORAGE.has(tok.u)) {
      mod.decls.push(this.parseDecl());
    } else if (this.isKw("PROC") || this.isKw("TRAP")) {
      mod.routines.push(this.parseRoutine(tok.u));
    } else if (this.isKw("FUNC")) {
      mod.routines.push(this.parseRoutine("FUNC"));
    } else if (this.isKw("RECORD")) {
      while (!this.isKw("ENDRECORD") && this.tok.t !== "eof") this.i++;
      this.next();
    } else if (this.isKw("ALIAS")) {
      this.recover();
    } else {
      throw new RapidSyntaxError(`unexpected '${tok.v}' at module level`, tok.line);
    }
  }

  parseDecl() {
    const storage = this.next().u;
    const typeTok = this.expectId();
    const nameTok = this.expectId();
    const decl = {
      k: "decl", storage, type: typeTok.v.toLowerCase(), name: nameTok.v, line: nameTok.line, dims: null, init: null,
    };
    if (this.isP("{")) {
      this.next();
      decl.dims = [this.parseExpr()];
      while (this.isP(",")) { this.next(); decl.dims.push(this.parseExpr()); }
      this.expectP("}");
    }
    if (this.isP(":=")) {
      this.next();
      decl.init = this.parseExpr();
    }
    this.expectP(";");
    return decl;
  }

  parseRoutine(kind) {
    const line = this.next().line;
    let retType = null;
    if (kind === "FUNC") retType = this.expectId().v.toLowerCase();
    const name = this.expectId().v;
    const params = [];
    if (this.isP("(")) {
      this.next();
      while (!this.isP(")") && this.tok.t !== "eof") {
        let optional = false;
        if (this.isP("\\")) { optional = true; this.next(); }
        let mode = null;
        if (this.tok.t === "id" && ["VAR", "PERS", "INOUT"].includes(this.tok.u)) mode = this.next().u;
        const type = this.expectId().v.toLowerCase();
        const pname = this.expectId().v;
        if (this.isP("{")) { while (!this.isP("}")) this.next(); this.next(); }
        params.push({ name: pname, type, optional, mode });
        // Mutually exclusive optional params: \a | b
        if (this.isP("|")) { this.next(); continue; }
        if (this.isP(",")) this.next();
        else if (!this.isP(")") && !this.isP("\\")) {
          throw new RapidSyntaxError(`bad parameter list near '${this.tok.v}'`, this.tok.line);
        }
      }
      this.expectP(")");
    }
    const endKw = kind === "PROC" ? "ENDPROC" : kind === "FUNC" ? "ENDFUNC" : "ENDTRAP";
    const body = this.parseBlock([endKw, "ERROR", "UNDO", "BACKWARD"]);
    while (!this.isKw(endKw) && this.tok.t !== "eof") {
      // Skip ERROR / UNDO / BACKWARD handlers.
      this.next();
      this.parseBlock([endKw, "ERROR", "UNDO", "BACKWARD"]);
    }
    const endLine = this.tok.line;
    this.expectKw(endKw);
    return { kind, name, retType, params, body, line, endLine };
  }

  parseBlock(terminators) {
    const stmts = [];
    while (this.tok.t !== "eof" && !(this.tok.t === "id" && terminators.includes(this.tok.u))) {
      if (this.isKw("ENDMODULE")) break;
      const start = this.i;
      try {
        const s = this.parseStatement();
        if (s) stmts.push(s);
      } catch (err) {
        if (!(err instanceof RapidSyntaxError)) throw err;
        this.error(err);
        if (this.i === start) this.i++;
        this.recover();
      }
    }
    return stmts;
  }

  parseStatement() {
    const tok = this.tok;
    const line = tok.line;
    if (this.isP(";")) { this.next(); return null; }
    if (tok.t === "id") {
      // label:
      if (this.isP(":", this.peek()) && !this.isP(":=", this.peek())) {
        this.next(); this.next();
        return null;
      }
      switch (tok.u) {
        case "VAR": case "PERS": case "CONST": return this.parseDecl();
        case "LOCAL": this.next(); return this.parseDecl();
        case "IF": return this.parseIf();
        case "FOR": return this.parseFor();
        case "WHILE": return this.parseWhile();
        case "TEST": return this.parseTest();
        case "RETURN": {
          this.next();
          const expr = this.isP(";") ? null : this.parseExpr();
          this.expectP(";");
          return { k: "return", expr, line };
        }
        case "EXIT": this.next(); this.expectP(";"); return { k: "exit", line };
        case "RAISE": case "RETRY": case "TRYNEXT": case "GOTO": case "CONNECT":
          this.recover();
          return { k: "skip", what: tok.u, line };
        default: break;
      }
      // Assignment or procedure call.
      const save = this.i;
      const target = this.parseLValue();
      if (this.isP(":=")) {
        this.next();
        const expr = this.parseExpr();
        this.expectP(";");
        return { k: "assign", target, expr, line };
      }
      this.i = save;
      const name = this.next().v;
      const args = this.parseArgs([";"]);
      this.expectP(";");
      return { k: "call", name, args, line };
    }
    if (this.isP("%")) {
      this.recover();
      return { k: "skip", what: "late binding call", line };
    }
    throw new RapidSyntaxError(`unexpected '${tok.v || tok.t}'`, line);
  }

  parseLValue() {
    const tok = this.expectId();
    let node = { e: "id", name: tok.v, line: tok.line };
    for (;;) {
      if (this.isP("{")) {
        this.next();
        const idx = [this.parseExpr()];
        while (this.isP(",")) { this.next(); idx.push(this.parseExpr()); }
        this.expectP("}");
        node = { e: "index", base: node, idx };
      } else if (this.isP(".") && this.peek().t === "id") {
        this.next();
        node = { e: "comp", base: node, field: this.next().v.toLowerCase() };
      } else {
        return node;
      }
    }
  }

  /** RAPID argument list: `a, b\Opt:=c, d\Switch` (commas optional before '\'). */
  parseArgs(enders) {
    const args = [];
    const atEnd = () => this.tok.t === "eof" || (this.tok.t === "p" && enders.includes(this.tok.v));
    if (atEnd()) return args;
    for (;;) {
      if (this.isP("\\")) {
        this.next();
        const name = this.expectId().v;
        if (this.isP(":=")) {
          this.next();
          args.push({ name, expr: this.parseExpr() });
        } else {
          args.push({ name, switch: true });
        }
      } else {
        args.push({ expr: this.parseExpr() });
      }
      if (this.isP(",")) { this.next(); continue; }
      if (this.isP("\\")) continue;
      if (atEnd()) return args;
      throw new RapidSyntaxError(`unexpected '${this.tok.v || this.tok.t}' in argument list`, this.tok.line);
    }
  }

  parseIf() {
    const line = this.next().line;
    const cond = this.parseExpr();
    if (!this.isKw("THEN")) {
      // Compact IF: IF cond statement;
      const stmt = this.parseStatement();
      return { k: "if", branches: [{ cond, body: stmt ? [stmt] : [] }], elseBody: [], line };
    }
    this.next();
    const branches = [{ cond, body: this.parseBlock(["ELSEIF", "ELSE", "ENDIF"]) }];
    let elseBody = [];
    for (;;) {
      if (this.isKw("ELSEIF")) {
        this.next();
        const c = this.parseExpr();
        this.expectKw("THEN");
        branches.push({ cond: c, body: this.parseBlock(["ELSEIF", "ELSE", "ENDIF"]) });
      } else if (this.isKw("ELSE")) {
        this.next();
        elseBody = this.parseBlock(["ENDIF"]);
      } else {
        break;
      }
    }
    this.expectKw("ENDIF");
    return { k: "if", branches, elseBody, line };
  }

  parseFor() {
    const line = this.next().line;
    const v = this.expectId().v;
    this.expectKw("FROM");
    const from = this.parseExpr();
    this.expectKw("TO");
    const to = this.parseExpr();
    let step = null;
    if (this.isKw("STEP")) { this.next(); step = this.parseExpr(); }
    this.expectKw("DO");
    const body = this.parseBlock(["ENDFOR"]);
    this.expectKw("ENDFOR");
    return { k: "for", var: v, from, to, step, body, line };
  }

  parseWhile() {
    const line = this.next().line;
    const cond = this.parseExpr();
    this.expectKw("DO");
    const body = this.parseBlock(["ENDWHILE"]);
    this.expectKw("ENDWHILE");
    return { k: "while", cond, body, line };
  }

  parseTest() {
    const line = this.next().line;
    const expr = this.parseExpr();
    const cases = [];
    let def = null;
    while (this.isKw("CASE") || this.isKw("DEFAULT")) {
      if (this.isKw("CASE")) {
        this.next();
        const values = [this.parseExpr()];
        while (this.isP(",")) { this.next(); values.push(this.parseExpr()); }
        this.expectP(":");
        cases.push({ values, body: this.parseBlock(["CASE", "DEFAULT", "ENDTEST"]) });
      } else {
        this.next();
        this.expectP(":");
        def = this.parseBlock(["CASE", "DEFAULT", "ENDTEST"]);
      }
    }
    this.expectKw("ENDTEST");
    return { k: "test", expr, cases, def, line };
  }

  // ---- expressions -------------------------------------------------------

  parseExpr() { return this.parseOr(); }

  parseOr() {
    let a = this.parseAnd();
    while (this.isKw("OR") || this.isKw("XOR")) {
      const op = this.next().u;
      a = { e: "bin", op, a, b: this.parseAnd() };
    }
    return a;
  }

  parseAnd() {
    let a = this.parseNot();
    while (this.isKw("AND")) {
      this.next();
      a = { e: "bin", op: "AND", a, b: this.parseNot() };
    }
    return a;
  }

  parseNot() {
    if (this.isKw("NOT")) {
      this.next();
      return { e: "un", op: "NOT", a: this.parseNot() };
    }
    return this.parseCmp();
  }

  parseCmp() {
    let a = this.parseAdd();
    while (this.tok.t === "p" && ["<", ">", "=", "<=", ">=", "<>"].includes(this.tok.v)) {
      const op = this.next().v;
      a = { e: "bin", op, a, b: this.parseAdd() };
    }
    return a;
  }

  parseAdd() {
    let a = this.parseMul();
    while (this.isP("+") || this.isP("-")) {
      const op = this.next().v;
      a = { e: "bin", op, a, b: this.parseMul() };
    }
    return a;
  }

  parseMul() {
    let a = this.parseUnary();
    while (this.isP("*") || this.isP("/") || this.isKw("DIV") || this.isKw("MOD")) {
      const t = this.next();
      a = { e: "bin", op: t.t === "id" ? t.u : t.v, a, b: this.parseUnary() };
    }
    return a;
  }

  parseUnary() {
    if (this.isP("-")) { this.next(); return { e: "un", op: "-", a: this.parseUnary() }; }
    if (this.isP("+")) { this.next(); return this.parseUnary(); }
    return this.parsePostfix(this.parsePrimary());
  }

  parsePostfix(node) {
    for (;;) {
      if (this.isP("{")) {
        this.next();
        const idx = [this.parseExpr()];
        while (this.isP(",")) { this.next(); idx.push(this.parseExpr()); }
        this.expectP("}");
        node = { e: "index", base: node, idx };
      } else if (this.isP(".") && this.peek().t === "id") {
        this.next();
        node = { e: "comp", base: node, field: this.next().v.toLowerCase() };
      } else {
        return node;
      }
    }
  }

  parsePrimary() {
    const tok = this.tok;
    if (tok.t === "num") { this.next(); return { e: "num", v: tok.v }; }
    if (tok.t === "str") { this.next(); return { e: "str", v: tok.v }; }
    if (this.isP("(")) {
      this.next();
      const e = this.parseExpr();
      this.expectP(")");
      return e;
    }
    if (this.isP("[")) {
      this.next();
      const items = [];
      if (!this.isP("]")) {
        items.push(this.parseExpr());
        while (this.isP(",")) { this.next(); items.push(this.parseExpr()); }
      }
      this.expectP("]");
      return { e: "agg", items };
    }
    if (tok.t === "id") {
      this.next();
      if (tok.u === "TRUE") return { e: "bool", v: true };
      if (tok.u === "FALSE") return { e: "bool", v: false };
      if (this.isP("(")) {
        this.next();
        const args = this.parseArgs([")"]);
        this.expectP(")");
        return { e: "call", name: tok.v, args, line: tok.line };
      }
      return { e: "id", name: tok.v, line: tok.line };
    }
    throw new RapidSyntaxError(`unexpected '${tok.v || tok.t}' in expression`, tok.line);
  }
}

/**
 * Parse one module's source.
 * Returns { module, errors } where module may be null if no MODULE was found.
 */
export function parseModule(source) {
  const errors = [];
  const p = new Parser(tokenize(source), errors);
  let module = null;
  try {
    module = p.parseModule();
  } catch (err) {
    if (!(err instanceof RapidSyntaxError)) throw err;
    errors.push({ message: err.message, line: err.line });
  }
  return { module, errors };
}
