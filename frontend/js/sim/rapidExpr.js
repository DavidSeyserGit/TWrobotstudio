/**
 * RAPID lexer (`tokenize`) and expression parser helpers used by `rapidParser.js`.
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
  let i = 0, line = 1;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "!") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1, s = "";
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
    if (p) { toks.push({ t: "p", v: p, line }); i += p.length; continue; }
    i++;
  }
  toks.push({ t: "eof", v: "", line });
  return toks;
}

/** Parse a RAPID expression (OR > AND > NOT > CMP > ADD > MUL > UNARY > POSTFIX > PRIMARY). */
export function parseExpr(p) {
  return parseOr(p);
}

function parseOr(p) {
  let a = parseAnd(p);
  while (p.isKw("OR") || p.isKw("XOR")) a = { e: "bin", op: p.next().u, a, b: parseAnd(p) };
  return a;
}

function parseAnd(p) {
  let a = parseNot(p);
  while (p.isKw("AND")) { p.next(); a = { e: "bin", op: "AND", a, b: parseNot(p) }; }
  return a;
}

function parseNot(p) {
  if (p.isKw("NOT")) { p.next(); return { e: "un", op: "NOT", a: parseNot(p) }; }
  return parseCmp(p);
}

function parseCmp(p) {
  let a = parseAdd(p);
  while (p.tok.t === "p" && ["<", ">", "=", "<=", ">=", "<>"].includes(p.tok.v)) {
    a = { e: "bin", op: p.next().v, a, b: parseAdd(p) };
  }
  return a;
}

function parseAdd(p) {
  let a = parseMul(p);
  while (p.isP("+") || p.isP("-")) a = { e: "bin", op: p.next().v, a, b: parseMul(p) };
  return a;
}

function parseMul(p) {
  let a = parseUnary(p);
  while (p.isP("*") || p.isP("/") || p.isKw("DIV") || p.isKw("MOD")) {
    const t = p.next();
    a = { e: "bin", op: t.t === "id" ? t.u : t.v, a, b: parseUnary(p) };
  }
  return a;
}

function parseUnary(p) {
  if (p.isP("-")) { p.next(); return { e: "un", op: "-", a: parseUnary(p) }; }
  if (p.isP("+")) { p.next(); return parseUnary(p); }
  return parsePostfix(p, parsePrimary(p));
}

export function parsePostfix(p, node) {
  for (;;) {
    if (p.isP("{")) {
      p.next();
      const idx = [parseExpr(p)];
      while (p.isP(",")) { p.next(); idx.push(parseExpr(p)); }
      p.expectP("}");
      node = { e: "index", base: node, idx };
    } else if (p.isP(".") && p.peek().t === "id") {
      p.next();
      node = { e: "comp", base: node, field: p.next().v.toLowerCase() };
    } else {
      return node;
    }
  }
}

function parsePrimary(p) {
  const tok = p.tok;
  if (tok.t === "num") { p.next(); return { e: "num", v: tok.v }; }
  if (tok.t === "str") { p.next(); return { e: "str", v: tok.v }; }
  if (p.isP("(")) {
    p.next();
    const e = parseExpr(p);
    p.expectP(")");
    return e;
  }
  if (p.isP("[")) {
    p.next();
    const items = [];
    if (!p.isP("]")) {
      items.push(parseExpr(p));
      while (p.isP(",")) { p.next(); items.push(parseExpr(p)); }
    }
    p.expectP("]");
    return { e: "agg", items };
  }
  if (tok.t === "id") {
    p.next();
    if (tok.u === "TRUE") return { e: "bool", v: true };
    if (tok.u === "FALSE") return { e: "bool", v: false };
    if (p.isP("(")) {
      p.next();
      const args = p.parseArgs([")"]);
      p.expectP(")");
      return { e: "call", name: tok.v, args, line: tok.line };
    }
    return { e: "id", name: tok.v, line: tok.line };
  }
  throw new RapidSyntaxError(`unexpected '${tok.v || tok.t}' in expression`, tok.line);
}
