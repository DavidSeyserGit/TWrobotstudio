//! Real-time 6-axis motion interpolator (MoveJ/L/C/AbsJ, WaitTime, and Manual Jog).

use crate::kinematics::{RobotModel, fk, in_limits, solve_ik, tool0_to_tcp};
use crate::math::{Pose, RAD, pose_mul, qangle, qslerp, vadd, vcross, vdot, vlen, vnorm, vscale, vsub};
use crate::rapid_val::{RobTarget, SpeedData, ToolData, WobjData, ZoneData};

#[derive(Clone, Debug)]
pub enum MotionKind {
    Joint { j0: [f64; 6], j1: [f64; 6] },
    Linear { p0: Pose, p1: Pose, conf: [i32; 4], conf_l: bool },
    Circular {
        center: [f64; 3],
        u: [f64; 3],
        v: [f64; 3],
        radius: f64,
        angle: f64,
        q0: [f64; 4],
        q1: [f64; 4],
        conf: [i32; 4],
        conf_l: bool,
    },
    Wait,
}

#[derive(Clone, Debug)]
pub struct ActiveMotion {
    pub label: String,
    pub kind_name: &'static str,
    pub kind: MotionKind,
    pub tool: ToolData,
    pub wobj: WobjData,
    pub duration: f64,
    pub elapsed: f64,
    pub zone: ZoneData,
    pub line: usize,
    pub module: String,
}

#[derive(Debug)]
pub enum MotionStep {
    Moving([f64; 6]),
    Done([f64; 6]),
    Fault(i32, String),
}

fn s_curve(u: f64) -> f64 {
    let x = u.clamp(0.0, 1.0);
    // Smooth cosine-blended profile (zero jerk jump at endpoints for fine moves)
    x * x * (3.0 - 2.0 * x)
}

fn joint_duration(model: &RobotModel, j0: [f64; 6], j1: [f64; 6], speed: SpeedData, vel_pct: f64) -> f64 {
    if let Some(t) = speed.time { return t.max(0.01); }
    let scale = (speed.tcp / 1000.0).clamp(0.05, 1.0) * (vel_pct / 100.0).clamp(0.01, 1.0);
    let mut dur = 0.02_f64;
    for i in 0..6 {
        let d = (j1[i] - j0[i]).abs();
        let vmax = (model.max_speed[i] * scale).max(5.0);
        dur = dur.max(d / vmax);
    }
    dur
}

fn cart_duration(dist_mm: f64, rot_rad: f64, speed: SpeedData, vel_pct: f64, vel_max: f64) -> f64 {
    if let Some(t) = speed.time { return t.max(0.01); }
    let v_lin = (speed.tcp * (vel_pct / 100.0)).min(vel_max).max(1.0);
    let v_ori = (speed.ori * (vel_pct / 100.0)).max(5.0);
    let t_lin = dist_mm / v_lin;
    let t_ori = (rot_rad * RAD) / v_ori;
    t_lin.max(t_ori).max(0.02)
}

pub fn plan_move_absj(
    model: &RobotModel,
    j0: [f64; 6],
    j1: [f64; 6],
    speed: SpeedData,
    zone: ZoneData,
    tool: ToolData,
    wobj: WobjData,
    vel_pct: f64,
    label: String,
    module: String,
    line: usize,
) -> Result<ActiveMotion, (i32, String)> {
    if !in_limits(model, j1) {
        return Err((50050, format!("MoveAbsJ '{label}': joint target exceeds axis limits")));
    }
    let duration = joint_duration(model, j0, j1, speed, vel_pct);
    Ok(ActiveMotion {
        label, kind_name: "MoveAbsJ", kind: MotionKind::Joint { j0, j1 },
        tool, wobj, duration, elapsed: 0.0, zone, line, module,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn plan_move_j(
    model: &RobotModel,
    j0: [f64; 6],
    rt: RobTarget,
    speed: SpeedData,
    zone: ZoneData,
    tool: ToolData,
    wobj: WobjData,
    conf_j: bool,
    vel_pct: f64,
    label: String,
    module: String,
    line: usize,
) -> Result<ActiveMotion, (i32, String)> {
    let j1 = solve_ik(model, rt.pose, tool.tframe, wobj.frame(), j0, Some(rt.conf), conf_j)
        .ok_or_else(|| (50050, format!("MoveJ '{label}': target unreachable or configuration error")))?;
    let duration = joint_duration(model, j0, j1, speed, vel_pct);
    Ok(ActiveMotion {
        label, kind_name: "MoveJ", kind: MotionKind::Joint { j0, j1 },
        tool, wobj, duration, elapsed: 0.0, zone, line, module,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn plan_move_l(
    model: &RobotModel,
    j0: [f64; 6],
    rt: RobTarget,
    speed: SpeedData,
    zone: ZoneData,
    tool: ToolData,
    wobj: WobjData,
    conf_l: bool,
    vel_pct: f64,
    vel_max: f64,
    label: String,
    module: String,
    line: usize,
) -> Result<ActiveMotion, (i32, String)> {
    // Verify endpoint is reachable up front
    if solve_ik(model, rt.pose, tool.tframe, wobj.frame(), j0, Some(rt.conf), conf_l).is_none() {
        return Err((50050, format!("MoveL '{label}': target unreachable or ConfL violation")));
    }
    let p0 = tool0_to_tcp(fk(model, j0), tool.tframe, wobj.frame());
    let dist = vlen(vsub(rt.pose.p, p0.p));
    let ang = qangle(p0.q, rt.pose.q);
    let duration = cart_duration(dist, ang, speed, vel_pct, vel_max);
    Ok(ActiveMotion {
        label, kind_name: "MoveL", kind: MotionKind::Linear { p0, p1: rt.pose, conf: rt.conf, conf_l },
        tool, wobj, duration, elapsed: 0.0, zone, line, module,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn plan_move_c(
    model: &RobotModel,
    j0: [f64; 6],
    cir: RobTarget,
    to: RobTarget,
    speed: SpeedData,
    zone: ZoneData,
    tool: ToolData,
    wobj: WobjData,
    conf_l: bool,
    vel_pct: f64,
    vel_max: f64,
    label: String,
    module: String,
    line: usize,
) -> Result<ActiveMotion, (i32, String)> {
    let p0 = tool0_to_tcp(fk(model, j0), tool.tframe, wobj.frame());
    let (a, b, c) = (p0.p, cir.pose.p, to.pose.p);
    let ab = vsub(b, a);
    let ac = vsub(c, a);
    let n = vcross(ab, ac);
    let n2 = vdot(n, n);
    if n2 < 1e-6 {
        return plan_move_l(model, j0, to, speed, zone, tool, wobj, conf_l, vel_pct, vel_max, label, module, line);
    }
    let ab2 = vdot(ab, ab);
    let ac2 = vdot(ac, ac);
    let num = vsub(vscale(vcross(n, ab), ac2), vscale(vcross(n, ac), ab2));
    let center = vadd(a, vscale(num, 1.0 / (2.0 * n2)));
    let r_vec = vsub(a, center);
    let radius = vlen(r_vec);
    let u = vnorm(r_vec);
    let v = vnorm(vcross(vnorm(n), u));
    let ang_of = |pt: [f64; 3]| -> f64 {
        let d = vsub(pt, center);
        let mut a = vdot(d, v).atan2(vdot(d, u));
        if a < 0.0 { a += std::f64::consts::TAU; }
        a
    };
    let mut ang_c = ang_of(c);
    let ang_b = ang_of(b);
    if ang_b > ang_c { ang_c += std::f64::consts::TAU; }
    let arc_len = radius * ang_c;
    let rot = qangle(p0.q, to.pose.q);
    let duration = cart_duration(arc_len, rot, speed, vel_pct, vel_max);
    Ok(ActiveMotion {
        label, kind_name: "MoveC",
        kind: MotionKind::Circular { center, u, v, radius, angle: ang_c, q0: p0.q, q1: to.pose.q, conf: to.conf, conf_l },
        tool, wobj, duration, elapsed: 0.0, zone, line, module,
    })
}

pub fn plan_wait(seconds: f64, tool: ToolData, wobj: WobjData, module: String, line: usize) -> ActiveMotion {
    ActiveMotion {
        label: format!("{seconds:.2}s"), kind_name: "WaitTime", kind: MotionKind::Wait,
        tool, wobj, duration: seconds.max(0.0), elapsed: 0.0,
        zone: ZoneData { fine: true, radius: 0.0 }, line, module,
    }
}

/// Advance an active motion by `dt * speed_scale` seconds.
pub fn step_motion(m: &mut ActiveMotion, model: &RobotModel, cur_j: [f64; 6], dt: f64, speed_ratio: u8) -> MotionStep {
    if matches!(m.kind, MotionKind::Wait) {
        m.elapsed += dt;
        return if m.elapsed >= m.duration { MotionStep::Done(cur_j) } else { MotionStep::Moving(cur_j) };
    }
    if speed_ratio == 0 {
        return MotionStep::Moving(cur_j);
    }
    m.elapsed += dt * (speed_ratio as f64 / 100.0);
    let u = if m.duration > 1e-6 { (m.elapsed / m.duration).min(1.0) } else { 1.0 };
    let s = if m.zone.fine { s_curve(u) } else { u };

    let next_j = match &m.kind {
        MotionKind::Joint { j0, j1 } => {
            let mut out = [0.0; 6];
            for i in 0..6 { out[i] = j0[i] + (j1[i] - j0[i]) * s; }
            out
        }
        MotionKind::Linear { p0, p1, conf, conf_l } => {
            let pose = Pose {
                p: [p0.p[0] + (p1.p[0] - p0.p[0]) * s, p0.p[1] + (p1.p[1] - p0.p[1]) * s, p0.p[2] + (p1.p[2] - p0.p[2]) * s],
                q: qslerp(p0.q, p1.q, s),
            };
            match solve_ik(model, pose, m.tool.tframe, m.wobj.frame(), cur_j, Some(*conf), *conf_l)
                .or_else(|| if !conf_l { solve_ik(model, pose, m.tool.tframe, m.wobj.frame(), cur_j, None, false) } else { None })
            {
                Some(j) => j,
                None => return MotionStep::Fault(50050, format!("MoveL '{}': kinematic/ConfL fault along path", m.label)),
            }
        }
        MotionKind::Circular { center, u: ux, v: vx, radius, angle, q0, q1, conf, conf_l } => {
            let th = angle * s;
            let p = vadd(*center, vadd(vscale(*ux, radius * th.cos()), vscale(*vx, radius * th.sin())));
            let pose = Pose { p, q: qslerp(*q0, *q1, s) };
            match solve_ik(model, pose, m.tool.tframe, m.wobj.frame(), cur_j, Some(*conf), *conf_l)
                .or_else(|| if !conf_l { solve_ik(model, pose, m.tool.tframe, m.wobj.frame(), cur_j, None, false) } else { None })
            {
                Some(j) => j,
                None => return MotionStep::Fault(50050, format!("MoveC '{}': kinematic fault along arc", m.label)),
            }
        }
        MotionKind::Wait => cur_j,
    };

    if u >= 1.0 { MotionStep::Done(next_j) } else { MotionStep::Moving(next_j) }
}

/// Apply incremental manual jog in `"joint"`, `"base"`, or `"tool"` coordinates.
pub fn apply_jog(
    model: &RobotModel,
    cur_j: [f64; 6],
    tool: &ToolData,
    mode: &str,
    deltas: [f64; 6],
) -> Result<[f64; 6], String> {
    if mode.eq_ignore_ascii_case("joint") {
        let mut next = cur_j;
        for i in 0..6 {
            next[i] = (cur_j[i] + deltas[i]).clamp(model.limits[i].0, model.limits[i].1);
        }
        return Ok(next);
    }
    let cur_tcp = pose_mul(fk(model, cur_j), tool.tframe);
    let delta_pose = Pose {
        p: [deltas[0], deltas[1], deltas[2]],
        q: crate::math::orient_zyx(deltas[5], deltas[4], deltas[3]),
    };
    let next_tcp = if mode.eq_ignore_ascii_case("tool") {
        pose_mul(cur_tcp, delta_pose)
    } else {
        Pose { p: vadd(cur_tcp.p, delta_pose.p), q: crate::math::qmul(delta_pose.q, cur_tcp.q) }
    };
    solve_ik(model, next_tcp, tool.tframe, Pose::IDENTITY, cur_j, None, false)
        .ok_or_else(|| "Jog target out of reach or axis limit".into())
}
