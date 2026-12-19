//! Built-in ABB RAPID constants, operators, and standard library functions.

use std::collections::HashMap;

use crate::kinematics::{RobotModel, conf_of, fk, solve_ik, tool0_to_tcp};
use crate::math::{
    DEG, Pose, RAD, euler_zyx, orient_zyx, pose_inv, pose_mul, qmul, qnorm, qrot, vadd, vcross,
    vdot, vlen, vsub,
};
use crate::rapid_val::{
    ToolData, Val, WobjData, format_rapid_val, jointtarget_to_val, parse_rapid_literal,
    robtarget_to_val, val_to_jointtarget, val_to_orient, val_to_pos, val_to_pose, val_to_robtarget,
    val_to_tool, val_to_wobj,
};

#[derive(Clone)]
pub struct BuiltinEnv<'a> {
    pub model: &'a RobotModel,
    pub joints: [f64; 6],
    pub active_tool: &'a ToolData,
    pub active_wobj: &'a WobjData,
    pub opmode: &'a str,
    pub io_values: &'a HashMap<String, f64>,
    pub clocks: &'a HashMap<String, f64>,
}

pub fn default_builtins() -> HashMap<String, (String, Val)> {
    let mut g = HashMap::new();
    let mut def = |n: &str, t: &str, v: Val| { g.insert(n.to_ascii_lowercase(), (t.into(), v)); };
    def("tool0", "tooldata", Val::Agg(vec![
        Val::Bool(true),
        Val::Agg(vec![Val::Agg(vec![Val::Num(0.0); 3]), Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)])]),
        Val::Agg(vec![Val::Num(0.001), Val::Agg(vec![Val::Num(0.0), Val::Num(0.0), Val::Num(0.001)]), Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)]), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)]),
    ]));
    def("wobj0", "wobjdata", Val::Agg(vec![
        Val::Bool(false), Val::Bool(true), Val::Str(String::new()),
        Val::Agg(vec![Val::Agg(vec![Val::Num(0.0); 3]), Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)])]),
        Val::Agg(vec![Val::Agg(vec![Val::Num(0.0); 3]), Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)])]),
    ]));
    def("load0", "loaddata", Val::Agg(vec![
        Val::Num(0.001), Val::Agg(vec![Val::Num(0.0), Val::Num(0.0), Val::Num(0.001)]),
        Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)]),
        Val::Num(0.0), Val::Num(0.0), Val::Num(0.0),
    ]));
    def("pi", "num", Val::Num(std::f64::consts::PI));
    def("op_auto", "num", Val::Num(1.0));
    def("op_man_prog", "num", Val::Num(2.0));
    def("op_man_test", "num", Val::Num(3.0));
    for v in [5, 10, 20, 30, 40, 50, 60, 80, 100, 150, 200, 300, 400, 500, 600, 800, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 7000] {
        def(&format!("v{v}"), "speeddata", Val::Agg(vec![Val::Num(v as f64), Val::Num(500.0), Val::Num(5000.0), Val::Num(1000.0)]));
    }
    def("vmax", "speeddata", Val::Agg(vec![Val::Num(5000.0), Val::Num(500.0), Val::Num(5000.0), Val::Num(1000.0)]));
    def("fine", "zonedata", Val::Agg(vec![Val::Bool(true), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)]));
    for (z, p) in [(0, 0.3), (1, 1.0), (5, 5.0), (10, 10.0), (15, 15.0), (20, 20.0), (30, 30.0), (40, 40.0), (50, 50.0), (60, 60.0), (80, 80.0), (100, 100.0), (150, 150.0), (200, 200.0)] {
        def(&format!("z{z}"), "zonedata", Val::Agg(vec![Val::Bool(false), Val::Num(p), Val::Num(p * 1.5), Val::Num(p * 1.5), Val::Num(0.15), Val::Num(p * 1.5), Val::Num(0.15)]));
    }
    g
}

pub fn eval_bin_op(op: &str, a: &Val, b: &Val) -> Val {
    match op {
        "=" => Val::Bool(a == b),
        "<>" => Val::Bool(a != b),
        "AND" => match (a.as_bool(), b.as_bool()) { (Some(x), Some(y)) => Val::Bool(x && y), _ => Val::Unknown },
        "OR" => match (a.as_bool(), b.as_bool()) { (Some(x), Some(y)) => Val::Bool(x || y), _ => Val::Unknown },
        "XOR" => match (a.as_bool(), b.as_bool()) { (Some(x), Some(y)) => Val::Bool(x ^ y), _ => Val::Unknown },
        "+" => match (a, b) {
            (Val::Num(x), Val::Num(y)) => Val::Num(x + y),
            (Val::Str(x), Val::Str(y)) => Val::Str(format!("{x}{y}")),
            (Val::Agg(x), Val::Agg(y)) if x.len() == y.len() => {
                Val::Agg(x.iter().zip(y).map(|(u, v)| eval_bin_op("+", u, v)).collect())
            }
            _ => Val::Unknown,
        },
        "-" => match (a, b) {
            (Val::Num(x), Val::Num(y)) => Val::Num(x - y),
            (Val::Agg(x), Val::Agg(y)) if x.len() == y.len() => {
                Val::Agg(x.iter().zip(y).map(|(u, v)| eval_bin_op("-", u, v)).collect())
            }
            _ => Val::Unknown,
        },
        "*" => match (a, b) {
            (Val::Num(x), Val::Num(y)) => Val::Num(x * y),
            (Val::Agg(v), Val::Num(s)) | (Val::Num(s), Val::Agg(v)) => {
                Val::Agg(v.iter().map(|u| eval_bin_op("*", u, &Val::Num(*s))).collect())
            }
            (Val::Agg(x), Val::Agg(y)) if x.len() == 4 && y.len() == 4 => {
                match (val_to_orient(a), val_to_orient(b)) {
                    (Some(qa), Some(qb)) => Val::Agg(qnorm(qmul(qa, qb)).into_iter().map(Val::Num).collect()),
                    _ => Val::Unknown,
                }
            }
            _ => Val::Unknown,
        },
        "/" => match (a.as_num(), b.as_num()) { (Some(x), Some(y)) if y.abs() > 1e-15 => Val::Num(x / y), _ => Val::Unknown },
        "DIV" => match (a.as_num(), b.as_num()) { (Some(x), Some(y)) if y.abs() > 1e-15 => Val::Num((x / y).trunc()), _ => Val::Unknown },
        "MOD" => match (a.as_num(), b.as_num()) { (Some(x), Some(y)) if y.abs() > 1e-15 => Val::Num(x % y), _ => Val::Unknown },
        "<" | ">" | "<=" | ">=" => match (a.as_num(), b.as_num()) {
            (Some(x), Some(y)) => Val::Bool(match op { "<" => x < y, ">" => x > y, "<=" => x <= y, _ => x >= y }),
            _ => Val::Unknown,
        },
        _ => Val::Unknown,
    }
}

pub fn eval_builtin_func(
    name: &str,
    pos: &[Val],
    opt: &HashMap<String, Val>,
    present_flags: &[bool],
    env: &BuiltinEnv<'_>,
) -> Option<Val> {
    let p_num = |i: usize| pos.get(i).and_then(Val::as_num);
    let o_num = |k: &str| opt.get(k).and_then(Val::as_num);
    let res = match name {
        "offs" => {
            let rt = pos.first().and_then(val_to_robtarget)?;
            let (dx, dy, dz) = (p_num(1)?, p_num(2)?, p_num(3)?);
            let mut out = rt;
            out.pose.p = [rt.pose.p[0] + dx, rt.pose.p[1] + dy, rt.pose.p[2] + dz];
            robtarget_to_val(out.pose, out.conf)
        }
        "reltool" => {
            let rt = pos.first().and_then(val_to_robtarget)?;
            let (dx, dy, dz) = (p_num(1)?, p_num(2)?, p_num(3)?);
            let (rx, ry, rz) = (o_num("rx").unwrap_or(0.0), o_num("ry").unwrap_or(0.0), o_num("rz").unwrap_or(0.0));
            let delta = Pose { p: [dx, dy, dz], q: orient_zyx(rz, ry, rx) };
            let np = pose_mul(rt.pose, delta);
            robtarget_to_val(np, rt.conf)
        }
        "crobt" => {
            let tool = opt.get("tool").and_then(|v| val_to_tool(v, "tool")).unwrap_or_else(|| env.active_tool.clone());
            let wobj = opt.get("wobj").and_then(|v| val_to_wobj(v, "wobj")).unwrap_or_else(|| env.active_wobj.clone());
            let tcp = tool0_to_tcp(fk(env.model, env.joints), tool.tframe, wobj.frame());
            robtarget_to_val(tcp, conf_of(env.model, env.joints))
        }
        "cjointt" => jointtarget_to_val(env.joints),
        "calcrobt" => {
            let jt = pos.first().and_then(val_to_jointtarget)?;
            let tool = pos.get(1).and_then(|v| val_to_tool(v, "tool"))?;
            let wobj = opt.get("wobj").and_then(|v| val_to_wobj(v, "wobj")).unwrap_or_else(WobjData::wobj0);
            let tcp = tool0_to_tcp(fk(env.model, jt), tool.tframe, wobj.frame());
            robtarget_to_val(tcp, conf_of(env.model, jt))
        }
        "calcjointt" => {
            let rt = pos.first().and_then(val_to_robtarget)?;
            let tool = pos.get(1).and_then(|v| val_to_tool(v, "tool"))?;
            let wobj = opt.get("wobj").and_then(|v| val_to_wobj(v, "wobj")).unwrap_or_else(WobjData::wobj0);
            let j = solve_ik(env.model, rt.pose, tool.tframe, wobj.frame(), env.joints, Some(rt.conf), true)
                .or_else(|| solve_ik(env.model, rt.pose, tool.tframe, wobj.frame(), env.joints, None, false))?;
            jointtarget_to_val(j)
        }
        "orientzyx" => Val::Agg(orient_zyx(p_num(0)?, p_num(1)?, p_num(2)?).into_iter().map(Val::Num).collect()),
        "eulerzyx" => {
            let q = pos.first().and_then(val_to_orient)?;
            let (z, y, x) = euler_zyx(q);
            Val::Num(if opt.contains_key("x") { x } else if opt.contains_key("y") { y } else { z })
        }
        "norient" => Val::Agg(qnorm(pos.first().and_then(val_to_orient)?).into_iter().map(Val::Num).collect()),
        "posemult" => {
            let r = pose_mul(pos.first().and_then(val_to_pose)?, pos.get(1).and_then(val_to_pose)?);
            Val::Agg(vec![Val::Agg(r.p.into_iter().map(Val::Num).collect()), Val::Agg(r.q.into_iter().map(Val::Num).collect())])
        }
        "poseinv" => {
            let r = pose_inv(pos.first().and_then(val_to_pose)?);
            Val::Agg(vec![Val::Agg(r.p.into_iter().map(Val::Num).collect()), Val::Agg(r.q.into_iter().map(Val::Num).collect())])
        }
        "posevect" => {
            let pp = pos.first().and_then(val_to_pose)?;
            let v = pos.get(1).and_then(val_to_pos)?;
            Val::Agg(vadd(pp.p, qrot(pp.q, v)).into_iter().map(Val::Num).collect())
        }
        "distance" => Val::Num(vlen(vsub(pos.first().and_then(val_to_pos)?, pos.get(1).and_then(val_to_pos)?))),
        "dotprod" => Val::Num(vdot(pos.first().and_then(val_to_pos)?, pos.get(1).and_then(val_to_pos)?)),
        "crossprod" => Val::Agg(vcross(pos.first().and_then(val_to_pos)?, pos.get(1).and_then(val_to_pos)?).into_iter().map(Val::Num).collect()),
        "abs" => Val::Num(p_num(0)?.abs()),
        "sqrt" => Val::Num(p_num(0)?.max(0.0).sqrt()),
        "sin" => Val::Num((p_num(0)? * DEG).sin()),
        "cos" => Val::Num((p_num(0)? * DEG).cos()),
        "tan" => Val::Num((p_num(0)? * DEG).tan()),
        "asin" => Val::Num(p_num(0)?.clamp(-1.0, 1.0).asin() * RAD),
        "acos" => Val::Num(p_num(0)?.clamp(-1.0, 1.0).acos() * RAD),
        "atan" => Val::Num(p_num(0)?.atan() * RAD),
        "atan2" => Val::Num(p_num(0)?.atan2(p_num(1)?) * RAD),
        "pow" => Val::Num(p_num(0)?.powf(p_num(1)?)),
        "exp" => Val::Num(p_num(0)?.exp()),
        "min" => Val::Num(p_num(0)?.min(p_num(1)?)),
        "max" => Val::Num(p_num(0)?.max(p_num(1)?)),
        "round" | "trunc" => {
            let x = p_num(0)?;
            let dec = o_num("dec").unwrap_or(0.0).clamp(-6.0, 9.0) as i32;
            let f = 10f64.powi(dec);
            Val::Num(if name == "round" { (x * f).round() / f } else { (x * f).trunc() / f })
        }
        "dim" => {
            let mut cur = pos.first()?;
            let d = p_num(1)?.round() as usize;
            for _ in 1..d { cur = cur.as_agg()?.first()?; }
            Val::Num(cur.as_agg()?.len() as f64)
        }
        "numtostr" => {
            let (x, d) = (p_num(0)?, p_num(1)?.round().clamp(0.0, 10.0) as usize);
            Val::Str(format!("{x:.d$}"))
        }
        "valtostr" => Val::Str(format_rapid_val(pos.first()?)),
        "strtoval" => Val::Bool(pos.first().and_then(Val::as_str).and_then(|s| parse_rapid_literal(s).ok()).is_some()),
        "strlen" => Val::Num(pos.first()?.as_str()?.chars().count() as f64),
        "strpart" => {
            let s = pos.first()?.as_str()?;
            let start = p_num(1)?.round().max(1.0) as usize - 1;
            let len = p_num(2)?.round().max(0.0) as usize;
            Val::Str(s.chars().skip(start).take(len).collect())
        }
        "strfind" => {
            let s = pos.first()?.as_str()?;
            let start = p_num(1)?.round().max(1.0) as usize - 1;
            let set = pos.get(2)?.as_str()?;
            let found = s.chars().enumerate().skip(start).find(|(_, ch)| set.contains(*ch)).map(|(i, _)| i + 1).unwrap_or(s.chars().count() + 1);
            Val::Num(found as f64)
        }
        "doutput" | "dinput" | "aoutput" | "ainput" | "goutput" | "ginput" => {
            let key = pos.first()?.as_str()?.to_ascii_lowercase();
            Val::Num(*env.io_values.get(&key).unwrap_or(&0.0))
        }
        "clkread" => {
            let key = pos.first()?.as_str().unwrap_or("clock").to_ascii_lowercase();
            Val::Num(*env.clocks.get(&key).unwrap_or(&0.0))
        }
        "present" => Val::Bool(present_flags.first().copied().unwrap_or(false)),
        "opmode" => Val::Num(match env.opmode { "AUTO" => 1.0, "MANR" => 2.0, "MANF" => 3.0, _ => 0.0 }),
        "robos" => Val::Bool(false), // FALSE = Virtual Controller (matches ABB RobotWare convention!)
        "bitand" => Val::Num(((p_num(0)? as i64) & (p_num(1)? as i64)) as f64),
        "bitor" => Val::Num(((p_num(0)? as i64) | (p_num(1)? as i64)) as f64),
        "bitxor" => Val::Num(((p_num(0)? as i64) ^ (p_num(1)? as i64)) as f64),
        "bitlsh" => Val::Num(((p_num(0)? as i64) << (p_num(1)? as u32 & 31)) as f64),
        "bitrsh" => Val::Num(((p_num(0)? as i64) >> (p_num(1)? as u32 & 31)) as f64),
        _ => return None,
    };
    Some(res)
}
