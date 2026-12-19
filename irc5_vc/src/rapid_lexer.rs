//! Tolerant ABB RAPID lexer with line tracking for exact PP and syntax errors.

#[derive(Clone, Debug, PartialEq)]
pub enum Tok {
    Id(String),
    Num(f64),
    Str(String),
    Sym(String),
    Eof,
}

#[derive(Clone, Debug)]
pub struct Token {
    pub kind: Tok,
    pub line: usize,
}

pub fn tokenize(src: &str) -> (Vec<Token>, Vec<(usize, String)>) {
    let b = src.as_bytes();
    let mut i = 0;
    let mut line = 1usize;
    let mut out = Vec::new();
    let mut errs = Vec::new();

    while i < b.len() {
        let c = b[i];
        if c == b'\n' {
            line += 1;
            i += 1;
            continue;
        }
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == b'!' {
            while i < b.len() && b[i] != b'\n' { i += 1; }
            continue;
        }
        if c == b'"' {
            let start_line = line;
            i += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < b.len() {
                if b[i] == b'"' {
                    if i + 1 < b.len() && b[i + 1] == b'"' {
                        s.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                if b[i] == b'\n' { line += 1; }
                s.push(b[i] as char);
                i += 1;
            }
            if !closed { errs.push((start_line, "Unterminated string literal".into())); }
            out.push(Token { kind: Tok::Str(s), line: start_line });
            continue;
        }
        if c.is_ascii_digit() || (c == b'.' && i + 1 < b.len() && b[i + 1].is_ascii_digit()) {
            let start = i;
            let mut has_dot = c == b'.';
            i += 1;
            while i < b.len() {
                if b[i].is_ascii_digit() { i += 1; }
                else if b[i] == b'.' && !has_dot { has_dot = true; i += 1; }
                else if matches!(b[i], b'e' | b'E') {
                    i += 1;
                    if i < b.len() && matches!(b[i], b'+' | b'-') { i += 1; }
                    while i < b.len() && b[i].is_ascii_digit() { i += 1; }
                    break;
                } else { break; }
            }
            let text = &src[start..i];
            match text.parse::<f64>() {
                Ok(v) => out.push(Token { kind: Tok::Num(v), line }),
                Err(_) => {
                    errs.push((line, format!("Invalid numeric literal '{text}'")));
                    out.push(Token { kind: Tok::Num(0.0), line });
                }
            }
            continue;
        }
        if c.is_ascii_alphabetic() || c == b'_' {
            let start = i;
            i += 1;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') { i += 1; }
            out.push(Token { kind: Tok::Id(src[start..i].to_string()), line });
            continue;
        }
        // Two-character symbols
        if i + 1 < b.len() {
            let two = &src[i..i + 2];
            if matches!(two, ":=" | "<>" | "<=" | ">=") {
                out.push(Token { kind: Tok::Sym(two.to_string()), line });
                i += 2;
                continue;
            }
        }
        // Single-character symbols
        let ch = c as char;
        if matches!(ch, ';' | ',' | ':' | '(' | ')' | '[' | ']' | '{' | '}' | '.' | '\\' | '+' | '-' | '*' | '/' | '=' | '<' | '>') {
            out.push(Token { kind: Tok::Sym(ch.to_string()), line });
            i += 1;
            continue;
        }
        errs.push((line, format!("Unexpected character '{ch}'")));
        i += 1;
    }
    out.push(Token { kind: Tok::Eof, line });
    (out, errs)
}
