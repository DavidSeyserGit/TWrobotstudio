//! Step-by-step live RAPID Virtual Machine: task call stack, module loading, and statement stepping.

use std::collections::HashMap;

use crate::motion::ActiveMotion;
use crate::rapid_ast::{Expr, ModuleAst, Routine, Stmt, stmt_line};
use crate::rapid_builtins::{BuiltinEnv, default_builtins};
use crate::rapid_val::{ToolData, Val, WobjData, make_array};

#[derive(Clone, Debug)]
pub struct SymSlot {
    pub name: String,
    pub module: String,
    pub storage: String, // PERS | VAR | CONST
    pub ty: String,
    pub val: Val,
    pub line: usize,
}

#[derive(Clone, Debug)]
pub struct ProgramPointer {
    pub module: String,
    pub routine: String,
    pub line: usize,
}

#[derive(Clone, Debug)]
pub enum ExecSideEffect {
    SetIo { name: String, value: f64 },
    PulseIo { name: String, duration: f64 },
    TpWrite(String),
    TpErase,
    ErrWrite { title: String, msg: String },
    ClockOp { name: String, op: &'static str },
}

#[derive(Debug)]
pub enum StepResult {
    Continue,
    Motion(ActiveMotion),
    WaitCond,
    Paused(String),
    Done,
    Fault(i32, String),
}

#[derive(Clone, Debug)]
pub(crate) enum LoopState {
    For { var: String, cur: f64, to: f64, step: f64, body: Vec<Stmt>, line: usize },
    While { cond: Expr, body: Vec<Stmt>, line: usize },
}

#[derive(Clone, Debug)]
pub(crate) struct Frame {
    pub module: String,
    pub routine: String,
    pub stmts: Vec<Stmt>,
    pub pc: usize,
    pub locals: HashMap<String, SymSlot>,
    pub is_routine: bool,
    pub loop_state: Option<LoopState>,
}

pub struct TaskRuntime {
    pub task_name: String,
    pub routines: HashMap<String, (String, Routine)>,
    pub globals: HashMap<String, SymSlot>,
    pub builtins: HashMap<String, (String, Val)>,
    pub conf_j: bool,
    pub conf_l: bool,
    pub vel_pct: f64,
    pub vel_max: f64,
    pub pp: Option<ProgramPointer>,
    pub(crate) frames: Vec<Frame>,
    pub(crate) func_depth: usize,
}

impl TaskRuntime {
    pub fn new(task_name: &str) -> Self {
        Self {
            task_name: task_name.into(),
            routines: HashMap::new(),
            globals: HashMap::new(),
            builtins: default_builtins(),
            conf_j: true,
            conf_l: true,
            vel_pct: 100.0,
            vel_max: 5000.0,
            pp: None,
            frames: Vec::new(),
            func_depth: 0,
        }
    }

    pub fn load_modules(&mut self, modules: &[ModuleAst], preserve_pers: bool) {
        let old_pers: HashMap<String, Val> = if preserve_pers {
            self.globals.iter().filter(|(_, s)| s.storage == "PERS").map(|(k, s)| (k.clone(), s.val.clone())).collect()
        } else { HashMap::new() };
        self.routines.clear();
        self.globals.clear();
        for m in modules {
            for r in &m.routines {
                self.routines.entry(r.name.to_ascii_lowercase()).or_insert_with(|| (m.name.clone(), r.clone()));
            }
        }
        let mut pending: Vec<(String, &crate::rapid_ast::Decl)> = modules
            .iter().flat_map(|m| m.decls.iter().map(move |d| (m.name.clone(), d))).collect();
        let (dummy_io, dummy_clk, t0, w0) = (HashMap::new(), HashMap::new(), ToolData::tool0(), WobjData::wobj0());
        let env = BuiltinEnv {
            model: &crate::kinematics::MODELS[0], joints: [0.0; 6], active_tool: &t0,
            active_wobj: &w0, opmode: "AUTO", io_values: &dummy_io, clocks: &dummy_clk,
        };
        for pass in 0..8 {
            if pending.is_empty() { break; }
            let mut next = Vec::new();
            let prev_len = pending.len();
            for (mod_name, d) in pending {
                let strict = pass < 7;
                let key = d.name.to_ascii_lowercase();
                let mut ok = true;
                let dims: Vec<usize> = d.dims.iter().map(|e| {
                    let v = self.eval_expr(e, &HashMap::new(), &env, strict);
                    if matches!(v, Val::Unknown) { ok = false; }
                    v.as_num().unwrap_or(1.0).max(0.0).round() as usize
                }).collect();
                let val = if let Some(init) = &d.init {
                    let v = self.eval_expr(init, &HashMap::new(), &env, strict);
                    if strict && v.has_unknown() { ok = false; }
                    v
                } else { make_array(&dims, &d.ty) };
                if strict && !ok { next.push((mod_name, d)); continue; }
                let final_val = if d.storage == "PERS" { old_pers.get(&key).cloned().unwrap_or(val) } else { val };
                self.globals.insert(key, SymSlot {
                    name: d.name.clone(), module: mod_name, storage: d.storage.clone(),
                    ty: d.ty.clone(), val: final_val, line: d.line,
                });
            }
            if next.len() == prev_len && pass < 6 {
                for (mod_name, d) in next {
                    let val = d.init.as_ref().map(|e| self.eval_expr(e, &HashMap::new(), &env, false)).unwrap_or_else(|| make_array(&[], &d.ty));
                    self.globals.insert(d.name.to_ascii_lowercase(), SymSlot {
                        name: d.name.clone(), module: mod_name, storage: d.storage.clone(), ty: d.ty.clone(), val, line: d.line,
                    });
                }
                break;
            }
            pending = next;
        }
    }

    pub fn reset_pp_to_main(&mut self) -> Result<(), String> { self.set_pp("main") }

    pub fn set_pp(&mut self, routine_name: &str) -> Result<(), String> {
        let Some((mod_name, r)) = self.routines.get(&routine_name.to_ascii_lowercase()).cloned() else {
            return Err(format!("Routine '{routine_name}' not found in task {}", self.task_name));
        };
        self.frames.clear();
        let line = r.body.first().map(stmt_line).unwrap_or(r.line);
        self.pp = Some(ProgramPointer { module: mod_name.clone(), routine: r.name.clone(), line });
        self.frames.push(Frame {
            module: mod_name, routine: r.name, stmts: r.body, pc: 0,
            locals: HashMap::new(), is_routine: true, loop_state: None,
        });
        Ok(())
    }

    pub fn is_finished(&self) -> bool { self.frames.is_empty() }
    pub fn current_pp(&self) -> Option<ProgramPointer> { self.pp.clone() }

    pub fn step_one(&mut self, env: &BuiltinEnv<'_>, effects: &mut Vec<ExecSideEffect>) -> StepResult {
        while let Some(top) = self.frames.last_mut() {
            if top.pc < top.stmts.len() { break; }
            let loop_opt = top.loop_state.take();
            if let Some(ls) = loop_opt {
                match ls {
                    LoopState::For { var, cur, to, step, body, line } => {
                        let next = cur + step;
                        if if step > 0.0 { next <= to + 1e-9 } else { next >= to - 1e-9 } {
                            top.locals.insert(var.to_ascii_lowercase(), SymSlot { name: var.clone(), module: top.module.clone(), storage: "CONST".into(), ty: "num".into(), val: Val::Num(next), line });
                            top.stmts = body.clone(); top.pc = 0;
                            top.loop_state = Some(LoopState::For { var, cur: next, to, step, body, line });
                            break;
                        }
                    }
                    LoopState::While { cond, body, line } => {
                        let locals_snap = self.merged_locals();
                        if self.eval_expr(&cond, &locals_snap, env, false) == Val::Bool(true) {
                            let top2 = self.frames.last_mut().unwrap();
                            top2.stmts = body.clone(); top2.pc = 0;
                            top2.loop_state = Some(LoopState::While { cond, body, line });
                            break;
                        }
                    }
                }
            }
            self.frames.pop();
        }

        let Some(top_idx) = self.frames.len().checked_sub(1) else { return StepResult::Done; };
        let stmt = self.frames[top_idx].stmts[self.frames[top_idx].pc].clone();
        let (mod_name, routine_name) = (self.frames[top_idx].module.clone(), self.frames[top_idx].routine.clone());
        let line = stmt_line(&stmt);
        self.pp = Some(ProgramPointer { module: mod_name.clone(), routine: routine_name.clone(), line });
        self.frames[top_idx].pc += 1;

        let mut locals = self.merged_locals();
        match stmt {
            Stmt::Decl(d) => {
                let dims: Vec<usize> = d.dims.iter().map(|e| self.eval_expr(e, &locals, env, false).as_num().unwrap_or(1.0).max(0.0).round() as usize).collect();
                let val = d.init.as_ref().map(|e| self.eval_expr(e, &locals, env, false)).unwrap_or_else(|| make_array(&dims, &d.ty));
                self.frames[top_idx].locals.insert(d.name.to_ascii_lowercase(), SymSlot {
                    name: d.name, module: mod_name, storage: d.storage, ty: d.ty, val, line: d.line,
                });
                StepResult::Continue
            }
            Stmt::Assign { target, expr, .. } => {
                let val = self.eval_expr(&expr, &locals, env, false);
                let r_idx = self.enclosing_routine_frame();
                let mut rl = std::mem::take(&mut self.frames[r_idx].locals);
                self.assign_lvalue(&target, val, &mut rl, env);
                self.frames[r_idx].locals = rl;
                StepResult::Continue
            }
            Stmt::If { branches, else_body, .. } => {
                let mut chosen = else_body;
                for (cond, body) in branches {
                    if self.eval_expr(&cond, &locals, env, false) == Val::Bool(true) { chosen = body; break; }
                }
                if !chosen.is_empty() {
                    self.frames.push(Frame { module: mod_name, routine: routine_name, stmts: chosen, pc: 0, locals: HashMap::new(), is_routine: false, loop_state: None });
                }
                StepResult::Continue
            }
            Stmt::For { var, from, to, step, body, line } => {
                let f = self.eval_expr(&from, &locals, env, false).as_num().unwrap_or(1.0);
                let t = self.eval_expr(&to, &locals, env, false).as_num().unwrap_or(0.0);
                let st = step.as_ref().and_then(|e| self.eval_expr(e, &locals, env, false).as_num()).unwrap_or(if t < f { -1.0 } else { 1.0 });
                if st.abs() > 1e-12 && (if st > 0.0 { f <= t + 1e-9 } else { f >= t - 1e-9 }) {
                    let mut fl = HashMap::new();
                    fl.insert(var.to_ascii_lowercase(), SymSlot { name: var.clone(), module: mod_name.clone(), storage: "CONST".into(), ty: "num".into(), val: Val::Num(f), line });
                    self.frames.push(Frame {
                        module: mod_name, routine: routine_name, stmts: body.clone(), pc: 0, locals: fl,
                        is_routine: false, loop_state: Some(LoopState::For { var, cur: f, to: t, step: st, body, line }),
                    });
                }
                StepResult::Continue
            }
            Stmt::While { cond, body, line } => {
                if self.eval_expr(&cond, &locals, env, false) == Val::Bool(true) {
                    self.frames.push(Frame {
                        module: mod_name, routine: routine_name, stmts: body.clone(), pc: 0, locals: HashMap::new(),
                        is_routine: false, loop_state: Some(LoopState::While { cond, body, line }),
                    });
                }
                StepResult::Continue
            }
            Stmt::Test { expr, cases, def, .. } => {
                let v = self.eval_expr(&expr, &locals, env, false);
                let mut chosen = def;
                for (vals, body) in cases { if vals.iter().any(|ve| self.eval_expr(ve, &locals, env, false) == v) { chosen = body; break; } }
                if !chosen.is_empty() {
                    self.frames.push(Frame { module: mod_name, routine: routine_name, stmts: chosen, pc: 0, locals: HashMap::new(), is_routine: false, loop_state: None });
                }
                StepResult::Continue
            }
            Stmt::Return { .. } => { while let Some(f) = self.frames.pop() { if f.is_routine { break; } } StepResult::Continue }
            Stmt::Exit { .. } => { self.frames.clear(); StepResult::Done }
            Stmt::Goto { label, .. } => {
                let r_idx = self.enclosing_routine_frame();
                if let Some(pos) = self.frames[r_idx].stmts.iter().position(|s| matches!(s, Stmt::Label { name, .. } if name.eq_ignore_ascii_case(&label))) {
                    self.frames.truncate(r_idx + 1);
                    self.frames[r_idx].pc = pos;
                }
                StepResult::Continue
            }
            Stmt::Label { .. } | Stmt::Retry { .. } | Stmt::TryNext { .. } => StepResult::Continue,
            Stmt::Raise { .. } => StepResult::Fault(40290, "RAPID RAISE exception".into()),
            Stmt::Call { name, args, line } => self.exec_call(&name, &args, &mod_name, line, &mut locals, env, effects),
        }
    }

    pub(crate) fn rewind_pc(&mut self) { if let Some(f) = self.frames.last_mut() { f.pc = f.pc.saturating_sub(1); } }
    pub(crate) fn enclosing_routine_frame(&self) -> usize { self.frames.iter().rposition(|f| f.is_routine).unwrap_or(0) }
    fn merged_locals(&self) -> HashMap<String, SymSlot> {
        let mut out = HashMap::new();
        for f in &self.frames[self.enclosing_routine_frame()..] {
            for (k, v) in &f.locals { out.insert(k.clone(), v.clone()); }
        }
        out
    }
}
