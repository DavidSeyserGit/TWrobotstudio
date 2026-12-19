//! Procedure call dispatch, I/O/TPWrite/Wait/Clock instructions, and motion planning for the RAPID VM.

use std::collections::HashMap;

use crate::motion::{plan_move_absj, plan_move_c, plan_move_j, plan_move_l, plan_wait};
use crate::rapid_ast::{Arg, Expr};
use crate::rapid_builtins::BuiltinEnv;
use crate::rapid_val::{
    Val, WobjData, ZoneData, format_rapid_val, val_to_jointtarget, val_to_robtarget, val_to_speed,
    val_to_tool, val_to_wobj, val_to_zone,
};
use crate::runtime::{ExecSideEffect, Frame, StepResult, SymSlot, TaskRuntime};
use crate::runtime_eval::bind_params;

impl TaskRuntime {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn exec_call(
        &mut self,
        name: &str,
        args: &[Arg],
        mod_name: &str,
        line: usize,
        locals: &mut HashMap<String, SymSlot>,
        env: &BuiltinEnv<'_>,
        effects: &mut Vec<ExecSideEffect>,
    ) -> StepResult {
        let low = name.to_ascii_lowercase();
        let (pos_exprs, opt_exprs) = split_args(args);
        if let Some((rmod, r)) = self.routines.get(&low).cloned() {
            let pos_v: Vec<Val> = pos_exprs.iter().map(|e| self.eval_expr(e, locals, env, false)).collect();
            let opt_v: HashMap<String, Val> = opt_exprs.iter().map(|(k, oe)| {
                (k.clone(), oe.as_ref().map(|e| self.eval_expr(e, locals, env, false)).unwrap_or(Val::Bool(true)))
            }).collect();
            let fl = bind_params(&r, &rmod, &pos_v, &opt_v);
            self.frames.push(Frame { module: rmod, routine: r.name, stmts: r.body, pc: 0, locals: fl, is_routine: true, loop_state: None });
            return StepResult::Continue;
        }
        match low.as_str() {
            "moveabsj" | "movej" | "movel" | "movec" => self.exec_motion(&low, &pos_exprs, &opt_exprs, mod_name, line, locals, env),
            "waittime" => {
                let sec = pos_exprs.first().map(|e| self.eval_expr(e, locals, env, false).as_num().unwrap_or(0.0)).unwrap_or(0.0);
                StepResult::Motion(plan_wait(sec, env.active_tool.clone(), env.active_wobj.clone(), mod_name.into(), line))
            }
            "waitdi" | "waitdo" => {
                let sig = pos_exprs.first().map(|e| expr_name(e, locals, self, env)).unwrap_or_default().to_ascii_lowercase();
                let want = pos_exprs.get(1).map(|e| self.eval_expr(e, locals, env, false).as_num().unwrap_or(1.0)).unwrap_or(1.0);
                if (*env.io_values.get(&sig).unwrap_or(&0.0) - want).abs() < 0.5 { StepResult::Continue }
                else { self.rewind_pc(); StepResult::WaitCond }
            }
            "waituntil" => {
                if pos_exprs.first().map(|e| self.eval_expr(e, locals, env, false) == Val::Bool(true)).unwrap_or(true) {
                    StepResult::Continue
                } else { self.rewind_pc(); StepResult::WaitCond }
            }
            "set" | "reset" | "setdo" | "setao" | "setgo" | "invertdo" => {
                let sig = pos_exprs.first().map(|e| expr_name(e, locals, self, env)).unwrap_or_default();
                let val = match low.as_str() {
                    "set" => 1.0,
                    "reset" => 0.0,
                    "invertdo" => if *env.io_values.get(&sig.to_ascii_lowercase()).unwrap_or(&0.0) > 0.5 { 0.0 } else { 1.0 },
                    _ => pos_exprs.get(1).map(|e| self.eval_expr(e, locals, env, false).as_num().unwrap_or(0.0)).unwrap_or(0.0),
                };
                if !sig.is_empty() { effects.push(ExecSideEffect::SetIo { name: sig, value: val }); }
                StepResult::Continue
            }
            "pulsedo" => {
                let sig = pos_exprs.first().map(|e| expr_name(e, locals, self, env)).unwrap_or_default();
                let dur = opt_exprs.get("plength").and_then(|o| o.as_ref()).and_then(|e| self.eval_expr(e, locals, env, false).as_num()).unwrap_or(0.2);
                if !sig.is_empty() { effects.push(ExecSideEffect::PulseIo { name: sig, duration: dur }); }
                StepResult::Continue
            }
            "tpwrite" => {
                let mut msg = pos_exprs.first().map(|e| match self.eval_expr(e, locals, env, false) { Val::Str(s) => s, v => format_rapid_val(&v) }).unwrap_or_default();
                for k in ["num", "bool", "pos", "orient", "dnum"] {
                    if let Some(Some(e)) = opt_exprs.get(k) { msg.push_str(&format_rapid_val(&self.eval_expr(e, locals, env, false))); }
                }
                effects.push(ExecSideEffect::TpWrite(msg));
                StepResult::Continue
            }
            "tperase" => { effects.push(ExecSideEffect::TpErase); StepResult::Continue }
            "errwrite" => {
                let title = pos_exprs.first().and_then(|e| self.eval_expr(e, locals, env, false).as_str().map(str::to_string)).unwrap_or_else(|| "RAPID ErrWrite".into());
                let msg = pos_exprs.get(1).and_then(|e| self.eval_expr(e, locals, env, false).as_str().map(str::to_string)).unwrap_or_default();
                effects.push(ExecSideEffect::ErrWrite { title, msg });
                StepResult::Continue
            }
            "stop" | "break" => StepResult::Paused(format!("Program reached {name} at {mod_name}:{line}")),
            "confj" => { self.conf_j = !opt_exprs.contains_key("off"); StepResult::Continue }
            "confl" => { self.conf_l = !opt_exprs.contains_key("off"); StepResult::Continue }
            "velset" => {
                if let (Some(ov), Some(mx)) = (
                    pos_exprs.first().and_then(|e| self.eval_expr(e, locals, env, false).as_num()),
                    pos_exprs.get(1).and_then(|e| self.eval_expr(e, locals, env, false).as_num()),
                ) { self.vel_pct = ov.clamp(1.0, 100.0); self.vel_max = mx.max(1.0); }
                StepResult::Continue
            }
            "incr" | "decr" | "add" | "clear" => {
                if let Some(tgt) = pos_exprs.first() {
                    let cur = self.eval_expr(tgt, locals, env, false).as_num().unwrap_or(0.0);
                    let next = match low.as_str() {
                        "clear" => 0.0, "incr" => cur + 1.0, "decr" => cur - 1.0,
                        _ => cur + pos_exprs.get(1).and_then(|e| self.eval_expr(e, locals, env, false).as_num()).unwrap_or(0.0),
                    };
                    let r_idx = self.enclosing_routine_frame();
                    let mut rl = std::mem::take(&mut self.frames[r_idx].locals);
                    self.assign_lvalue(tgt, Val::Num(next), &mut rl, env);
                    self.frames[r_idx].locals = rl;
                }
                StepResult::Continue
            }
            "clkreset" | "clkstart" | "clkstop" => {
                let cname = pos_exprs.first().map(|e| expr_name(e, locals, self, env)).unwrap_or_else(|| "clock".into());
                let op = if low == "clkreset" { "reset" } else if low == "clkstart" { "start" } else { "stop" };
                effects.push(ExecSideEffect::ClockOp { name: cname, op });
                StepResult::Continue
            }
            _ => StepResult::Continue,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn exec_motion(
        &mut self, kind: &str, pos: &[Expr], opt: &HashMap<String, Option<Expr>>,
        mod_name: &str, line: usize, locals: &HashMap<String, SymSlot>, env: &BuiltinEnv<'_>,
    ) -> StepResult {
        let (sp_i, zn_i, tl_i) = if kind == "movec" { (2, 3, 4) } else { (1, 2, 3) };
        let Some(speed_v) = pos.get(sp_i).map(|e| self.eval_expr(e, locals, env, false)) else { return StepResult::Fault(40223, format!("{kind}: missing speed argument")); };
        let Some(mut speed) = val_to_speed(&speed_v) else { return StepResult::Fault(40223, format!("{kind}: invalid speeddata")); };
        if let Some(Some(ve)) = opt.get("v") { if let Some(v) = self.eval_expr(ve, locals, env, false).as_num() { speed.tcp = v.max(1.0); } }
        if let Some(Some(te)) = opt.get("t") { if let Some(t) = self.eval_expr(te, locals, env, false).as_num() { speed.time = Some(t.max(0.01)); } }
        let zone = pos.get(zn_i).map(|e| val_to_zone(&self.eval_expr(e, locals, env, false))).unwrap_or(ZoneData { fine: true, radius: 0.0 });
        let tool_expr = pos.get(tl_i);
        let tool_name = tool_expr.map(expr_label).unwrap_or_else(|| "tool0".into());
        let Some(tool) = tool_expr.and_then(|e| val_to_tool(&self.eval_expr(e, locals, env, false), &tool_name)) else {
            return StepResult::Fault(40223, format!("{kind}: invalid tooldata '{tool_name}'"));
        };
        let wobj = opt.get("wobj").and_then(|o| o.as_ref()).and_then(|e| {
            let wn = expr_label(e);
            val_to_wobj(&self.eval_expr(e, locals, env, false), &wn)
        }).unwrap_or_else(WobjData::wobj0);
        let label = pos.first().map(expr_label).unwrap_or_default();

        let planned = match kind {
            "moveabsj" => {
                let Some(jt) = pos.first().and_then(|e| val_to_jointtarget(&self.eval_expr(e, locals, env, false))) else {
                    return StepResult::Fault(40223, format!("MoveAbsJ: invalid jointtarget '{label}'"));
                };
                plan_move_absj(env.model, env.joints, jt, speed, zone, tool, wobj, self.vel_pct, label, mod_name.into(), line)
            }
            "movej" => {
                let Some(rt) = pos.first().and_then(|e| val_to_robtarget(&self.eval_expr(e, locals, env, false))) else {
                    return StepResult::Fault(40223, format!("MoveJ: invalid robtarget '{label}'"));
                };
                plan_move_j(env.model, env.joints, rt, speed, zone, tool, wobj, self.conf_j, self.vel_pct, label, mod_name.into(), line)
            }
            "movel" => {
                let Some(rt) = pos.first().and_then(|e| val_to_robtarget(&self.eval_expr(e, locals, env, false))) else {
                    return StepResult::Fault(40223, format!("MoveL: invalid robtarget '{label}'"));
                };
                plan_move_l(env.model, env.joints, rt, speed, zone, tool, wobj, self.conf_l, self.vel_pct, self.vel_max, label, mod_name.into(), line)
            }
            "movec" => {
                let (Some(cir), Some(to)) = (
                    pos.first().and_then(|e| val_to_robtarget(&self.eval_expr(e, locals, env, false))),
                    pos.get(1).and_then(|e| val_to_robtarget(&self.eval_expr(e, locals, env, false))),
                ) else { return StepResult::Fault(40223, "MoveC: invalid robtarget".into()); };
                plan_move_c(env.model, env.joints, cir, to, speed, zone, tool, wobj, self.conf_l, self.vel_pct, self.vel_max, label, mod_name.into(), line)
            }
            _ => unreachable!(),
        };
        match planned { Ok(m) => StepResult::Motion(m), Err((code, msg)) => StepResult::Fault(code, msg) }
    }
}

fn split_args(args: &[Arg]) -> (Vec<Expr>, HashMap<String, Option<Expr>>) {
    let (mut pos, mut opt) = (Vec::new(), HashMap::new());
    for a in args {
        if let Some(n) = &a.name { opt.insert(n.to_ascii_lowercase(), a.expr.clone()); }
        else if let Some(e) = &a.expr { pos.push(e.clone()); }
    }
    (pos, opt)
}

fn expr_label(e: &Expr) -> String {
    match e { Expr::Id(n, _) => n.clone(), Expr::Call(n, _, _) => format!("{n}(...)"), _ => "target".into() }
}

fn expr_name(e: &Expr, locals: &HashMap<String, SymSlot>, rt: &mut TaskRuntime, env: &BuiltinEnv<'_>) -> String {
    match e { Expr::Id(n, _) => n.clone(), _ => rt.eval_expr(e, locals, env, false).as_str().unwrap_or("").to_string() }
}
