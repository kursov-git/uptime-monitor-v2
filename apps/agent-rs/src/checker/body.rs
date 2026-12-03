//! Response body model and assertions. Ported from `packages/checker/src/bodyAssertions.ts`
//! plus axios' default `transformResponse` (JSON-parse when possible).
//!
//! All string work is on UTF-16 code units with JavaScript JSON semantics
//! (`crate::jsjson`), so regexes, `includes` and JSON values behave as in V8.

use crate::jsjson::{self, includes, lossy, utf16, JsRegExp, JsString, JsValue};

/// What `response.data` is in axios: parsed JSON (non-string) or text.
#[derive(Debug, Clone, PartialEq)]
pub enum ResponseBody {
    Text(JsString),
    Json(JsValue),
}

impl ResponseBody {
    /// axios: decode UTF-8 (lossy), strip BOM, then `JSON.parse` if it parses.
    pub fn from_bytes(bytes: &[u8]) -> Self {
        let text = String::from_utf8_lossy(bytes);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        Self::from_text(text)
    }

    pub fn from_text(text: &str) -> Self {
        if text.is_empty() {
            return ResponseBody::Text(Vec::new());
        }
        match jsjson::parse(text) {
            Some(JsValue::String(s)) => ResponseBody::Text(s),
            Some(v) => ResponseBody::Json(v),
            None => ResponseBody::Text(utf16(text)),
        }
    }

    /// `typeof data === 'string' ? data : JSON.stringify(data)`.
    pub fn as_body_string(&self) -> JsString {
        match self {
            ResponseBody::Text(s) => s.clone(),
            ResponseBody::Json(v) => jsjson::stringify(v),
        }
    }
}

/// `new RegExp(pattern)` (no flags).
pub fn js_regex(pattern: &str) -> Result<JsRegExp, regress::Error> {
    JsRegExp::new(pattern, "")
}

enum PathValue<'a> {
    Value(&'a JsValue),
    /// `array.length` is reachable through `part in current` in TS.
    Length(usize),
}

fn json_path_value<'a>(input: &'a JsValue, path: &str) -> Option<PathValue<'a>> {
    // path.replace(/\[(\d+)\]/g, '.$1')
    let mut normalized = String::with_capacity(path.len());
    let chars: Vec<char> = path.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 1 && j < chars.len() && chars[j] == ']' {
                normalized.push('.');
                normalized.extend(&chars[i + 1..j]);
                i = j + 1;
                continue;
            }
        }
        normalized.push(chars[i]);
        i += 1;
    }

    let mut current = PathValue::Value(input);
    for part in normalized
        .split('.')
        .map(crate::jsfmt::js_trim)
        .filter(|p| !p.is_empty())
    {
        let PathValue::Value(value) = current else {
            return None; // a number has no properties we model
        };
        match value {
            JsValue::Null => return None,
            JsValue::Array(items) if part.bytes().all(|b| b.is_ascii_digit()) => {
                let idx = part.parse::<usize>().ok()?;
                current = PathValue::Value(items.get(idx)?);
            }
            JsValue::Array(items) if part == "length" => current = PathValue::Length(items.len()),
            JsValue::Object(_) => current = PathValue::Value(value.get(&utf16(part))?),
            _ => return None,
        }
    }
    Some(current)
}

/// Parity: `evaluateBodyAssertion(body, expectedBody, bodyAssertionType, bodyAssertionPath)`.
pub fn evaluate_body_assertion(
    body: &ResponseBody,
    expected_body: Option<&str>,
    body_assertion_type: Option<&str>,
    body_assertion_path: Option<&str>,
) -> Option<String> {
    let expected = expected_body.filter(|e| !e.is_empty());
    let assertion_type = match body_assertion_type.filter(|t| !t.is_empty()) {
        Some(t) => t,
        None if expected.is_some() => "AUTO",
        None => "NONE",
    };
    let expected = expected?;
    if assertion_type == "NONE" {
        return None;
    }

    let expected16 = utf16(expected);
    let body_str = body.as_body_string();

    match assertion_type {
        "CONTAINS" => {
            if includes(&body_str, &expected16) {
                None
            } else {
                Some(format!("Body does not contain: {expected}"))
            }
        }
        "REGEX" => match js_regex(expected) {
            Ok(re) if re.test(&body_str) => None,
            Ok(_) => Some(format!("Body does not match regex: {expected}")),
            Err(_) => Some(format!("Invalid regex: {expected}")),
        },
        "JSON_PATH_EQUALS" | "JSON_PATH_CONTAINS" => {
            let path = body_assertion_path
                .map(crate::jsfmt::js_trim)
                .filter(|p| !p.is_empty());
            let Some(path) = path else {
                return Some("JSON path assertion requires a path".into());
            };
            let root = match body {
                ResponseBody::Json(v @ (JsValue::Object(_) | JsValue::Array(_))) => v,
                _ => return Some("Response body is not valid JSON for JSON path assertion".into()),
            };
            let Some(value) = json_path_value(root, path) else {
                return Some(format!("JSON path not found: {path}"));
            };
            let value_str: JsString = match value {
                PathValue::Value(JsValue::String(s)) => s.clone(),
                PathValue::Value(v) => jsjson::stringify(v),
                PathValue::Length(n) => utf16(&n.to_string()),
            };
            if assertion_type == "JSON_PATH_EQUALS" {
                if value_str == expected16 {
                    None
                } else {
                    Some(format!(
                        "JSON path {path} expected {expected}, got {}",
                        lossy(&value_str)
                    ))
                }
            } else if includes(&value_str, &expected16) {
                None
            } else {
                Some(format!("JSON path {path} does not contain: {expected}"))
            }
        }
        // AUTO and any unknown value.
        _ => match js_regex(expected) {
            Ok(re) if re.test(&body_str) => None,
            Ok(_) => Some(format!("Body does not match pattern: {expected}")),
            Err(_) if includes(&body_str, &expected16) => None,
            Err(_) => Some(format!("Body does not contain: {expected}")),
        },
    }
}
