//! JavaScript-compatible formatting helpers.
//!
//! The TypeScript checker compares strings produced by `JSON.stringify`,
//! `String(value)` and `Number.prototype.toString`, so the Rust port has to
//! produce byte-identical text for the same JSON values.

use serde_json::Value;

/// `Number.prototype.toString()` for finite and non-finite doubles.
pub fn number_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".to_string();
    }
    if x == 0.0 {
        return "0".to_string();
    }
    if x.is_infinite() {
        return if x > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    let neg = x < 0.0;
    // `{:e}` yields the shortest round-trip digits, e.g. "1.2345e-7".
    let sci = format!("{:e}", x.abs());
    let (mant, exp) = sci
        .split_once('e')
        .expect("LowerExp always has an exponent");
    let exp: i32 = exp.parse().expect("exponent is an integer");
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    let body = if k <= n && n <= 21 {
        format!("{}{}", digits, "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e = n - 1;
        let sign = if e >= 0 { '+' } else { '-' };
        if k == 1 {
            format!("{}e{}{}", digits, sign, e.abs())
        } else {
            format!("{}.{}e{}{}", &digits[..1], &digits[1..], sign, e.abs())
        }
    };
    if neg {
        format!("-{body}")
    } else {
        body
    }
}

fn json_number(n: &serde_json::Number) -> String {
    match n.as_f64() {
        Some(f) if f.is_finite() => number_to_string(f),
        _ => "null".to_string(),
    }
}

fn quote_into(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// True when `key` is a canonical array index ("0", "17", not "01"), which
/// JavaScript enumerates before all other own keys, in ascending order.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|v| *v != u32::MAX)
}

/// Object keys in JavaScript own-property order.
pub fn js_key_order(map: &serde_json::Map<String, Value>) -> Vec<&String> {
    let mut indices: Vec<(u32, &String)> = Vec::new();
    let mut others: Vec<&String> = Vec::new();
    for key in map.keys() {
        match array_index(key) {
            Some(i) => indices.push((i, key)),
            None => others.push(key),
        }
    }
    indices.sort_by_key(|(i, _)| *i);
    indices.into_iter().map(|(_, k)| k).chain(others).collect()
}

fn stringify_into(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&json_number(n)),
        Value::String(s) => quote_into(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stringify_into(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, key) in js_key_order(map).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                quote_into(out, key);
                out.push(':');
                stringify_into(out, &map[key.as_str()]);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify(value)` for a value produced by `JSON.parse`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    stringify_into(&mut out, value);
    out
}

pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{09}'
            | '\u{0a}'
            | '\u{0b}'
            | '\u{0c}'
            | '\u{0d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `String.prototype.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

/// `Number.parseInt(value, 10)`; `None` stands for `NaN`.
pub fn parse_int(value: &str) -> Option<f64> {
    let s = value.trim_start_matches(is_js_whitespace);
    let (neg, rest) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let v: f64 = digits.parse().ok()?;
    Some(if neg { -v } else { v })
}

/// `Number(value)` for a string; `None` stands for `NaN`.
pub fn to_number(value: &str) -> Option<f64> {
    let s = value.trim_matches(is_js_whitespace);
    if s.is_empty() {
        return Some(0.0);
    }
    let radix = |p: &str| -> Option<u32> {
        match p {
            "0x" | "0X" => Some(16),
            "0o" | "0O" => Some(8),
            "0b" | "0B" => Some(2),
            _ => None,
        }
    };
    if s.len() > 2 {
        if let Some(r) = radix(&s[..2]) {
            let digits = &s[2..];
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(r)) {
                return None;
            }
            let mut acc = 0f64;
            for c in digits.chars() {
                acc = acc * r as f64 + c.to_digit(r).unwrap() as f64;
            }
            return Some(acc);
        }
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned == "Infinity" {
        return Some(if s.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    // StrDecimalLiteral: digits [. digits] [e[+-]digits] | . digits [exp]
    let bytes = unsigned.as_bytes();
    let mut i = 0;
    let int_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_len = i - int_start;
    let mut frac_len = 0;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let fs = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        frac_len = i - fs;
    }
    if int_len == 0 && frac_len == 0 {
        return None;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let es = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == es {
            return None;
        }
    }
    if i != bytes.len() {
        return None;
    }
    s.parse::<f64>().ok()
}

/// `Number.isSafeInteger(x)`.
pub fn is_safe_integer(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0 && x.abs() <= 9_007_199_254_740_991.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_match_javascript() {
        let cases = [
            (1.0, "1"),
            (-1.5, "-1.5"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (123456789.125, "123456789.125"),
            (1.5e-10, "1.5e-10"),
            (2.5e25, "2.5e+25"),
        ];
        for (input, expected) in cases {
            assert_eq!(number_to_string(input), expected, "{input}");
        }
    }

    #[test]
    fn stringify_matches_javascript_ordering_and_escaping() {
        let v: Value =
            serde_json::from_str(r#"{"b":1.0,"2":"x","1":[true,null],"a":"q\"\n\u0001"}"#).unwrap();
        assert_eq!(
            stringify(&v),
            r#"{"1":[true,null],"2":"x","b":1,"a":"q\"\n\u0001"}"#
        );
        assert_eq!(
            stringify(&json!(12345678901234567890u64)),
            "12345678901234567000"
        );
    }

    #[test]
    fn number_coercion_matches_javascript() {
        assert_eq!(to_number(""), Some(0.0));
        assert_eq!(to_number(" 10 "), Some(10.0));
        assert_eq!(to_number("1e3"), Some(1000.0));
        assert_eq!(to_number("0x10"), Some(16.0));
        assert_eq!(to_number("inf"), None);
        assert_eq!(to_number("12abc"), None);
        assert_eq!(parse_int(" 42abc"), Some(42.0));
        assert_eq!(parse_int("abc"), None);
        assert_eq!(parse_int("-5"), Some(-5.0));
    }
}
