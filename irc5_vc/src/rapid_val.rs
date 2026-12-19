//! RAPID runtime values, record schemas, literal formatting/parsing, and pose/tool/wobj conversions.

use crate::json_util::fmt_f64;
use crate::math::{Pose, pose_mul, qnorm};

#[derive(Clone, Debug, PartialEq)]
pub enum Val {
    Num(f64),
    Bool(bool),
    Str(String),
    Agg(Vec<Val>),
    Unknown,
}

#[derive(Clone, Debug)]
pub struct ToolData {
    pub name: String,
    pub robhold: bool,
    pub tframe: Pose,
}

impl ToolData {
    pub fn tool0() -> Self {
        Self { name: "tool0".into(), robhold: true, tframe: Pose::IDENTITY }
    }
}

#[derive(Clone, Debug)]
pub struct WobjData {
    pub name: String,
    pub uframe: Pose,
    pub oframe: Pose,
}

impl WobjData {
    pub fn wobj0() -> Self {
        Self { name: "wobj0".into(), uframe: Pose::IDENTITY, oframe: Pose::IDENTITY }
    }
    pub fn frame(&self) -> Pose { pose_mul(self.uframe, self.oframe) }
}

#[derive(Clone, Copy, Debug)]
pub struct SpeedData {
    pub tcp: f64,  // mm/s
    pub ori: f64,  // deg/s
    pub time: Option<f64>,
}

#[derive(Clone, Copy, Debug)]
pub struct ZoneData {
    pub fine: bool,
    pub radius: f64, // mm
}

#[derive(Clone, Copy, Debug)]
pub struct RobTarget {
    pub pose: Pose,
    pub conf: [i32; 4],
}

impl Val {
    pub fn as_num(&self) -> Option<f64> {
        if let Val::Num(x) = self { if x.is_finite() { return Some(*x); } }
        None
    }
    pub fn as_bool(&self) -> Option<bool> { if let Val::Bool(b) = self { Some(*b) } else { None } }
    pub fn as_str(&self) -> Option<&str> { if let Val::Str(s) = self { Some(s) } else { None } }
    pub fn as_agg(&self) -> Option<&[Val]> { if let Val::Agg(a) = self { Some(a) } else { None } }
    pub fn has_unknown(&self) -> bool {
        match self {
            Val::Unknown => true,
            Val::Agg(v) => v.iter().any(Val::has_unknown),
            _ => false,
        }
    }
}

pub fn format_rapid_val(v: &Val) -> String {
    match v {
        Val::Num(n) => fmt_f64(*n),
        Val::Bool(b) => if *b { "TRUE".into() } else { "FALSE".into() },
        Val::Str(s) => format!("\"{}\"", s.replace('"', "\"\"")),
        Val::Agg(items) => format!("[{}]", items.iter().map(format_rapid_val).collect::<Vec<_>>().join(",")),
        Val::Unknown => "0".into(),
    }
}

pub fn default_val_for_type(ty: &str) -> Val {
    match ty.to_ascii_lowercase().as_str() {
        "num" | "dnum" | "byte" | "errnum" | "clock" => Val::Num(0.0),
        "bool" => Val::Bool(false),
        "string" => Val::Str(String::new()),
        "pos" => Val::Agg(vec![Val::Num(0.0); 3]),
        "orient" => Val::Agg(vec![Val::Num(1.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0)]),
        "pose" => Val::Agg(vec![default_val_for_type("pos"), default_val_for_type("orient")]),
        "confdata" => Val::Agg(vec![Val::Num(0.0); 4]),
        "extjoint" => Val::Agg(vec![Val::Num(9e9); 6]),
        "robjoint" => Val::Agg(vec![Val::Num(0.0); 6]),
        "jointtarget" => Val::Agg(vec![default_val_for_type("robjoint"), default_val_for_type("extjoint")]),
        "robtarget" => Val::Agg(vec![
            default_val_for_type("pos"), default_val_for_type("orient"),
            default_val_for_type("confdata"), default_val_for_type("extjoint"),
        ]),
        "loaddata" => Val::Agg(vec![
            Val::Num(0.001), default_val_for_type("pos"), default_val_for_type("orient"),
            Val::Num(0.0), Val::Num(0.0), Val::Num(0.0),
        ]),
        "tooldata" => Val::Agg(vec![Val::Bool(true), default_val_for_type("pose"), default_val_for_type("loaddata")]),
        "wobjdata" => Val::Agg(vec![
            Val::Bool(false), Val::Bool(true), Val::Str(String::new()),
            default_val_for_type("pose"), default_val_for_type("pose"),
        ]),
        "speeddata" => Val::Agg(vec![Val::Num(100.0), Val::Num(500.0), Val::Num(5000.0), Val::Num(1000.0)]),
        "zonedata" => Val::Agg(vec![
            Val::Bool(true), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0), Val::Num(0.0),
        ]),
        _ => Val::Num(0.0),
    }
}

pub fn make_array(dims: &[usize], ty: &str) -> Val {
    if dims.is_empty() { return default_val_for_type(ty); }
    let n = dims[0].min(10000);
    Val::Agg((0..n).map(|_| make_array(&dims[1..], ty)).collect())
}

/// Resolve RAPID record field name -> `(child_type, index)`.
pub fn field_spec(base_type: Option<&str>, field: &str) -> Option<(&'static str, usize)> {
    let f = field.to_ascii_lowercase();
    if let Some(bt) = base_type {
        let hit = match (bt.to_ascii_lowercase().as_str(), f.as_str()) {
            ("robtarget", "trans") => Some(("pos", 0)),
            ("robtarget", "rot") => Some(("orient", 1)),
            ("robtarget", "robconf") => Some(("confdata", 2)),
            ("robtarget", "extax") => Some(("extjoint", 3)),
            ("jointtarget", "robax") => Some(("robjoint", 0)),
            ("jointtarget", "extax") => Some(("extjoint", 1)),
            ("tooldata", "robhold") => Some(("bool", 0)),
            ("tooldata", "tframe") => Some(("pose", 1)),
            ("tooldata", "tload") => Some(("loaddata", 2)),
            ("wobjdata", "robhold") => Some(("bool", 0)),
            ("wobjdata", "ufprog") => Some(("bool", 1)),
            ("wobjdata", "ufmec") => Some(("string", 2)),
            ("wobjdata", "uframe") => Some(("pose", 3)),
            ("wobjdata", "oframe") => Some(("pose", 4)),
            ("pose", "trans") => Some(("pos", 0)),
            ("pose", "rot") => Some(("orient", 1)),
            ("speeddata", "v_tcp") => Some(("num", 0)),
            ("speeddata", "v_ori") => Some(("num", 1)),
            ("speeddata", "v_leax") => Some(("num", 2)),
            ("speeddata", "v_reax") => Some(("num", 3)),
            ("zonedata", "finep") => Some(("bool", 0)),
            ("zonedata", "pzone_tcp") => Some(("num", 1)),
            ("pos", "x") => Some(("num", 0)),
            ("pos", "y") => Some(("num", 1)),
            ("pos", "z") => Some(("num", 2)),
            ("orient", "q1") => Some(("num", 0)),
            ("orient", "q2") => Some(("num", 1)),
            ("orient", "q3") => Some(("num", 2)),
            ("orient", "q4") => Some(("num", 3)),
            ("confdata", "cf1") => Some(("num", 0)),
            ("confdata", "cf4") => Some(("num", 1)),
            ("confdata", "cf6") => Some(("num", 2)),
            ("confdata", "cfx") => Some(("num", 3)),
            ("robjoint", "rax_1") => Some(("num", 0)),
            ("robjoint", "rax_2") => Some(("num", 1)),
            ("robjoint", "rax_3") => Some(("num", 2)),
            ("robjoint", "rax_4") => Some(("num", 3)),
            ("robjoint", "rax_5") => Some(("num", 4)),
            ("robjoint", "rax_6") => Some(("num", 5)),
            ("loaddata", "mass") => Some(("num", 0)),
            ("loaddata", "cog") => Some(("pos", 1)),
            ("loaddata", "aom") => Some(("orient", 2)),
            _ => None,
        };
        if hit.is_some() { return hit; }
    }
    match f.as_str() {
        "x" | "q1" | "cf1" | "rax_1" | "eax_a" | "trans" | "robax" | "v_tcp" | "finep" | "robhold" => Some(("num", 0)),
        "y" | "q2" | "cf4" | "rax_2" | "eax_b" | "rot" | "tframe" | "v_ori" | "pzone_tcp" => Some(("num", 1)),
        "z" | "q3" | "cf6" | "rax_3" | "eax_c" | "robconf" | "tload" | "v_leax" => Some(("num", 2)),
        "q4" | "cfx" | "rax_4" | "eax_d" | "extax" | "uframe" | "v_reax" => Some(("num", 3)),
        "rax_5" | "eax_e" | "oframe" => Some(("num", 4)),
        "rax_6" | "eax_f" => Some(("num", 5)),
        _ => None,
    }
}

pub fn val_to_pos(v: &Val) -> Option<[f64; 3]> {
    let a = v.as_agg()?;
    if a.len() < 3 { return None; }
    Some([a[0].as_num()?, a[1].as_num()?, a[2].as_num()?])
}

pub fn val_to_orient(v: &Val) -> Option<[f64; 4]> {
    let a = v.as_agg()?;
    if a.len() < 4 { return None; }
    Some(qnorm([a[0].as_num()?, a[1].as_num()?, a[2].as_num()?, a[3].as_num()?]))
}

pub fn val_to_pose(v: &Val) -> Option<Pose> {
    let a = v.as_agg()?;
    if a.len() < 2 { return None; }
    Some(Pose { p: val_to_pos(&a[0])?, q: val_to_orient(&a[1])? })
}

pub fn val_to_tool(v: &Val, name: &str) -> Option<ToolData> {
    let a = v.as_agg()?;
    if a.len() < 2 { return None; }
    Some(ToolData { name: name.into(), robhold: a[0].as_bool().unwrap_or(true), tframe: val_to_pose(&a[1])? })
}

pub fn val_to_wobj(v: &Val, name: &str) -> Option<WobjData> {
    let a = v.as_agg()?;
    if a.len() < 5 { return None; }
    Some(WobjData { name: name.into(), uframe: val_to_pose(&a[3])?, oframe: val_to_pose(&a[4])? })
}

pub fn val_to_robtarget(v: &Val) -> Option<RobTarget> {
    let a = v.as_agg()?;
    if a.len() < 3 { return None; }
    let c = a[2].as_agg()?;
    let conf = if c.len() >= 4 {
        [
            c[0].as_num().unwrap_or(0.0).round() as i32,
            c[1].as_num().unwrap_or(0.0).round() as i32,
            c[2].as_num().unwrap_or(0.0).round() as i32,
            c[3].as_num().unwrap_or(0.0).round() as i32,
        ]
    } else { [0; 4] };
    Some(RobTarget { pose: Pose { p: val_to_pos(&a[0])?, q: val_to_orient(&a[1])? }, conf })
}

pub fn val_to_jointtarget(v: &Val) -> Option<[f64; 6]> {
    let a = v.as_agg()?;
    let r = a.first()?.as_agg()?;
    if r.len() < 6 { return None; }
    Some([r[0].as_num()?, r[1].as_num()?, r[2].as_num()?, r[3].as_num()?, r[4].as_num()?, r[5].as_num()?])
}

pub fn val_to_speed(v: &Val) -> Option<SpeedData> {
    let a = v.as_agg()?;
    Some(SpeedData { tcp: a.first()?.as_num()?.max(1.0), ori: a.get(1).and_then(Val::as_num).unwrap_or(500.0).max(1.0), time: None })
}

pub fn val_to_zone(v: &Val) -> ZoneData {
    let Some(a) = v.as_agg() else { return ZoneData { fine: true, radius: 0.0 }; };
    let fine = a.first().and_then(Val::as_bool).unwrap_or(true);
    let radius = if fine { 0.0 } else { a.get(1).and_then(Val::as_num).unwrap_or(0.0).max(0.0) };
    ZoneData { fine, radius }
}

pub fn robtarget_to_val(pose: Pose, conf: [i32; 4]) -> Val {
    Val::Agg(vec![
        Val::Agg(pose.p.iter().map(|&x| Val::Num(x)).collect()),
        Val::Agg(pose.q.iter().map(|&x| Val::Num(x)).collect()),
        Val::Agg(conf.iter().map(|&x| Val::Num(x as f64)).collect()),
        Val::Agg(vec![Val::Num(9e9); 6]),
    ])
}

pub fn jointtarget_to_val(joints: [f64; 6]) -> Val {
    Val::Agg(vec![
        Val::Agg(joints.iter().map(|&x| Val::Num(x)).collect()),
        Val::Agg(vec![Val::Num(9e9); 6]),
    ])
}

/// Parse a standalone RAPID value literal (e.g. from RWS `POST /rw/rapid/symbol/data/...`).
pub fn parse_rapid_literal(src: &str) -> Result<Val, String> {
    let b = src.as_bytes();
    let mut i = 0;
    fn ws(b: &[u8], i: &mut usize) { while *i < b.len() && b[*i].is_ascii_whitespace() { *i += 1; } }
    fn parse_one(b: &[u8], i: &mut usize) -> Result<Val, String> {
        ws(b, i);
        if *i >= b.len() { return Err("empty value".into()); }
        match b[*i] {
            b'[' => {
                *i += 1;
                let mut items = Vec::new();
                loop {
                    ws(b, i);
                    if *i < b.len() && b[*i] == b']' { *i += 1; return Ok(Val::Agg(items)); }
                    items.push(parse_one(b, i)?);
                    ws(b, i);
                    if *i < b.len() && b[*i] == b',' { *i += 1; }
                    else if *i < b.len() && b[*i] == b']' { *i += 1; return Ok(Val::Agg(items)); }
                    else { return Err("expected ',' or ']' in aggregate".into()); }
                }
            }
            b'"' => {
                *i += 1;
                let mut s = String::new();
                while *i < b.len() {
                    if b[*i] == b'"' {
                        if *i + 1 < b.len() && b[*i + 1] == b'"' { s.push('"'); *i += 2; continue; }
                        *i += 1;
                        return Ok(Val::Str(s));
                    }
                    s.push(b[*i] as char);
                    *i += 1;
                }
                Err("unterminated string".into())
            }
            c if c == b'-' || c == b'+' || c.is_ascii_digit() || c == b'.' => {
                let start = *i;
                if matches!(b[*i], b'-' | b'+') { *i += 1; }
                while *i < b.len() && matches!(b[*i], b'0'..=b'9' | b'.' | b'e' | b'E') {
                    if matches!(b[*i], b'e' | b'E') && *i + 1 < b.len() && matches!(b[*i + 1], b'+' | b'-') { *i += 2; continue; }
                    *i += 1;
                }
                let s = std::str::from_utf8(&b[start..*i]).unwrap_or("");
                s.parse::<f64>().map(Val::Num).map_err(|_| format!("invalid number '{s}'"))
            }
            _ => {
                let start = *i;
                while *i < b.len() && (b[*i].is_ascii_alphanumeric() || b[*i] == b'_') { *i += 1; }
                let word = std::str::from_utf8(&b[start..*i]).unwrap_or("");
                if word.eq_ignore_ascii_case("TRUE") { Ok(Val::Bool(true)) }
                else if word.eq_ignore_ascii_case("FALSE") { Ok(Val::Bool(false)) }
                else { Err(format!("invalid RAPID literal '{word}'")) }
            }
        }
    }
    let val = parse_one(b, &mut i)?;
    ws(b, &mut i);
    if i < b.len() { return Err(format!("trailing characters: '{}'", &src[i..])); }
    Ok(val)
}
