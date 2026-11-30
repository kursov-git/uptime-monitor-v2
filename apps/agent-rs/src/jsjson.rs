//! JavaScript-faithful `JSON.parse` / `JSON.stringify` / `String()` for the
//! values the checker inspects (response bodies, login payloads, headers).
//!
//! Strings are UTF-16 code units, as in JS, so escaped lone surrogates
//! (`"\ud800"`) survive; numbers are f64, so `1e400` parses to Infinity and
//! stringifies to `null`; duplicate keys keep their first position and the
//! last value. serde_json can represent neither, which made valid JS JSON
//! fall back to text (review finding P2-2).

use crate::jsfmt;

pub type JsString = Vec<u16>;

#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Array(Vec<JsValue>),
    /// Own properties in insertion order (keys unique).
    Object(Vec<(JsString, JsValue)>),
}

/// Nesting deeper than this is treated as a parse failure (V8 goes deeper,
/// but recursion here must stay well inside the thread stack).
const MAX_DEPTH: usize = 512;

pub fn utf16(s: &str) -> JsString {
    s.encode_utf16().collect()
}

pub fn lossy(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

impl JsValue {
    pub fn get(&self, key: &[u16]) -> Option<&JsValue> {
        match self {
            JsValue::Object(props) => props.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
}

struct Parser<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }

    fn eat(&mut self, lit: &[u8]) -> Option<()> {
        if self.s[self.i..].starts_with(lit) {
            self.i += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn value(&mut self, depth: usize) -> Option<JsValue> {
        if depth > MAX_DEPTH {
            return None;
        }
        self.ws();
        match *self.s.get(self.i)? {
            b'n' => self.eat(b"null").map(|_| JsValue::Null),
            b't' => self.eat(b"true").map(|_| JsValue::Bool(true)),
            b'f' => self.eat(b"false").map(|_| JsValue::Bool(false)),
            b'"' => self.string().map(JsValue::String),
            b'[' => {
                self.i += 1;
                let mut items = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Some(JsValue::Array(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    self.ws();
                    match *self.s.get(self.i)? {
                        b',' => self.i += 1,
                        b']' => {
                            self.i += 1;
                            return Some(JsValue::Array(items));
                        }
                        _ => return None,
                    }
                }
            }
            b'{' => {
                self.i += 1;
                let mut props: Vec<(JsString, JsValue)> = Vec::new();
                self.ws();
                if self.s.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Some(JsValue::Object(props));
                }
                loop {
                    self.ws();
                    if self.s.get(self.i) != Some(&b'"') {
                        return None;
                    }
                    let key = self.string()?;
                    self.ws();
                    if self.s.get(self.i) != Some(&b':') {
                        return None;
                    }
                    self.i += 1;
                    let value = self.value(depth + 1)?;
                    match props.iter_mut().find(|(k, _)| *k == key) {
                        Some((_, v)) => *v = value,
                        None => props.push((key, value)),
                    }
                    self.ws();
                    match *self.s.get(self.i)? {
                        b',' => self.i += 1,
                        b'}' => {
                            self.i += 1;
                            return Some(JsValue::Object(props));
                        }
                        _ => return None,
                    }
                }
            }
            b'-' | b'0'..=b'9' => self.number().map(JsValue::Number),
            _ => None,
        }
    }

    fn number(&mut self) -> Option<f64> {
        let start = self.i;
        let digits = |p: &mut Self| {
            let s = p.i;
            while p.i < p.s.len() && p.s[p.i].is_ascii_digit() {
                p.i += 1;
            }
            p.i - s
        };
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        match self.s.get(self.i) {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                digits(self);
            }
            _ => return None,
        }
        if self.s.get(self.i) == Some(&b'.') {
            self.i += 1;
            if digits(self) == 0 {
                return None;
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if digits(self) == 0 {
                return None;
            }
        }
        // Rust's float parsing is correctly rounded like JS; overflow -> inf.
        std::str::from_utf8(&self.s[start..self.i])
            .ok()?
            .parse()
            .ok()
    }

    fn hex4(&mut self) -> Option<u16> {
        let h = self.s.get(self.i..self.i + 4)?;
        // from_str_radix alone would accept "+123" (review round 2, P3-1).
        if !h.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        self.i += 4;
        u16::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()
    }

    fn string(&mut self) -> Option<JsString> {
        self.i += 1; // opening quote
        let mut out: JsString = Vec::new();
        loop {
            let b = *self.s.get(self.i)?;
            match b {
                b'"' => {
                    self.i += 1;
                    return Some(out);
                }
                b'\\' => {
                    self.i += 1;
                    let e = *self.s.get(self.i)?;
                    self.i += 1;
                    match e {
                        b'"' => out.push(0x22),
                        b'\\' => out.push(0x5c),
                        b'/' => out.push(0x2f),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0c),
                        b'n' => out.push(0x0a),
                        b'r' => out.push(0x0d),
                        b't' => out.push(0x09),
                        b'u' => out.push(self.hex4()?),
                        _ => return None,
                    }
                }
                0x00..=0x1f => return None,
                _ => {
                    // Copy one UTF-8 scalar (input is valid UTF-8 text).
                    let len = match b {
                        0x00..=0x7f => 1,
                        0xc0..=0xdf => 2,
                        0xe0..=0xef => 3,
                        _ => 4,
                    };
                    let ch = std::str::from_utf8(self.s.get(self.i..self.i + len)?).ok()?;
                    out.extend(ch.encode_utf16());
                    self.i += len;
                }
            }
        }
    }
}

/// `JSON.parse(text)`; `None` where JS would throw.
pub fn parse(text: &str) -> Option<JsValue> {
    let mut p = Parser {
        s: text.as_bytes(),
        i: 0,
    };
    let v = p.value(0)?;
    p.ws();
    (p.i == p.s.len()).then_some(v)
}

fn hex_escape(out: &mut JsString, unit: u16) {
    out.extend(utf16(&format!("\\u{unit:04x}")));
}

fn quote_into(out: &mut JsString, s: &[u16]) {
    out.push(0x22);
    let mut i = 0;
    while i < s.len() {
        let u = s[i];
        match u {
            0x22 => out.extend(utf16("\\\"")),
            0x5c => out.extend(utf16("\\\\")),
            0x08 => out.extend(utf16("\\b")),
            0x0c => out.extend(utf16("\\f")),
            0x0a => out.extend(utf16("\\n")),
            0x0d => out.extend(utf16("\\r")),
            0x09 => out.extend(utf16("\\t")),
            0x00..=0x1f => hex_escape(out, u),
            0xd800..=0xdbff if s.get(i + 1).is_some_and(|n| (0xdc00..=0xdfff).contains(n)) => {
                out.push(u);
                out.push(s[i + 1]);
                i += 1;
            }
            // Lone surrogates: well-formed JSON.stringify (ES2019) escapes them.
            0xd800..=0xdfff => hex_escape(out, u),
            _ => out.push(u),
        }
        i += 1;
    }
    out.push(0x22);
}

/// Canonical array index ("0", "17", not "01"): enumerated first, ascending.
fn array_index(key: &[u16]) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key[0] == u16::from(b'0')) || key.len() > 10 {
        return None;
    }
    let mut v: u64 = 0;
    for &u in key {
        if !(0x30..=0x39).contains(&u) {
            return None;
        }
        v = v * 10 + u64::from(u - 0x30);
    }
    (v < u64::from(u32::MAX)).then_some(v as u32)
}

/// Own keys in JavaScript enumeration order.
pub fn key_order(props: &[(JsString, JsValue)]) -> Vec<&(JsString, JsValue)> {
    let mut indexed: Vec<(u32, &(JsString, JsValue))> = Vec::new();
    let mut others = Vec::new();
    for p in props {
        match array_index(&p.0) {
            Some(i) => indexed.push((i, p)),
            None => others.push(p),
        }
    }
    indexed.sort_by_key(|(i, _)| *i);
    indexed.into_iter().map(|(_, p)| p).chain(others).collect()
}

fn stringify_into(out: &mut JsString, v: &JsValue) {
    match v {
        JsValue::Null => out.extend(utf16("null")),
        JsValue::Bool(b) => out.extend(utf16(if *b { "true" } else { "false" })),
        JsValue::Number(n) if n.is_finite() => out.extend(utf16(&jsfmt::number_to_string(*n))),
        JsValue::Number(_) => out.extend(utf16("null")),
        JsValue::String(s) => quote_into(out, s),
        JsValue::Array(items) => {
            out.push(u16::from(b'['));
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(u16::from(b','));
                }
                stringify_into(out, item);
            }
            out.push(u16::from(b']'));
        }
        JsValue::Object(props) => {
            out.push(u16::from(b'{'));
            for (i, (k, val)) in key_order(props).into_iter().enumerate() {
                if i > 0 {
                    out.push(u16::from(b','));
                }
                quote_into(out, k);
                out.push(u16::from(b':'));
                stringify_into(out, val);
            }
            out.push(u16::from(b'}'));
        }
    }
}

/// `JSON.stringify(value)` as UTF-16.
pub fn stringify(v: &JsValue) -> JsString {
    let mut out = Vec::new();
    stringify_into(&mut out, v);
    out
}

/// `String(value)`.
pub fn to_js_string(v: &JsValue) -> JsString {
    match v {
        JsValue::Null => utf16("null"),
        JsValue::Bool(b) => utf16(if *b { "true" } else { "false" }),
        JsValue::Number(n) => utf16(&jsfmt::number_to_string(*n)),
        JsValue::String(s) => s.clone(),
        JsValue::Array(items) => {
            let mut out = Vec::new();
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(u16::from(b','));
                }
                if *item != JsValue::Null {
                    out.extend(to_js_string(item));
                }
            }
            out
        }
        JsValue::Object(_) => utf16("[object Object]"),
    }
}

/// JavaScript truthiness.
pub fn is_truthy(v: &JsValue) -> bool {
    match v {
        JsValue::Null => false,
        JsValue::Bool(b) => *b,
        JsValue::Number(n) => *n != 0.0 && !n.is_nan(),
        JsValue::String(s) => !s.is_empty(),
        JsValue::Array(_) | JsValue::Object(_) => true,
    }
}

/// `haystack.includes(needle)` on code units.
pub fn includes(haystack: &[u16], needle: &[u16]) -> bool {
    needle.is_empty() || haystack.windows(needle.len()).any(|w| w == needle)
}

/// `new RegExp(pattern)` with JS non-unicode semantics: the subject is
/// matched as UTF-16 code units (review finding P2-1).
pub struct JsRegExp(regress::Regex);

impl JsRegExp {
    pub fn new(pattern: &str, flags: &str) -> Result<Self, regress::Error> {
        // Without the `u` flag JS parses the pattern as UTF-16 code units too:
        // a literal astral character is two units (review round 2, P2-1).
        regress::Regex::from_unicode(pattern.encode_utf16().map(u32::from), flags).map(JsRegExp)
    }

    /// `regex.test(subject)`.
    pub fn test(&self, subject: &[u16]) -> bool {
        self.0.find_from_ucs2(subject, 0).next().is_some()
    }

    /// `regex.exec(subject)?.[group]`.
    pub fn group(&self, subject: &[u16], group: usize) -> Option<JsString> {
        let m = self.0.find_from_ucs2(subject, 0).next()?;
        m.group(group).map(|r| subject[r].to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &JsValue) -> String {
        lossy(&stringify(v))
    }

    #[test]
    fn parses_what_javascript_accepts() {
        let v = parse(r#"{"status":"ok","text":"\ud800","n":1e400,"m":-0,"a":1,"a":2}"#).unwrap();
        assert_eq!(v.get(&utf16("status")), Some(&JsValue::String(utf16("ok"))));
        assert_eq!(v.get(&utf16("text")), Some(&JsValue::String(vec![0xd800])));
        assert_eq!(
            s(&v),
            r#"{"status":"ok","text":"\ud800","n":null,"m":0,"a":2}"#
        );
        assert_eq!(
            s(&parse(r#"{"b":1,"2":2,"1":[1.50,"\ud83d\ude00"]}"#).unwrap()),
            "{\"1\":[1.5,\"😀\"],\"2\":2,\"b\":1}"
        );
    }

    #[test]
    fn rejects_what_javascript_rejects() {
        for bad in [
            "\"\\u+123\"",
            "\"\\u-123\"",
            "\"\\u12\"",
            "",
            " ",
            "{",
            "[1,]",
            "{\"a\":1,}",
            "01",
            "1.",
            ".5",
            "+1",
            "\"\t\"",
            "'a'",
            "NaN",
            "\"\\x\"",
            "[1] x",
        ] {
            assert_eq!(parse(bad), None, "{bad:?}");
        }
        let deep = "[".repeat(MAX_DEPTH + 2) + &"]".repeat(MAX_DEPTH + 2);
        assert_eq!(parse(&deep), None);
    }

    #[test]
    fn regex_matches_code_units() {
        let emoji = utf16("😀");
        assert!(!JsRegExp::new("^.$", "").unwrap().test(&emoji));
        assert!(JsRegExp::new("^..$", "").unwrap().test(&emoji));
        assert_eq!(
            JsRegExp::new("t=(.)", "").unwrap().group(&utf16("t=😀"), 1),
            Some(vec![0xd83d])
        );
        // Literal astral characters in the pattern are two code units as well.
        assert!(JsRegExp::new("😀", "").unwrap().test(&emoji));
        assert!(JsRegExp::new("^😀+$", "").unwrap().test(&emoji));
        assert!(!JsRegExp::new("^[😀]$", "").unwrap().test(&emoji));
        assert!(JsRegExp::new("^[😀]+$", "").unwrap().test(&emoji));
        assert_eq!(
            JsRegExp::new("t=(😀)", "")
                .unwrap()
                .group(&utf16("t=😀!"), 1),
            Some(emoji.clone())
        );
    }
}
