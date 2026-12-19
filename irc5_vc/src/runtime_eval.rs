//! Expression evaluation, synchronous FUNC execution, and lvalue assignment for the RAPID VM.

use std::collections::HashMap;

use crate::rapid_ast::{Expr, Routine, Stmt};
use crate::rapid_builtins::{BuiltinEnv, eval_bin_op, eval_builtin_func};
use crate::rapid_val::{Val, field_spec, make_array};
use crate::runtime::{SymSlot, TaskRuntime};

impl TaskRuntime {
    pub fn lookup_val(&self, name: &str, locals: &HashMap<String, SymSlot>) -> Option<(String, Val)> {
        let k = name.to_ascii_lowercase();
        if let Some(s) = locals.get(&k) { return Some((s.ty.clone(), s.val.clone())); }
        if let Some(s) = self.globals.get(&k) { return Some((s.ty.clone(), s.val.clone())); }
        if let Some((ty, v)) = self.builtins.get(&k) { return Some((ty.clone(), v.clone())); }
        None
    }

    pub(crate) fn type_of(&self, e: &Expr, locals: &HashMap<String, SymSlot>) -> Option<String> {
        match e {
            Expr::Id(n, _) => self.lookup_val(n, locals).map(|(t, _)| t),
            Expr::Index(b, _) => self.type_of(b, locals),
            Expr::Comp(b, f) => field_spec(self.type_of(b, locals).as_deref(), f).map(|(t, _)| t.into()),
            Expr::Call(n, _, _) => match n.to_ascii_lowercase().as_str() {
                "offs" | "reltool" | "crobt" | "calcrobt" => Some("robtarget".into()),
                "cjointt" | "calcjointt" => Some("jointtarget".into()),
                "orientzyx" | "norient" => Some("orient".into()),
                "posemult" | "poseinv" => Some("pose".into()),
                _ => self.routines.get(&n.to_ascii_lowercase()).and_then(|(_, r)| r.ret_ty.clone()),
            },
            _ => None,
        }
    }

    pub fn eval_expr(&mut self, e: &Expr, locals: &HashMap<String, SymSlot>, env: &BuiltinEnv<'_>, strict: bool) -> Val {
        match e {
            Expr::Num(n) => Val::Num(*n),
            Expr::Bool(b) => Val::Bool(*b),
            Expr::Str(s) => Val::Str(s.clone()),
            Expr::Id(n, _) => self.lookup_val(n, locals).map(|(_, v)| v).unwrap_or(if strict { Val::Unknown } else { Val::Num(0.0) }),
            Expr::Agg(items) => Val::Agg(items.iter().map(|it| self.eval_expr(it, locals, env, strict)).collect()),
            Expr::Un(op, a) => {
                let v = self.eval_expr(a, locals, env, strict);
                if op == "NOT" { v.as_bool().map(|b| Val::Bool(!b)).unwrap_or(Val::Unknown) }
                else if let Some(x) = v.as_num() { Val::Num(-x) }
                else if let Some(arr) = v.as_agg() { Val::Agg(arr.iter().map(|x| x.as_num().map(|n| Val::Num(-n)).unwrap_or(Val::Unknown)).collect()) }
                else { Val::Unknown }
            }
            Expr::Bin(op, a, b) => {
                let va = self.eval_expr(a, locals, env, strict);
                if op == "AND" && va == Val::Bool(false) { return Val::Bool(false); }
                if op == "OR" && va == Val::Bool(true) { return Val::Bool(true); }
                let vb = self.eval_expr(b, locals, env, strict);
                if matches!(va, Val::Unknown) || matches!(vb, Val::Unknown) { return Val::Unknown; }
                eval_bin_op(op, &va, &vb)
            }
            Expr::Index(base, idxs) => {
                let mut cur = self.eval_expr(base, locals, env, strict);
                for ie in idxs {
                    let n = self.eval_expr(ie, locals, env, strict).as_num().unwrap_or(0.0).round() as isize;
                    if let Val::Agg(arr) = cur {
                        if n >= 1 && (n as usize) <= arr.len() { cur = arr[n as usize - 1].clone(); } else { return Val::Unknown; }
                    } else { return Val::Unknown; }
                }
                cur
            }
            Expr::Comp(base, field) => {
                let bt = self.type_of(base, locals);
                let val = self.eval_expr(base, locals, env, strict);
                let Some((_, idx)) = field_spec(bt.as_deref(), field) else { return Val::Unknown };
                val.as_agg().and_then(|a| a.get(idx)).cloned().unwrap_or(Val::Unknown)
            }
            Expr::Call(name, args, _) => {
                let low = name.to_ascii_lowercase();
                let (mut pos, mut opt, mut present) = (Vec::new(), HashMap::new(), Vec::new());
                for a in args {
                    if let Some(k) = &a.name {
                        let v = if a.is_switch { Val::Bool(true) } else { a.expr.as_ref().map(|x| self.eval_expr(x, locals, env, strict)).unwrap_or(Val::Bool(true)) };
                        opt.insert(k.to_ascii_lowercase(), v);
                    } else if let Some(ex) = &a.expr {
                        if low == "present" { if let Expr::Id(id, _) = ex { present.push(locals.contains_key(&id.to_ascii_lowercase())); } }
                        pos.push(self.eval_expr(ex, locals, env, strict));
                    }
                }
                if let Some((mod_name, r)) = self.routines.get(&low).cloned() {
                    if r.kind == "FUNC" { return self.eval_user_func(&mod_name, &r, pos, opt, env); }
                }
                eval_builtin_func(&low, &pos, &opt, &present, env).unwrap_or(Val::Unknown)
            }
        }
    }

    fn eval_user_func(&mut self, mod_name: &str, r: &Routine, pos: Vec<Val>, opt: HashMap<String, Val>, env: &BuiltinEnv<'_>) -> Val {
        if self.func_depth > 32 { return Val::Unknown; }
        self.func_depth += 1;
        let mut locals = bind_params(r, mod_name, &pos, &opt);
        let res = self.exec_sync_block(&r.body, &mut locals, env).unwrap_or(Val::Unknown);
        self.func_depth -= 1;
        res
    }

    fn exec_sync_block(&mut self, stmts: &[Stmt], locals: &mut HashMap<String, SymSlot>, env: &BuiltinEnv<'_>) -> Option<Val> {
        for s in stmts {
            match s {
                Stmt::Decl(d) => {
                    let dims: Vec<usize> = d.dims.iter().map(|e| self.eval_expr(e, locals, env, false).as_num().unwrap_or(1.0).max(0.0).round() as usize).collect();
                    let v = d.init.as_ref().map(|e| self.eval_expr(e, locals, env, false)).unwrap_or_else(|| make_array(&dims, &d.ty));
                    locals.insert(d.name.to_ascii_lowercase(), SymSlot { name: d.name.clone(), module: String::new(), storage: d.storage.clone(), ty: d.ty.clone(), val: v, line: d.line });
                }
                Stmt::Assign { target, expr, .. } => {
                    let v = self.eval_expr(expr, locals, env, false);
                    self.assign_lvalue(target, v, locals, env);
                }
                Stmt::Return { expr, .. } => {
                    return Some(expr.as_ref().map(|e| self.eval_expr(e, locals, env, false)).unwrap_or(Val::Unknown));
                }
                Stmt::If { branches, else_body, .. } => {
                    let mut matched = false;
                    for (c, b) in branches {
                        if self.eval_expr(c, locals, env, false) == Val::Bool(true) {
                            matched = true;
                            if let Some(r) = self.exec_sync_block(b, locals, env) { return Some(r); }
                            break;
                        }
                    }
                    if !matched { if let Some(r) = self.exec_sync_block(else_body, locals, env) { return Some(r); } }
                }
                Stmt::For { var, from, to, step, body, line } => {
                    let f = self.eval_expr(from, locals, env, false).as_num().unwrap_or(1.0);
                    let t = self.eval_expr(to, locals, env, false).as_num().unwrap_or(0.0);
                    let st = step.as_ref().and_then(|e| self.eval_expr(e, locals, env, false).as_num()).unwrap_or(if t < f { -1.0 } else { 1.0 });
                    if st.abs() > 1e-12 {
                        let (mut cur, mut guard) = (f, 0);
                        while (if st > 0.0 { cur <= t + 1e-9 } else { cur >= t - 1e-9 }) && guard < 10000 {
                            guard += 1;
                            locals.insert(var.to_ascii_lowercase(), SymSlot { name: var.clone(), module: String::new(), storage: "CONST".into(), ty: "num".into(), val: Val::Num(cur), line: *line });
                            if let Some(r) = self.exec_sync_block(body, locals, env) { return Some(r); }
                            cur += st;
                        }
                    }
                }
                Stmt::While { cond, body, .. } => {
                    let mut guard = 0;
                    while self.eval_expr(cond, locals, env, false) == Val::Bool(true) && guard < 1000 {
                        guard += 1;
                        if let Some(r) = self.exec_sync_block(body, locals, env) { return Some(r); }
                    }
                }
                Stmt::Test { expr, cases, def, .. } => {
                    let v = self.eval_expr(expr, locals, env, false);
                    let mut hit = false;
                    for (vals, b) in cases {
                        if vals.iter().any(|ve| self.eval_expr(ve, locals, env, false) == v) {
                            hit = true;
                            if let Some(r) = self.exec_sync_block(b, locals, env) { return Some(r); }
                            break;
                        }
                    }
                    if !hit { if let Some(r) = self.exec_sync_block(def, locals, env) { return Some(r); } }
                }
                _ => {}
            }
        }
        None
    }

    pub(crate) fn assign_lvalue(&mut self, target: &Expr, value: Val, locals: &mut HashMap<String, SymSlot>, env: &BuiltinEnv<'_>) {
        enum PathStep { Field(String, Option<String>), Index(usize) }
        let mut steps = Vec::new();
        let mut cur = target;
        loop {
            match cur {
                Expr::Comp(b2, f) => { steps.push(PathStep::Field(f.clone(), self.type_of(b2, locals))); cur = b2; }
                Expr::Index(b2, idxs) => {
                    let n = idxs.first().map(|e| self.eval_expr(e, locals, env, false).as_num().unwrap_or(1.0).round() as usize).unwrap_or(1);
                    steps.push(PathStep::Index(n.saturating_sub(1)));
                    cur = b2;
                }
                _ => break,
            }
        }
        steps.reverse();
        let Expr::Id(name, line) = cur else { return };
        let key = name.to_ascii_lowercase();
        let slot = if locals.contains_key(&key) {
            locals.get_mut(&key).unwrap()
        } else if self.globals.contains_key(&key) {
            self.globals.get_mut(&key).unwrap()
        } else {
            locals.entry(key).or_insert(SymSlot { name: name.clone(), module: String::new(), storage: "VAR".into(), ty: "num".into(), val: Val::Num(0.0), line: *line })
        };
        if steps.is_empty() { slot.val = value; return; }
        let mut ptr = &mut slot.val;
        for (i, st) in steps.iter().enumerate() {
            let idx = match st {
                PathStep::Field(f, bt) => match field_spec(bt.as_deref(), f) { Some((_, idx)) => idx, None => return },
                PathStep::Index(idx) => *idx,
            };
            if let Val::Agg(arr) = ptr {
                if idx >= arr.len() { return; }
                if i + 1 == steps.len() { arr[idx] = value; return; }
                ptr = &mut arr[idx];
            } else { return; }
        }
    }
}

pub(crate) fn bind_params(r: &Routine, mod_name: &str, pos: &[Val], opt: &HashMap<String, Val>) -> HashMap<String, SymSlot> {
    let mut locals = HashMap::new();
    let mut pi = 0;
    for p in &r.params {
        let k = p.name.to_ascii_lowercase();
        if p.optional {
            if let Some(v) = opt.get(&k) {
                locals.insert(k, SymSlot { name: p.name.clone(), module: mod_name.into(), storage: "VAR".into(), ty: p.ty.clone(), val: v.clone(), line: r.line });
            }
        } else {
            let v = pos.get(pi).cloned().unwrap_or(Val::Unknown);
            pi += 1;
            locals.insert(k, SymSlot { name: p.name.clone(), module: mod_name.into(), storage: "VAR".into(), ty: p.ty.clone(), val: v, line: r.line });
        }
    }
    locals
}
