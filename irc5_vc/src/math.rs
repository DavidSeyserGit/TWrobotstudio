//! 3D vector, ABB unit quaternion [w, x, y, z], 3x3 rotation matrix, and SE(3) pose math (mm, rad).

pub const DEG: f64 = std::f64::consts::PI / 180.0;
pub const RAD: f64 = 180.0 / std::f64::consts::PI;

#[derive(Clone, Copy, Debug)]
pub struct Pose {
    pub p: [f64; 3],
    pub q: [f64; 4], // [w, x, y, z] matching ABB orient [q1, q2, q3, q4]
}

impl Pose {
    pub const IDENTITY: Pose = Pose { p: [0.0; 3], q: [1.0, 0.0, 0.0, 0.0] };
}

pub fn vadd(a: [f64; 3], b: [f64; 3]) -> [f64; 3] { [a[0] + b[0], a[1] + b[1], a[2] + b[2]] }
pub fn vsub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
pub fn vscale(a: [f64; 3], s: f64) -> [f64; 3] { [a[0] * s, a[1] * s, a[2] * s] }
pub fn vdot(a: [f64; 3], b: [f64; 3]) -> f64 { a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
pub fn vlen(a: [f64; 3]) -> f64 { vdot(a, a).sqrt() }

pub fn vcross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

pub fn vnorm(a: [f64; 3]) -> [f64; 3] {
    let l = vlen(a);
    if l > 1e-12 { vscale(a, 1.0 / l) } else { [0.0; 3] }
}

pub fn qnorm(q: [f64; 4]) -> [f64; 4] {
    let n = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if n > 1e-12 { [q[0] / n, q[1] / n, q[2] / n, q[3] / n] } else { [1.0, 0.0, 0.0, 0.0] }
}

pub fn qconj(q: [f64; 4]) -> [f64; 4] { [q[0], -q[1], -q[2], -q[3]] }

pub fn qmul(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [
        a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
        a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
        a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
        a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
    ]
}

pub fn qaxis(axis: [f64; 3], rad: f64) -> [f64; 4] {
    let h = rad * 0.5;
    let s = h.sin();
    [h.cos(), axis[0] * s, axis[1] * s, axis[2] * s]
}

pub fn qrot(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    let [w, x, y, z] = q;
    let t = [2.0 * (y * v[2] - z * v[1]), 2.0 * (z * v[0] - x * v[2]), 2.0 * (x * v[1] - y * v[0])];
    [
        v[0] + w * t[0] + (y * t[2] - z * t[1]),
        v[1] + w * t[1] + (z * t[0] - x * t[2]),
        v[2] + w * t[2] + (x * t[1] - y * t[0]),
    ]
}

pub fn qangle(a: [f64; 4], b: [f64; 4]) -> f64 {
    let d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]).abs().min(1.0);
    2.0 * d.acos()
}

pub fn qslerp(a: [f64; 4], b_in: [f64; 4], t: f64) -> [f64; 4] {
    let mut d = a[0] * b_in[0] + a[1] * b_in[1] + a[2] * b_in[2] + a[3] * b_in[3];
    let mut b = b_in;
    if d < 0.0 {
        d = -d;
        b = [-b[0], -b[1], -b[2], -b[3]];
    }
    if d > 0.999999 {
        return qnorm([
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
            a[3] + (b[3] - a[3]) * t,
        ]);
    }
    let th = d.min(1.0).acos();
    let s = th.sin();
    let w0 = ((1.0 - t) * th).sin() / s;
    let w1 = (t * th).sin() / s;
    qnorm([
        w0 * a[0] + w1 * b[0],
        w0 * a[1] + w1 * b[1],
        w0 * a[2] + w1 * b[2],
        w0 * a[3] + w1 * b[3],
    ])
}

pub fn mat_from_q(q: [f64; 4]) -> [[f64; 3]; 3] {
    let [w, x, y, z] = qnorm(q);
    [
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
        [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
        [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
    ]
}

pub fn q_from_mat(m: [[f64; 3]; 3]) -> [f64; 4] {
    let tr = m[0][0] + m[1][1] + m[2][2];
    let q = if tr > 0.0 {
        let s = (tr + 1.0).sqrt() * 2.0;
        [0.25 * s, (m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s]
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = (1.0 + m[0][0] - m[1][1] - m[2][2]).sqrt() * 2.0;
        [(m[2][1] - m[1][2]) / s, 0.25 * s, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s]
    } else if m[1][1] > m[2][2] {
        let s = (1.0 + m[1][1] - m[0][0] - m[2][2]).sqrt() * 2.0;
        [(m[0][2] - m[2][0]) / s, (m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s]
    } else {
        let s = (1.0 + m[2][2] - m[0][0] - m[1][1]).sqrt() * 2.0;
        [(m[1][0] - m[0][1]) / s, (m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s]
    };
    qnorm(q)
}

pub fn mmul(a: [[f64; 3]; 3], b: [[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut r = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            r[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
        }
    }
    r
}

pub fn mtrans(m: [[f64; 3]; 3]) -> [[f64; 3]; 3] {
    [
        [m[0][0], m[1][0], m[2][0]],
        [m[0][1], m[1][1], m[2][1]],
        [m[0][2], m[1][2], m[2][2]],
    ]
}

pub fn rot_x(r: f64) -> [[f64; 3]; 3] {
    let (c, s) = (r.cos(), r.sin());
    [[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]]
}

pub fn rot_y(r: f64) -> [[f64; 3]; 3] {
    let (c, s) = (r.cos(), r.sin());
    [[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]]
}

pub fn rot_z(r: f64) -> [[f64; 3]; 3] {
    let (c, s) = (r.cos(), r.sin());
    [[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]]
}

pub fn pose_mul(a: Pose, b: Pose) -> Pose {
    Pose { p: vadd(a.p, qrot(a.q, b.p)), q: qnorm(qmul(a.q, b.q)) }
}

pub fn pose_inv(a: Pose) -> Pose {
    let qi = qconj(a.q);
    let p = qrot(qi, a.p);
    Pose { p: [-p[0], -p[1], -p[2]], q: qi }
}

pub fn orient_zyx(z_deg: f64, y_deg: f64, x_deg: f64) -> [f64; 4] {
    let qz = qaxis([0.0, 0.0, 1.0], z_deg * DEG);
    let qy = qaxis([0.0, 1.0, 0.0], y_deg * DEG);
    let qx = qaxis([1.0, 0.0, 0.0], x_deg * DEG);
    qnorm(qmul(qmul(qz, qy), qx))
}

pub fn euler_zyx(q: [f64; 4]) -> (f64, f64, f64) {
    let m = mat_from_q(q);
    let x = m[2][1].atan2(m[2][2]) * RAD;
    let y = (-m[2][0]).clamp(-1.0, 1.0).asin() * RAD;
    let z = m[1][0].atan2(m[0][0]) * RAD;
    (z, y, x)
}

pub fn wrap_deg(mut d: f64) -> f64 {
    d = (d + 180.0).rem_euclid(360.0) - 180.0;
    if d < -180.0 { d + 360.0 } else { d }
}
