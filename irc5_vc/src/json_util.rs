//! Zero-dependency JSON writer/parser, URL/form decoding, and ABB RWS HAL helpers.

use std::collections::HashMap;

pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn fmt_f64(v: f64) -> String {
    if !v.is_finite() { return "0".into(); }
    if (v - v.round()).abs() < 1e-9 && v.abs() < 1e12 {
        format!("{}", v.round() as i64)
    } else {
        let s = format!("{:.6}", v);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

pub fn json_obj(fields: &[(&str, String)]) -> String {
    let mut out = String::from("{");
    for (i, (k, v)) in fields.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push_str(&json_escape(k));
        out.push(':');
        out.push_str(v);
    }
    out.push('}');
    out
}

pub fn json_arr(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, it) in items.iter().enumerate() {
        if i > 0 { out.push(','); }
        out.push_str(it);
    }
    out.push(']');
    out
}

/// Build an ABB RWS 1.0 JSON HAL envelope: `{"_title": title, "_embedded": {"_state": [...]}}`.
pub fn rws_hal(title: &str, states: &[String]) -> String {
    json_obj(&[
        ("_title", json_escape(title)),
        ("_embedded", json_obj(&[("_state", json_arr(states))])),
    ])
}

/// Build an ABB RWS 1.0 status/error JSON body parsed by `backend/parsers.py:parse_rws_status`.
pub fn rws_status(code: i32, msg: &str) -> String {
    rws_hal("status", &[json_obj(&[
        ("_type", json_escape("status")),
        ("code", code.to_string()),
        ("msg", json_escape(msg)),
    ])])
}

pub fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn parse_form(body: &str) -> Vec<(String, String)> {
    body.split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (pct_decode(k), pct_decode(v)),
            None => (pct_decode(pair), String::new()),
        })
        .collect()
}

pub fn parse_query(q: &str) -> HashMap<String, String> {
    parse_form(q).into_iter().collect()
}

// ---- Minimal JSON parser (used for compressed `.irc5vc` snapshot restore) ----

#[derive(Clone, Debug)]
pub enum JVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(HashMap<String, JVal>),
}

impl JVal {
    pub fn as_str(&self) -> Option<&str> { if let JVal::Str(s) = self { Some(s) } else { None } }
    pub fn as_f64(&self) -> Option<f64> { if let JVal::Num(n) = self { Some(*n) } else { None } }
    pub fn as_arr(&self) -> Option<&[JVal]> { if let JVal::Arr(a) = self { Some(a) } else { None } }
    pub fn as_obj(&self) -> Option<&HashMap<String, JVal>> { if let JVal::Obj(o) = self { Some(o) } else { None } }
}

pub fn parse_json(src: &str) -> Result<JVal, String> {
    let mut p = JParser { b: src.as_bytes(), i: 0 };
    p.ws();
    let v = p.val()?;
    Ok(v)
}

struct JParser<'a> { b: &'a [u8], i: usize }

impl<'a> JParser<'a> {
    fn ws(&mut self) { while self.i < self.b.len() && self.b[self.i].is_ascii_whitespace() { self.i += 1; } }
    fn peek(&self) -> Option<u8> { self.b.get(self.i).copied() }
    fn val(&mut self) -> Result<JVal, String> {
        self.ws();
        match self.peek() {
            Some(b'"') => self.str_val().map(JVal::Str),
            Some(b'[') => self.arr_val(),
            Some(b'{') => self.obj_val(),
            Some(b't') if self.b[self.i..].starts_with(b"true") => { self.i += 4; Ok(JVal::Bool(true)) }
            Some(b'f') if self.b[self.i..].starts_with(b"false") => { self.i += 5; Ok(JVal::Bool(false)) }
            Some(b'n') if self.b[self.i..].starts_with(b"null") => { self.i += 4; Ok(JVal::Null) }
            Some(c) if c == b'-' || c.is_ascii_digit() => self.num_val(),
            _ => Err(format!("Unexpected JSON token at byte {}", self.i)),
        }
    }
    fn str_val(&mut self) -> Result<String, String> {
        self.i += 1;
        let mut s = String::new();
        while self.i < self.b.len() {
            let c = self.b[self.i];
            self.i += 1;
            if c == b'"' { return Ok(s); }
            if c == b'\\' && self.i < self.b.len() {
                let e = self.b[self.i];
                self.i += 1;
                match e {
                    b'"' => s.push('"'),
                    b'\\' => s.push('\\'),
                    b'/' => s.push('/'),
                    b'n' => s.push('\n'),
                    b'r' => s.push('\r'),
                    b't' => s.push('\t'),
                    b'u' if self.i + 4 <= self.b.len() => {
                        let hex = std::str::from_utf8(&self.b[self.i..self.i + 4]).unwrap_or("0");
                        self.i += 4;
                        if let Ok(cp) = u32::from_str_radix(hex, 16) {
                            if let Some(ch) = char::from_u32(cp) { s.push(ch); }
                        }
                    }
                    other => s.push(other as char),
                }
            } else {
                let start = self.i - 1;
                while self.i < self.b.len() && self.b[self.i] != b'"' && self.b[self.i] != b'\\' { self.i += 1; }
                s.push_str(&String::from_utf8_lossy(&self.b[start..self.i]));
            }
        }
        Err("Unterminated JSON string".into())
    }
    fn num_val(&mut self) -> Result<JVal, String> {
        let start = self.i;
        while self.i < self.b.len() && matches!(self.b[self.i], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
            self.i += 1;
        }
        let s = std::str::from_utf8(&self.b[start..self.i]).unwrap_or("0");
        s.parse::<f64>().map(JVal::Num).map_err(|e| format!("Bad JSON number {s}: {e}"))
    }
    fn arr_val(&mut self) -> Result<JVal, String> {
        self.i += 1;
        let mut out = Vec::new();
        loop {
            self.ws();
            if self.peek() == Some(b']') { self.i += 1; return Ok(JVal::Arr(out)); }
            out.push(self.val()?);
            self.ws();
            if self.peek() == Some(b',') { self.i += 1; }
            else if self.peek() == Some(b']') { self.i += 1; return Ok(JVal::Arr(out)); }
            else { return Err(format!("Expected ',' or ']' at {}", self.i)); }
        }
    }
    fn obj_val(&mut self) -> Result<JVal, String> {
        self.i += 1;
        let mut out = HashMap::new();
        loop {
            self.ws();
            if self.peek() == Some(b'}') { self.i += 1; return Ok(JVal::Obj(out)); }
            let k = self.str_val()?;
            self.ws();
            if self.peek() != Some(b':') { return Err(format!("Expected ':' at {}", self.i)); }
            self.i += 1;
            let v = self.val()?;
            out.insert(k, v);
            self.ws();
            if self.peek() == Some(b',') { self.i += 1; }
            else if self.peek() == Some(b'}') { self.i += 1; return Ok(JVal::Obj(out)); }
            else { return Err(format!("Expected ',' or '}}' at {}", self.i)); }
        }
    }
}
