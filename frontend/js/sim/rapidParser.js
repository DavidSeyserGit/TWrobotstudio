/**
 * Tolerant RAPID statement & module parser for the offline simulator.
 * Collects parse errors per statement so one bad line doesn't stop simulation.
 */

import { RapidSyntaxError, parseExpr, parsePostfix, tokenize } from "./rapidExpr.js";

export { RapidSyntaxError, tokenize };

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

  recover() {
    while (this.tok.t !== "eof" && !this.isP(";")) {
      if (this.tok.t === "id" && BLOCK_END.has(this.tok.u)) return;
      this.i++;
    }
    if (this.isP(";")) this.i++;
  }

  error(err) { this.errors.push({ message: err.message, line: err.line ?? this.tok.line }); }
  expr() { return parseExpr(this); }

  parseModule() {
    while (this.tok.t !== "eof" && !this.isKw("MODULE")) this.i++;
    if (this.tok.t === "eof") throw new RapidSyntaxError("no MODULE found", 1);
    const line = this.next().line;
    const name = this.expectId().v;
    if (this.isP("(")) { while (!this.isP(")") && this.tok.t !== "eof") this.i++; this.next(); }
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
    if (tok.t === "id" && STORAGE.has(tok.u)) mod.decls.push(this.parseDecl());
    else if (this.isKw("PROC") || this.isKw("TRAP") || this.isKw("FUNC")) mod.routines.push(this.parseRoutine(tok.u));
    else if (this.isKw("RECORD")) { while (!this.isKw("ENDRECORD") && this.tok.t !== "eof") this.i++; this.next(); }
    else if (this.isKw("ALIAS")) this.recover();
    else throw new RapidSyntaxError(`unexpected '${tok.v}' at module level`, tok.line);
  }

  parseDecl() {
    const storage = this.next().u, typeTok = this.expectId(), nameTok = this.expectId();
    const decl = { k: "decl", storage, type: typeTok.v.toLowerCase(), name: nameTok.v, line: nameTok.line, dims: null, init: null };
    if (this.isP("{")) {
      this.next();
      decl.dims = [this.expr()];
      while (this.isP(",")) { this.next(); decl.dims.push(this.expr()); }
      this.expectP("}");
    }
    if (this.isP(":=")) { this.next(); decl.init = this.expr(); }
    this.expectP(";");
    return decl;
  }

  parseRoutine(kind) {
    const line = this.next().line;
    const retType = kind === "FUNC" ? this.expectId().v.toLowerCase() : null;
    const name = this.expectId().v, params = [];
    if (this.isP("(")) {
      this.next();
      while (!this.isP(")") && this.tok.t !== "eof") {
        const optional = this.isP("\\") ? (this.next(), true) : false;
        const mode = (this.tok.t === "id" && ["VAR", "PERS", "INOUT"].includes(this.tok.u)) ? this.next().u : null;
        const type = this.expectId().v.toLowerCase(), pname = this.expectId().v;
        if (this.isP("{")) { while (!this.isP("}")) this.next(); this.next(); }
        params.push({ name: pname, type, optional, mode });
        if (this.isP("|") || this.isP(",")) { this.next(); continue; }
        if (!this.isP(")") && !this.isP("\\")) throw new RapidSyntaxError(`bad parameter list near '${this.tok.v}'`, this.tok.line);
      }
      this.expectP(")");
    }
    const endKw = kind === "PROC" ? "ENDPROC" : kind === "FUNC" ? "ENDFUNC" : "ENDTRAP";
    const body = this.parseBlock([endKw, "ERROR", "UNDO", "BACKWARD"]);
    while (!this.isKw(endKw) && this.tok.t !== "eof") { this.next(); this.parseBlock([endKw, "ERROR", "UNDO", "BACKWARD"]); }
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
    const tok = this.tok, line = tok.line;
    if (this.isP(";")) { this.next(); return null; }
    if (tok.t === "id") {
      if (this.isP(":", this.peek()) && !this.isP(":=", this.peek())) { this.next(); this.next(); return null; }
      switch (tok.u) {
        case "VAR": case "PERS": case "CONST": return this.parseDecl();
        case "LOCAL": this.next(); return this.parseDecl();
        case "IF": return this.parseIf();
        case "FOR": return this.parseFor();
        case "WHILE": return this.parseWhile();
        case "TEST": return this.parseTest();
        case "RETURN": {
          this.next();
          const expr = this.isP(";") ? null : this.expr();
          this.expectP(";");
          return { k: "return", expr, line };
        }
        case "EXIT": this.next(); this.expectP(";"); return { k: "exit", line };
        case "RAISE": case "RETRY": case "TRYNEXT": case "GOTO": case "CONNECT":
          this.recover(); return { k: "skip", what: tok.u, line };
        default: break;
      }
      const save = this.i;
      const idTok = this.expectId();
      const target = parsePostfix(this, { e: "id", name: idTok.v, line: idTok.line });
      if (this.isP(":=")) {
        this.next();
        const expr = this.expr();
        this.expectP(";");
        return { k: "assign", target, expr, line };
      }
      this.i = save;
      const name = this.next().v;
      const args = this.parseArgs([";"]);
      this.expectP(";");
      return { k: "call", name, args, line };
    }
    if (this.isP("%")) { this.recover(); return { k: "skip", what: "late binding call", line }; }
    throw new RapidSyntaxError(`unexpected '${tok.v || tok.t}'`, line);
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
        if (this.isP(":=")) { this.next(); args.push({ name, expr: this.expr() }); }
        else args.push({ name, switch: true });
      } else {
        args.push({ expr: this.expr() });
      }
      if (this.isP(",")) { this.next(); continue; }
      if (this.isP("\\")) continue;
      if (atEnd()) return args;
      throw new RapidSyntaxError(`unexpected '${this.tok.v || this.tok.t}' in argument list`, this.tok.line);
    }
  }

  parseIf() {
    const line = this.next().line, cond = this.expr();
    if (!this.isKw("THEN")) {
      const stmt = this.parseStatement();
      return { k: "if", branches: [{ cond, body: stmt ? [stmt] : [] }], elseBody: [], line };
    }
    this.next();
    const branches = [{ cond, body: this.parseBlock(["ELSEIF", "ELSE", "ENDIF"]) }];
    let elseBody = [];
    while (this.isKw("ELSEIF") || this.isKw("ELSE")) {
      if (this.isKw("ELSEIF")) {
        this.next();
        const c = this.expr();
        this.expectKw("THEN");
        branches.push({ cond: c, body: this.parseBlock(["ELSEIF", "ELSE", "ENDIF"]) });
      } else {
        this.next();
        elseBody = this.parseBlock(["ENDIF"]);
      }
    }
    this.expectKw("ENDIF");
    return { k: "if", branches, elseBody, line };
  }

  parseFor() {
    const line = this.next().line, v = this.expectId().v;
    this.expectKw("FROM"); const from = this.expr();
    this.expectKw("TO"); const to = this.expr();
    const step = this.isKw("STEP") ? (this.next(), this.expr()) : null;
    this.expectKw("DO");
    const body = this.parseBlock(["ENDFOR"]);
    this.expectKw("ENDFOR");
    return { k: "for", var: v, from, to, step, body, line };
  }

  parseWhile() {
    const line = this.next().line, cond = this.expr();
    this.expectKw("DO");
    const body = this.parseBlock(["ENDWHILE"]);
    this.expectKw("ENDWHILE");
    return { k: "while", cond, body, line };
  }

  parseTest() {
    const line = this.next().line, expr = this.expr(), cases = [];
    let def = null;
    while (this.isKw("CASE") || this.isKw("DEFAULT")) {
      if (this.isKw("CASE")) {
        this.next();
        const values = [this.expr()];
        while (this.isP(",")) { this.next(); values.push(this.expr()); }
        this.expectP(":");
        cases.push({ values, body: this.parseBlock(["CASE", "DEFAULT", "ENDTEST"]) });
      } else {
        this.next(); this.expectP(":");
        def = this.parseBlock(["CASE", "DEFAULT", "ENDTEST"]);
      }
    }
    this.expectKw("ENDTEST");
    return { k: "test", expr, cases, def, line };
  }
}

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
