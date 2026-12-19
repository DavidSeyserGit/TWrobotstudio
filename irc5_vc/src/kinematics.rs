//! Compact ABB 6-axis industrial robot library + exact analytical FK/IK with ABB confdata.

use crate::math::{
    DEG, Pose, RAD, mat_from_q, mmul, mtrans, pose_inv, pose_mul, qaxis, qmul, qnorm,
    qrot, rot_y, rot_z, vadd, wrap_deg,
};

#[derive(Clone, Copy, Debug)]
pub struct RobotModel {
    pub id: &'static str,
    pub name: &'static str,
    pub payload_kg: f64,
    pub reach_mm: f64,
    pub a1: f64,
    pub d1: f64,
    pub a2: f64,
    pub a3: f64,
    pub d4: f64,
    pub d6: f64,
    pub limits: [(f64, f64); 6],
    pub max_speed: [f64; 6], // deg/s
}

pub const MODELS: &[RobotModel] = &[
    RobotModel {
        id: "IRB_2400_16", name: "IRB 2400-16/1.55", payload_kg: 16.0, reach_mm: 1550.0,
        a1: 100.0, d1: 615.0, a2: 705.0, a3: 135.0, d4: 755.0, d6: 85.0,
        limits: [(-180.0, 180.0), (-100.0, 110.0), (-60.0, 65.0), (-200.0, 200.0), (-120.0, 120.0), (-400.0, 400.0)],
        max_speed: [150.0, 150.0, 150.0, 360.0, 360.0, 450.0],
    },
    RobotModel {
        id: "IRB_120_3", name: "IRB 120-3/0.6", payload_kg: 3.0, reach_mm: 580.0,
        a1: 0.0, d1: 290.0, a2: 270.0, a3: 70.0, d4: 302.0, d6: 72.0,
        limits: [(-165.0, 165.0), (-110.0, 110.0), (-110.0, 70.0), (-160.0, 160.0), (-120.0, 120.0), (-400.0, 400.0)],
        max_speed: [250.0, 250.0, 250.0, 320.0, 320.0, 420.0],
    },
    RobotModel {
        id: "IRB_1600_10", name: "IRB 1600-10/1.45", payload_kg: 10.0, reach_mm: 1450.0,
        a1: 150.0, d1: 486.5, a2: 700.0, a3: 0.0, d4: 600.0, d6: 65.0,
        limits: [(-180.0, 180.0), (-63.0, 136.0), (-235.0, 55.0), (-200.0, 200.0), (-115.0, 115.0), (-400.0, 400.0)],
        max_speed: [180.0, 180.0, 185.0, 385.0, 400.0, 460.0],
    },
    RobotModel {
        id: "IRB_2600_20", name: "IRB 2600-20/1.65", payload_kg: 20.0, reach_mm: 1650.0,
        a1: 150.0, d1: 445.0, a2: 700.0, a3: 115.0, d4: 795.0, d6: 85.0,
        limits: [(-180.0, 180.0), (-95.0, 155.0), (-180.0, 75.0), (-400.0, 400.0), (-120.0, 120.0), (-400.0, 400.0)],
        max_speed: [175.0, 175.0, 175.0, 360.0, 360.0, 500.0],
    },
    RobotModel {
        id: "IRB_4600_60", name: "IRB 4600-60/2.05", payload_kg: 60.0, reach_mm: 2050.0,
        a1: 175.0, d1: 495.0, a2: 900.0, a3: 175.0, d4: 960.0, d6: 135.0,
        limits: [(-180.0, 180.0), (-90.0, 150.0), (-180.0, 75.0), (-400.0, 400.0), (-125.0, 120.0), (-400.0, 400.0)],
        max_speed: [175.0, 175.0, 175.0, 250.0, 250.0, 360.0],
    },
    RobotModel {
        id: "IRB_6700_200", name: "IRB 6700-200/2.60", payload_kg: 200.0, reach_mm: 2600.0,
        a1: 320.0, d1: 780.0, a2: 1125.0, a3: 200.0, d4: 1142.5, d6: 200.0,
        limits: [(-170.0, 170.0), (-65.0, 85.0), (-180.0, 70.0), (-300.0, 300.0), (-130.0, 130.0), (-360.0, 360.0)],
        max_speed: [110.0, 110.0, 110.0, 190.0, 150.0, 210.0],
    },
];

pub fn find_model(id: &str) -> &'static RobotModel {
    let norm = id.trim().to_ascii_uppercase().replace('-', "_");
    MODELS.iter().find(|m| m.id == norm || m.name.to_ascii_uppercase().contains(&norm)).unwrap_or(&MODELS[0])
}

/// ABB tool0 frame in robot base coordinates at joint angles `j` (deg).
pub fn fk(model: &RobotModel, j: [f64; 6]) -> Pose {
    let q1 = qaxis([0.0, 0.0, 1.0], j[0] * DEG);
    let q2 = qmul(q1, qaxis([0.0, 1.0, 0.0], j[1] * DEG));
    let q3 = qmul(q2, qaxis([0.0, 1.0, 0.0], j[2] * DEG));
    let q4 = qmul(q3, qaxis([1.0, 0.0, 0.0], j[3] * DEG));
    let q5 = qmul(q4, qaxis([0.0, 1.0, 0.0], j[4] * DEG));
    let q6 = qmul(q5, qaxis([1.0, 0.0, 0.0], j[5] * DEG));

    let p2 = vadd([0.0, 0.0, model.d1], qrot(q1, [model.a1, 0.0, 0.0]));
    let p3 = vadd(p2, qrot(q2, [0.0, 0.0, model.a2]));
    let pw = vadd(p3, qrot(q3, [model.d4, 0.0, model.a3]));
    let p_tool0 = vadd(pw, qrot(q5, [model.d6, 0.0, 0.0]));
    // At zero pose tool0 Z points along +X, X along -Z, Y along +Y -> R_y(+90 deg)
    let q_tool0 = qnorm(qmul(q6, qaxis([0.0, 1.0, 0.0], std::f64::consts::FRAC_PI_2)));
    Pose { p: p_tool0, q: q_tool0 }
}

pub fn quadrant(deg: f64) -> i32 {
    (deg / 90.0).floor() as i32
}

pub fn conf_of(model: &RobotModel, j: [f64; 6]) -> [i32; 4] {
    let j2 = j[1] * DEG;
    let j3 = j[2] * DEG;
    let r_w = model.a1 + model.a2 * j2.sin() + model.d4 * (j2 + j3).cos() + model.a3 * (j2 + j3).sin();
    let phi = model.a3.atan2(model.d4);
    let cfx = (if r_w < 0.0 { 4 } else { 0 })
        | (if (j3 - phi).sin() < 0.0 { 2 } else { 0 })
        | (if j[4] < 0.0 { 1 } else { 0 });
    [quadrant(j[0]), quadrant(j[3]), quadrant(j[5]), cfx]
}

pub fn in_limits(model: &RobotModel, j: [f64; 6]) -> bool {
    (0..6).all(|i| j[i] >= model.limits[i].0 - 1e-4 && j[i] <= model.limits[i].1 + 1e-4)
}

fn pick_branch(base_deg: f64, target_quad: Option<i32>, prev_deg: Option<f64>, lim: (f64, f64)) -> Vec<f64> {
    let mut out = Vec::new();
    for k in -2..=2 {
        let a = base_deg + 360.0 * (k as f64);
        if a < lim.0 - 1e-4 || a > lim.1 + 1e-4 { continue; }
        if let Some(q) = target_quad {
            if quadrant(a) != q { continue; }
        }
        out.push(a);
    }
    if let Some(prev) = prev_deg {
        out.sort_by(|a, b| (a - prev).abs().partial_cmp(&(b - prev).abs()).unwrap_or(std::cmp::Ordering::Equal));
    }
    out
}

/// Analytical 6-axis IK for ABB spherical-wrist robots.
/// `target_tool0`: desired tool0 pose in base frame.
pub fn ik_all(
    model: &RobotModel,
    target_tool0: Pose,
    prev: Option<[f64; 6]>,
    conf: Option<[i32; 4]>,
) -> Vec<[f64; 6]> {
    let r_t0 = mat_from_q(target_tool0.q);
    // Remove fixed R_y(+90 deg) offset -> R_6 = R_tool0 * R_y(-90 deg)
    let r6 = mmul(r_t0, rot_y(-std::f64::consts::FRAC_PI_2));
    // Wrist center = p_tool0 - d6 * (col 0 of R_6)
    let pw = [
        target_tool0.p[0] - model.d6 * r6[0][0],
        target_tool0.p[1] - model.d6 * r6[1][0],
        target_tool0.p[2] - model.d6 * r6[2][0],
    ];
    let l_fore = (model.d4 * model.d4 + model.a3 * model.a3).sqrt();
    let phi = model.a3.atan2(model.d4);
    let xy = (pw[0] * pw[0] + pw[1] * pw[1]).sqrt();
    let j1_base = if xy > 1e-6 { pw[1].atan2(pw[0]) * RAD } else { prev.map(|p| p[0]).unwrap_or(0.0) };

    let mut sols = Vec::new();
    let want_cfx = conf.map(|c| c[3]);

    for &overhead in &[false, true] {
        if let Some(cfx) = want_cfx {
            if ((cfx & 4) != 0) != overhead { continue; }
        }
        let j1_raw = if overhead { wrap_deg(j1_base + 180.0) } else { wrap_deg(j1_base) };
        let r = if overhead { -xy } else { xy } - model.a1;
        let z = pw[2] - model.d1;
        let d2 = r * r + z * z;
        let cos_alpha = (d2 - model.a2 * model.a2 - l_fore * l_fore) / (2.0 * model.a2 * l_fore);
        if cos_alpha.abs() > 1.0 + 1e-6 { continue; }
        let ca = cos_alpha.clamp(-1.0, 1.0);
        let sa = (1.0 - ca * ca).max(0.0).sqrt();

        let j1_opts = pick_branch(j1_raw, conf.map(|c| c[0]), prev.map(|p| p[0]), model.limits[0]);
        for &j1 in &j1_opts {
            for &elbow_sign in &[1.0_f64, -1.0_f64] {
                let alpha = (elbow_sign * sa).atan2(ca);
                let j3_rad = alpha - std::f64::consts::FRAC_PI_2 + phi;
                let j3 = wrap_deg(j3_rad * RAD);
                if j3 < model.limits[2].0 - 1e-4 || j3 > model.limits[2].1 + 1e-4 { continue; }
                let k1 = model.a2 + l_fore * alpha.cos();
                let k2 = l_fore * alpha.sin();
                let j2_rad = r.atan2(z) - k2.atan2(k1);
                let j2 = wrap_deg(j2_rad * RAD);
                if j2 < model.limits[1].0 - 1e-4 || j2 > model.limits[1].1 + 1e-4 { continue; }

                let r03 = mmul(rot_z(j1 * DEG), rot_y((j2 + j3) * DEG));
                let r36 = mmul(mtrans(r03), r6);

                let c5 = r36[0][0].clamp(-1.0, 1.0);
                let s5_mag = (1.0 - c5 * c5).max(0.0).sqrt();

                for &wrist_flip in &[1.0_f64, -1.0_f64] {
                    let j5 = (wrist_flip * s5_mag).atan2(c5) * RAD;
                    if j5 < model.limits[4].0 - 1e-4 || j5 > model.limits[4].1 + 1e-4 { continue; }
                    let (j4_raw, j6_raw) = if s5_mag < 1e-6 {
                        let p4 = prev.map(|p| p[3]).unwrap_or(0.0);
                        let sum = (r36[2][1]).atan2(r36[1][1]) * RAD;
                        let j6_s = if c5 >= 0.0 { wrap_deg(sum - p4) } else { wrap_deg(p4 - sum) };
                        (wrap_deg(p4), j6_s)
                    } else {
                        let s5 = wrist_flip * s5_mag;
                        let j4 = (r36[1][0] / s5).atan2(-r36[2][0] / s5) * RAD;
                        let j6 = (r36[0][1] / s5).atan2(r36[0][2] / s5) * RAD;
                        (wrap_deg(j4), wrap_deg(j6))
                    };
                    let j4_opts = pick_branch(j4_raw, conf.map(|c| c[1]), prev.map(|p| p[3]), model.limits[3]);
                    let j6_opts = pick_branch(j6_raw, conf.map(|c| c[2]), prev.map(|p| p[5]), model.limits[5]);
                    for &j4 in &j4_opts {
                        for &j6 in &j6_opts {
                            let cand = [j1, j2, j3, j4, j5, j6];
                            if let Some(c) = conf {
                                let actual = conf_of(model, cand);
                                if actual[3] != c[3] { continue; }
                            }
                            // Verify FK residual is tight (catches sign/edge degeneracies)
                            let check = fk(model, cand);
                            let pe = (check.p[0] - target_tool0.p[0]).hypot(check.p[1] - target_tool0.p[1]).hypot(check.p[2] - target_tool0.p[2]);
                            if pe < 0.5 {
                                sols.push(cand);
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(p) = prev {
        sols.sort_by(|a, b| {
            let da: f64 = (0..6).map(|i| (a[i] - p[i]).powi(2)).sum();
            let db: f64 = (0..6).map(|i| (b[i] - p[i]).powi(2)).sum();
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    sols
}

/// Convert a target pose (in `wobj` coordinates, for `tool` TCP) to robot `tool0` pose in base frame.
pub fn tcp_to_tool0(target_in_wobj: Pose, tool_tframe: Pose, wobj_frame: Pose) -> Pose {
    let tcp_base = pose_mul(wobj_frame, target_in_wobj);
    pose_mul(tcp_base, pose_inv(tool_tframe))
}

/// Convert robot `tool0` pose in base frame to TCP pose in `wobj` frame.
pub fn tool0_to_tcp(tool0_base: Pose, tool_tframe: Pose, wobj_frame: Pose) -> Pose {
    let tcp_base = pose_mul(tool0_base, tool_tframe);
    pose_mul(pose_inv(wobj_frame), tcp_base)
}

pub fn solve_ik(
    model: &RobotModel,
    target_in_wobj: Pose,
    tool_tframe: Pose,
    wobj_frame: Pose,
    prev: [f64; 6],
    conf: Option<[i32; 4]>,
    enforce_conf: bool,
) -> Option<[f64; 6]> {
    let t0 = tcp_to_tool0(target_in_wobj, tool_tframe, wobj_frame);
    let sols = ik_all(model, t0, Some(prev), if enforce_conf { conf } else { None });
    sols.into_iter().next()
}
