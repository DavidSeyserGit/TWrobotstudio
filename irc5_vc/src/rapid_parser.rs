//! Tolerant ABB RAPID module, routine, statement, and Pratt expression parser.

pub use crate::rapid_ast::{Arg, Decl, Expr, ModuleAst, Param, Routine, Stmt};
use crate::rapid_lexer::{Tok, Token, tokenize};

pub fn parse_module(src: &str) -> (Option<ModuleAst>, Vec<(usize, String)>) {
    let (toks, mut errs) = tokenize(src);
    let mut p = Parser { toks, i: 0, errs: Vec::new() };
    let ast = p.parse_mod();
    errs.extend(p.errs);
    (ast, errs)
}

struct Parser {
    toks: Vec<Token>,
    i: usize,
    errs: Vec<(usize, String)>,
}

impl Parser {
    fn cur(&self) -> &Token { self.toks.get(self.i).unwrap_or_else(|| self.toks.last().unwrap()) }
    fn peek(&self, off: usize) -> &Token { self.toks.get(self.i + off).unwrap_or_else(|| self.toks.last().unwrap()) }
    fn at_eof(&self) -> bool { matches!(self.cur().kind, Tok::Eof) }
    fn is_sym(&self, s: &str) -> bool { matches!(&self.cur().kind, Tok::Sym(x) if x == s) }
    fn is_kw(&self, kw: &str) -> bool { matches!(&self.cur().kind, Tok::Id(x) if x.eq_ignore_ascii_case(kw)) }
    fn eat_sym(&mut self, s: &str) -> bool { if self.is_sym(s) { self.i += 1; true } else { false } }
    fn eat_kw(&mut self, kw: &str) -> bool { if self.is_kw(kw) { self.i += 1; true } else { false } }
    fn bump(&mut self) -> Token { let t = self.cur().clone(); if !self.at_eof() { self.i += 1; } t }
    fn err(&mut self, line: usize, msg: impl Into<String>) { self.errs.push((line, msg.into())); }

    fn expect_id(&mut self) -> String {
        match &self.cur().kind {
            Tok::Id(s) => { let r = s.clone(); self.i += 1; r }
            _ => { let l = self.cur().line; self.err(l, "Expected identifier"); String::new() }
        }
    }

    fn skip_to_semi(&mut self) {
        while !self.at_eof() && !self.is_sym(";") { self.i += 1; }
        self.eat_sym(";");
    }

    fn parse_mod(&mut self) -> Option<ModuleAst> {
        while !self.at_eof() && !self.is_kw("MODULE") { self.i += 1; }
        if !self.eat_kw("MODULE") { return None; }
        let name = self.expect_id();
        let mut is_sys = false;
        if self.eat_sym("(") {
            while !self.at_eof() && !self.is_sym(")") {
                if self.is_kw("SYSMODULE") { is_sys = true; }
                self.i += 1;
            }
            self.eat_sym(")");
        }
        let mut decls = Vec::new();
        let mut routines = Vec::new();
        while !self.at_eof() && !self.is_kw("ENDMODULE") {
            let line = self.cur().line;
            let mut local = false;
            if self.eat_kw("LOCAL") { local = true; }
            else if self.eat_kw("TASK") || self.eat_kw("GLOBAL") {}
            if self.is_kw("VAR") || self.is_kw("PERS") || self.is_kw("CONST") {
                if let Some(d) = self.parse_decl(local, line) { decls.push(d); }
            } else if self.is_kw("PROC") || self.is_kw("FUNC") || self.is_kw("TRAP") {
                if let Some(r) = self.parse_routine(line) { routines.push(r); }
            } else if self.is_kw("RECORD") {
                while !self.at_eof() && !self.is_kw("ENDRECORD") { self.i += 1; }
                self.eat_kw("ENDRECORD");
            } else if self.is_kw("ALIAS") {
                self.skip_to_semi();
            } else {
                self.err(line, format!("Unexpected token in module: {:?}", self.cur().kind));
                self.i += 1;
            }
        }
        self.eat_kw("ENDMODULE");
        Some(ModuleAst { name, is_sys, decls, routines })
    }

    fn parse_decl(&mut self, local: bool, line: usize) -> Option<Decl> {
        let storage = self.expect_id().to_ascii_uppercase();
        let ty = self.expect_id();
        let name = self.expect_id();
        let mut dims = Vec::new();
        if self.eat_sym("{") {
            while !self.at_eof() && !self.is_sym("}") {
                dims.push(self.parse_expr(0));
                if !self.eat_sym(",") { break; }
            }
            self.eat_sym("}");
        }
        let init = if self.eat_sym(":=") { Some(self.parse_expr(0)) } else { None };
        if !self.eat_sym(";") {
            self.err(self.cur().line, format!("Missing ';' after declaration of '{name}'"));
            self.skip_to_semi();
        }
        Some(Decl { storage, local, ty, name, dims, init, line })
    }

    fn parse_routine(&mut self, line: usize) -> Option<Routine> {
        let kind = self.expect_id().to_ascii_uppercase();
        let ret_ty = if kind == "FUNC" { Some(self.expect_id()) } else { None };
        let name = self.expect_id();
        let mut params = Vec::new();
        if self.eat_sym("(") {
            while !self.at_eof() && !self.is_sym(")") {
                let optional = self.eat_sym("\\");
                let mut by_ref = false;
                if self.eat_kw("VAR") || self.eat_kw("PERS") || self.eat_kw("INOUT") { by_ref = true; }
                let is_switch = self.eat_kw("switch");
                let (ty, pname) = if is_switch { ("bool".into(), self.expect_id()) } else { (self.expect_id(), self.expect_id()) };
                if self.eat_sym("{") { while !self.at_eof() && !self.is_sym("}") { self.i += 1; } self.eat_sym("}"); }
                params.push(Param { name: pname, ty, optional, is_switch, by_ref });
                if !self.eat_sym(",") && !self.is_sym("\\") { break; }
            }
            self.eat_sym(")");
        }
        let end_kw = match kind.as_str() { "FUNC" => "ENDFUNC", "TRAP" => "ENDTRAP", _ => "ENDPROC" };
        let body = self.parse_block(&[end_kw, "ERROR", "BACKWARD", "UNDO"]);
        let mut error_body = Vec::new();
        while !self.at_eof() && !self.is_kw(end_kw) {
            if self.eat_kw("ERROR") {
                if self.eat_sym("(") { while !self.at_eof() && !self.is_sym(")") { self.i += 1; } self.eat_sym(")"); }
                error_body = self.parse_block(&[end_kw, "BACKWARD", "UNDO"]);
            } else if self.eat_kw("BACKWARD") || self.eat_kw("UNDO") {
                let _ = self.parse_block(&[end_kw, "ERROR", "BACKWARD", "UNDO"]);
            } else { break; }
        }
        let end_line = self.cur().line;
        if !self.eat_kw(end_kw) { self.err(end_line, format!("Missing {end_kw} for '{name}'")); }
        Some(Routine { kind, ret_ty, name, params, body, error_body, line, end_line })
    }

    fn parse_block(&mut self, stops: &[&str]) -> Vec<Stmt> {
        let mut stmts = Vec::new();
        while !self.at_eof() && !stops.iter().any(|s| self.is_kw(s)) && !self.is_kw("ENDMODULE") {
            let before = self.i;
            if let Some(s) = self.parse_stmt() { stmts.push(s); }
            if self.i == before { self.i += 1; }
        }
        stmts
    }

    fn parse_stmt(&mut self) -> Option<Stmt> {
        let line = self.cur().line;
        if self.eat_sym(";") { return None; }
        if self.is_kw("VAR") || self.is_kw("PERS") || self.is_kw("CONST") {
            return self.parse_decl(true, line).map(Stmt::Decl);
        }
        if self.eat_kw("IF") {
            let cond = self.parse_expr(0);
            if self.eat_kw("THEN") {
                let mut branches = vec![(cond, self.parse_block(&["ELSEIF", "ELSE", "ENDIF"]))];
                while self.eat_kw("ELSEIF") {
                    let c = self.parse_expr(0);
                    self.eat_kw("THEN");
                    branches.push((c, self.parse_block(&["ELSEIF", "ELSE", "ENDIF"])));
                }
                let else_body = if self.eat_kw("ELSE") { self.parse_block(&["ENDIF"]) } else { Vec::new() };
                self.eat_kw("ENDIF");
                return Some(Stmt::If { branches, else_body, line });
            }
            let one = self.parse_stmt().into_iter().collect();
            return Some(Stmt::If { branches: vec![(cond, one)], else_body: Vec::new(), line });
        }
        if self.eat_kw("FOR") {
            let var = self.expect_id();
            self.eat_kw("FROM");
            let from = self.parse_expr(0);
            self.eat_kw("TO");
            let to = self.parse_expr(0);
            let step = if self.eat_kw("STEP") { Some(self.parse_expr(0)) } else { None };
            self.eat_kw("DO");
            let body = self.parse_block(&["ENDFOR"]);
            self.eat_kw("ENDFOR");
            return Some(Stmt::For { var, from, to, step, body, line });
        }
        if self.eat_kw("WHILE") {
            let cond = self.parse_expr(0);
            self.eat_kw("DO");
            let body = self.parse_block(&["ENDWHILE"]);
            self.eat_kw("ENDWHILE");
            return Some(Stmt::While { cond, body, line });
        }
        if self.eat_kw("TEST") {
            let expr = self.parse_expr(0);
            let mut cases = Vec::new();
            let mut def = Vec::new();
            while !self.at_eof() && !self.is_kw("ENDTEST") {
                if self.eat_kw("CASE") {
                    let mut vals = Vec::new();
                    loop {
                        vals.push(self.parse_expr(0));
                        if !self.eat_sym(",") { break; }
                    }
                    self.eat_sym(":");
                    let b = self.parse_block(&["CASE", "DEFAULT", "ENDTEST"]);
                    cases.push((vals, b));
                } else if self.eat_kw("DEFAULT") {
                    self.eat_sym(":");
                    def = self.parse_block(&["ENDTEST"]);
                } else { self.i += 1; }
            }
            self.eat_kw("ENDTEST");
            return Some(Stmt::Test { expr, cases, def, line });
        }
        if self.eat_kw("RETURN") {
            let expr = if !self.is_sym(";") { Some(self.parse_expr(0)) } else { None };
            self.eat_sym(";");
            return Some(Stmt::Return { expr, line });
        }
        if self.eat_kw("EXIT") { self.eat_sym(";"); return Some(Stmt::Exit { line }); }
        if self.eat_kw("RETRY") { self.eat_sym(";"); return Some(Stmt::Retry { line }); }
        if self.eat_kw("TRYNEXT") { self.eat_sym(";"); return Some(Stmt::TryNext { line }); }
        if self.eat_kw("RAISE") {
            let expr = if !self.is_sym(";") { Some(self.parse_expr(0)) } else { None };
            self.eat_sym(";");
            return Some(Stmt::Raise { expr, line });
        }
        if self.eat_kw("GOTO") {
            let label = self.expect_id();
            self.eat_sym(";");
            return Some(Stmt::Goto { label, line });
        }
        // Label: `name:`
        if matches!(&self.cur().kind, Tok::Id(_)) && matches!(&self.peek(1).kind, Tok::Sym(s) if s == ":") {
            let name = self.expect_id();
            self.eat_sym(":");
            return Some(Stmt::Label { name, line });
        }
        // Assignment vs procedure call
        let saved = self.i;
        if let Tok::Id(head) = self.cur().kind.clone() {
            // Check if followed by assignment target chain (`.` / `{}`) then `:=`
            let target = self.parse_lvalue();
            if self.eat_sym(":=") {
                let expr = self.parse_expr(0);
                self.eat_sym(";");
                return Some(Stmt::Assign { target, expr, line });
            }
            // Otherwise restore and parse procedure call `Name arg1, arg2\opt:=val;`
            self.i = saved + 1;
            let args = self.parse_proc_args();
            self.eat_sym(";");
            return Some(Stmt::Call { name: head, args, line });
        }
        self.err(line, format!("Unexpected token in statement: {:?}", self.cur().kind));
        self.skip_to_semi();
        None
    }

    fn parse_lvalue(&mut self) -> Expr {
        let line = self.cur().line;
        let name = self.expect_id();
        let mut e = Expr::Id(name, line);
        loop {
            if self.eat_sym(".") {
                let f = self.expect_id();
                e = Expr::Comp(Box::new(e), f);
            } else if self.eat_sym("{") {
                let mut idx = Vec::new();
                while !self.at_eof() && !self.is_sym("}") {
                    idx.push(self.parse_expr(0));
                    if !self.eat_sym(",") { break; }
                }
                self.eat_sym("}");
                e = Expr::Index(Box::new(e), idx);
            } else { break; }
        }
        e
    }

    fn parse_proc_args(&mut self) -> Vec<Arg> {
        let mut args = Vec::new();
        while !self.at_eof() && !self.is_sym(";") && !self.is_sym(")") {
            if self.eat_sym("\\") {
                let name = self.expect_id();
                if self.eat_sym(":=") {
                    args.push(Arg { name: Some(name), is_switch: false, expr: Some(self.parse_expr(0)) });
                } else {
                    args.push(Arg { name: Some(name), is_switch: true, expr: None });
                }
            } else {
                args.push(Arg { name: None, is_switch: false, expr: Some(self.parse_expr(0)) });
            }
            self.eat_sym(",");
        }
        args
    }

    fn parse_expr(&mut self, min_bp: u8) -> Expr {
        let mut lhs = self.parse_atom();
        loop {
            if self.eat_sym(".") {
                let f = self.expect_id();
                lhs = Expr::Comp(Box::new(lhs), f);
                continue;
            }
            if self.eat_sym("{") {
                let mut idx = Vec::new();
                while !self.at_eof() && !self.is_sym("}") {
                    idx.push(self.parse_expr(0));
                    if !self.eat_sym(",") { break; }
                }
                self.eat_sym("}");
                lhs = Expr::Index(Box::new(lhs), idx);
                continue;
            }
            let Some((op, lbp, rbp)) = self.infix_op() else { break };
            if lbp < min_bp { break; }
            self.i += 1;
            let rhs = self.parse_expr(rbp);
            lhs = Expr::Bin(op, Box::new(lhs), Box::new(rhs));
        }
        lhs
    }

    fn infix_op(&self) -> Option<(String, u8, u8)> {
        match &self.cur().kind {
            Tok::Id(s) if s.eq_ignore_ascii_case("OR") => Some(("OR".into(), 2, 3)),
            Tok::Id(s) if s.eq_ignore_ascii_case("XOR") => Some(("XOR".into(), 3, 4)),
            Tok::Id(s) if s.eq_ignore_ascii_case("AND") => Some(("AND".into(), 4, 5)),
            Tok::Sym(s) if matches!(s.as_str(), "=" | "<>" | "<" | ">" | "<=" | ">=") => Some((s.clone(), 6, 7)),
            Tok::Sym(s) if matches!(s.as_str(), "+" | "-") => Some((s.clone(), 8, 9)),
            Tok::Sym(s) if matches!(s.as_str(), "*" | "/") => Some((s.clone(), 10, 11)),
            Tok::Id(s) if s.eq_ignore_ascii_case("DIV") => Some(("DIV".into(), 10, 11)),
            Tok::Id(s) if s.eq_ignore_ascii_case("MOD") => Some(("MOD".into(), 10, 11)),
            _ => None,
        }
    }

    fn parse_atom(&mut self) -> Expr {
        let tok = self.bump();
        match tok.kind {
            Tok::Num(v) => Expr::Num(v),
            Tok::Str(s) => Expr::Str(s),
            Tok::Sym(ref s) if s == "-" => Expr::Un("-".into(), Box::new(self.parse_expr(12))),
            Tok::Sym(ref s) if s == "+" => self.parse_expr(12),
            Tok::Sym(ref s) if s == "(" => {
                let e = self.parse_expr(0);
                self.eat_sym(")");
                e
            }
            Tok::Sym(ref s) if s == "[" => {
                let mut items = Vec::new();
                while !self.at_eof() && !self.is_sym("]") {
                    items.push(self.parse_expr(0));
                    if !self.eat_sym(",") { break; }
                }
                self.eat_sym("]");
                Expr::Agg(items)
            }
            Tok::Id(id) => {
                if id.eq_ignore_ascii_case("TRUE") { return Expr::Bool(true); }
                if id.eq_ignore_ascii_case("FALSE") { return Expr::Bool(false); }
                if id.eq_ignore_ascii_case("NOT") { return Expr::Un("NOT".into(), Box::new(self.parse_expr(12))); }
                if self.eat_sym("(") {
                    let args = self.parse_proc_args();
                    self.eat_sym(")");
                    return Expr::Call(id, args, tok.line);
                }
                Expr::Id(id, tok.line)
            }
            _ => Expr::Num(0.0),
        }
    }
}
