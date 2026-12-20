use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, HOST, ORIGIN, REFERER, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::pool::WorkerPool;

const SEC_FETCH_SITE_HEADER: &str = "sec-fetch-site";

/// JSON-RPC error code returned when the optional bearer/query token is missing
/// or wrong.
pub const AUTH_ERROR_CODE: i64 = -32001;

/// Reports the effective authentication mode without exposing the token itself.
pub fn auth_mode(auth_token: Option<&str>) -> &'static str {
    match auth_token {
        Some(token) if !token.trim().is_empty() => "token",
        _ => "loopback-only",
    }
}

/// Extracts a single `Authorization: Bearer <token>` credential. The scheme is
/// compared case-insensitively; duplicate Authorization headers are rejected.
pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let mut values = headers.get_all(AUTHORIZATION).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    let text = value.to_str().ok()?.trim();
    let (scheme, token) = text.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// Decodes `%XX` escapes and `+` as space (form/URLSearchParams compatible)
/// into a UTF-8 string, replacing invalid byte sequences lossily.
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = |b: u8| -> Option<u8> {
                    match b {
                        b'0'..=b'9' => Some(b - b'0'),
                        b'a'..=b'f' => Some(b - b'a' + 10),
                        b'A'..=b'F' => Some(b - b'A' + 10),
                        _ => None,
                    }
                };
                match (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                    (Some(hi), Some(lo)) => {
                        out.push((hi << 4) | lo);
                        index += 3;
                    }
                    _ => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extracts `?token=<token>` from a raw query string. The first `token` pair
/// wins; empty values are ignored. Percent-encoded values are decoded.
pub fn query_token(query: Option<&str>) -> Option<String> {
    let query = query?;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key == "token" {
            let decoded = percent_decode(value);
            let value = decoded.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Constant-time byte comparison so token validation does not leak the shared
/// prefix length through response timing.
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let max_len = left.len().max(right.len());
    let mut diff = left.len() ^ right.len();
    for index in 0..max_len {
        let left_byte = left.get(index).copied().unwrap_or(0);
        let right_byte = right.get(index).copied().unwrap_or(0);
        diff |= usize::from(left_byte ^ right_byte);
    }
    diff == 0
}

pub fn token_matches(expected: &str, presented: &str) -> bool {
    constant_time_eq(expected.as_bytes(), presented.as_bytes())
}

fn unauthorized_response() -> Response {
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": AUTH_ERROR_CODE, "message": "Unauthorized" },
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    response
}

fn api_unauthorized_response() -> Response {
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "Unauthorized", "code": "unauthorized" })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    response
}

fn token_presented(request: &Request<Body>) -> Option<String> {
    bearer_token(request.headers()).or_else(|| query_token(request.uri().query()))
}

/// Optional MCP credential check. When no `auth_token` is configured the
/// loopback-only policy is unchanged and every request passes through.
pub async fn require_mcp_token(
    State(pool): State<WorkerPool>,
    request: Request,
    next: Next,
) -> Response {
    let Some(expected) = pool.config().auth_token else {
        return next.run(request).await;
    };
    if expected.trim().is_empty() {
        return next.run(request).await;
    }
    match token_presented(&request) {
        Some(token) if token_matches(&expected, &token) => next.run(request).await,
        _ => unauthorized_response(),
    }
}

async fn authorize_api_request(
    auth_token: Option<&str>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let Some(expected) = auth_token.filter(|token| !token.trim().is_empty()) else {
        return next.run(request).await;
    };
    match token_presented(&request) {
        Some(token) if token_matches(expected, &token) => next.run(request).await,
        _ => api_unauthorized_response(),
    }
}

/// Unified REST/WebSocket credential check. Passes through when no token is
/// configured; otherwise accepts Bearer header or `?token=` (percent-decoded).
pub async fn require_api_or_ws_token(
    State(pool): State<WorkerPool>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let expected = pool.config().auth_token;
    authorize_api_request(expected.as_deref(), request, next).await
}

/// Validates an identifier used in paths or storage keys against traversal.
pub fn validate_safe_id<'a>(id: &'a str, field_name: &str) -> Result<&'a str, String> {
    if id.is_empty() || id.len() > 128 {
        return Err(format!("{field_name} must be between 1 and 128 characters"));
    }
    if id.trim() != id {
        return Err(format!(
            "{field_name} must not have leading or trailing whitespace"
        ));
    }
    if id.contains("..") || id.bytes().any(|b| matches!(b, b'/' | b'\\' | b'\0')) {
        return Err(format!("{field_name} contains forbidden path characters"));
    }
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return Err(format!("{field_name} must not be empty"));
    };
    if !first.is_ascii_alphanumeric() {
        return Err(format!(
            "{field_name} must start with an ASCII letter or digit"
        ));
    }
    if !bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')) {
        return Err(format!(
            "{field_name} may only contain ASCII letters, digits, '_', '.' and '-'"
        ));
    }
    Ok(id)
}

pub fn validate_session_id(id: &str) -> Result<&str, String> {
    validate_safe_id(id, "session_id")
}

pub fn validate_batch_id(id: &str) -> Result<&str, String> {
    validate_safe_id(id, "batch_id")
}

pub fn validate_request_id(id: &str) -> Result<&str, String> {
    validate_safe_id(id, "request_id")
}

fn is_sensitive_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
}

fn redact_prefixed(input: &str, needle: &str, require_boundary: bool) -> String {
    let lower = input.to_ascii_lowercase();
    let needle = needle.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find(&needle) {
        let start = cursor + rel;
        let after = start + needle.len();
        if require_boundary && start > 0 && input.as_bytes()[start - 1].is_ascii_alphanumeric() {
            out.push_str(&input[cursor..after]);
            cursor = after;
            continue;
        }
        out.push_str(&input[cursor..start]);
        out.push_str("[REDACTED]");
        let mut end = after;
        if needle.ends_with(':') {
            while end < input.len() && !matches!(input.as_bytes()[end], b'\r' | b'\n') {
                end += 1;
            }
        } else {
            while end < input.len() && is_sensitive_char(input.as_bytes()[end]) {
                end += 1;
            }
        }
        cursor = end;
    }
    out.push_str(&input[cursor..]);
    out
}

/// Redacts common credential patterns from arbitrary text without new crates.
pub fn redact_sensitive_text(input: &str) -> String {
    let mut text = input.to_string();
    for needle in [
        "bearer ",
        "token=",
        "api_key=",
        "x-api-key:",
        "x-api-key=",
        "authorization:",
        "authorization=",
        "cookie:",
        "cookie=",
    ] {
        text = redact_prefixed(&text, needle, false);
    }
    redact_prefixed(&text, "sk-", true)
}

pub fn validate_loopback_host(host: &str) -> Result<IpAddr, String> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Err("bind host must not be empty".to_string());
    }
    if trimmed.eq_ignore_ascii_case("localhost") {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    match trimmed.parse::<IpAddr>() {
        Ok(addr) if addr == IpAddr::V4(Ipv4Addr::LOCALHOST) => Ok(addr),
        Ok(addr) if addr == IpAddr::V6(Ipv6Addr::LOCALHOST) => Ok(addr),
        _ => Err(format!(
            "refusing to bind non-loopback host '{host}'; allowed hosts: 127.0.0.1, ::1, localhost"
        )),
    }
}

fn is_valid_port(port: &str) -> bool {
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(port.parse::<u16>(), Ok(value) if value > 0)
}

fn is_valid_authority_chars(authority: &str) -> bool {
    !authority.is_empty()
        && authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
}

fn is_allowed_host_port(authority: &str) -> bool {
    if !is_valid_authority_chars(authority) {
        return false;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let Some(close) = rest.find(']') else {
            return false;
        };
        let host = &rest[..close];
        let after = &rest[close + 1..];
        if host != "::1" {
            return false;
        }
        return match after {
            "" => true,
            _ => match after.strip_prefix(':') {
                Some(port) => is_valid_port(port),
                None => false,
            },
        };
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let host_ok = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost");
    if !host_ok {
        return false;
    }
    match port {
        None => true,
        Some(value) => !value.contains(':') && is_valid_port(value),
    }
}

pub fn is_allowed_host_header(host: &str) -> bool {
    is_allowed_host_port(host)
}

pub fn is_allowed_origin_header(origin: &str) -> bool {
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
        return false;
    }
    if authority.contains("://") {
        return false;
    }
    is_allowed_host_port(authority)
}

fn forbidden_host_response() -> Response {
    (
        StatusCode::FORBIDDEN,
        "Forbidden: missing or invalid Host header",
    )
        .into_response()
}

pub async fn loopback_security_middleware(req: Request, next: Next) -> Response {
    let headers = req.headers();

    if headers.get_all(HOST).iter().count() > 1 {
        return forbidden_host_response();
    }
    let host_value = match headers.get(HOST) {
        Some(host) => host.to_str().ok().map(str::to_string),
        None => req.uri().authority().map(|a| a.as_str().to_string()),
    };
    let Some(host_str) = host_value else {
        return forbidden_host_response();
    };
    if !is_allowed_host_header(host_str.trim()) {
        return forbidden_host_response();
    }

    if headers.get_all(ORIGIN).iter().count() > 1 {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Some(origin) = headers.get(ORIGIN) {
        let Ok(origin_str) = origin.to_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if !is_allowed_origin_header(origin_str.trim()) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    if headers.get_all(REFERER).iter().count() > 1 {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Some(referer) = headers.get(REFERER) {
        let Ok(referer_str) = referer.to_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let Ok(uri) = referer_str.trim().parse::<axum::http::Uri>() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let Some(scheme) = uri.scheme_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Some(authority) = uri.authority().map(|a| a.as_str()) else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if !is_allowed_host_port(authority) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    if headers.get_all(SEC_FETCH_SITE_HEADER).iter().count() > 1 {
        return StatusCode::FORBIDDEN.into_response();
    }
    if let Some(site) = headers.get(SEC_FETCH_SITE_HEADER) {
        let Ok(site_str) = site.to_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if site_str.trim().eq_ignore_ascii_case("cross-site") {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request as HttpRequest;
    use axum::routing::get;
    use axum::Router;
    use tower::ServiceExt;

    async fn ok_handler() -> &'static str {
        "ok"
    }

    fn app() -> Router {
        Router::new()
            .route("/", get(ok_handler))
            .layer(axum::middleware::from_fn(loopback_security_middleware))
    }

    fn test_request(host: Option<&str>, extra: &[(&str, &str)]) -> Request {
        let mut builder = HttpRequest::builder().uri("/");
        if let Some(host) = host {
            builder = builder.header(HOST, host);
        }
        for (name, value) in extra {
            builder = builder.header(*name, *value);
        }
        builder.body(Body::empty()).expect("request")
    }

    #[tokio::test]
    async fn missing_host_returns_403() {
        let response = app()
            .oneshot(test_request(None, &[]))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn valid_loopback_host_returns_200() {
        let response = app()
            .oneshot(test_request(Some("127.0.0.1:8080"), &[]))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let response = app()
            .oneshot(test_request(Some("localhost:3000"), &[]))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn cross_site_returns_403() {
        let response = app()
            .oneshot(test_request(
                Some("127.0.0.1:8080"),
                &[("sec-fetch-site", "cross-site")],
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn invalid_origin_and_referer_return_403() {
        let response = app()
            .oneshot(test_request(
                Some("127.0.0.1:8080"),
                &[("origin", "http://evil.example")],
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = app()
            .oneshot(test_request(
                Some("127.0.0.1:8080"),
                &[("referer", "http://evil.example/page")],
            ))
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn percent_decode_variants() {
        assert_eq!(percent_decode("abc%2Fdef"), "abc/def");
        assert_eq!(percent_decode("a+b"), "a b");
        assert_eq!(percent_decode("tok%20en"), "tok en");
        assert_eq!(percent_decode("%E4%B8%AD"), "中");
        assert_eq!(percent_decode("bad%ZZ"), "bad%ZZ");
        assert_eq!(percent_decode("trailing%"), "trailing%");
        assert_eq!(
            query_token(Some("a=1&token=abc%2Bdef%2F")),
            Some("abc+def/".to_string())
        );
    }

    #[test]
    fn validate_session_id_boundaries() {
        assert_eq!(validate_session_id("sess_01.a-b"), Ok("sess_01.a-b"));
        let max_len = "a".repeat(128);
        assert_eq!(validate_session_id(&max_len), Ok(max_len.as_str()));
        assert!(validate_session_id("").is_err());
        let too_long = "a".repeat(129);
        assert!(validate_session_id(&too_long).is_err());
        assert!(validate_session_id("../etc/passwd").is_err());
        assert!(validate_session_id("a..b").is_err());
        assert!(validate_session_id("a/b").is_err());
        assert!(validate_session_id("a\\b").is_err());
        assert!(validate_session_id("a\0b").is_err());
        assert!(validate_session_id(" lead").is_err());
        assert!(validate_session_id("trail ").is_err());
        assert!(validate_session_id("-bad").is_err());
        assert!(validate_session_id(".bad").is_err());
        assert!(validate_session_id("bad space").is_err());
        assert!(validate_batch_id("batch-1").is_ok());
        assert!(validate_request_id("req_1").is_ok());
        assert!(validate_request_id("bad*id").is_err());
    }

    #[test]
    fn redact_sensitive_text_patterns() {
        let out = redact_sensitive_text(concat!(
            "Authorization: Bearer secret123 token=abc api_key=xyz ",
            "x-api-key: key9 cookie: sid=1 sk-live987"
        ));
        assert!(!out.contains("secret123"));
        assert!(!out.contains("abc"));
        assert!(!out.contains("xyz"));
        assert!(!out.contains("key9"));
        assert!(!out.contains("sid=1"));
        assert!(!out.contains("sk-live987"));
        assert!(out.contains("[REDACTED]"));
        assert_eq!(redact_sensitive_text("plain text"), "plain text");
        assert_eq!(redact_sensitive_text("token=abc123&x=1"), "[REDACTED]&x=1");
        assert_eq!(redact_sensitive_text("x-api-key:  mykey9"), "[REDACTED]");
    }

    fn test_pool(auth_token: Option<&str>) -> WorkerPool {
        let config = crate::config::RuntimeConfig {
            auth_token: auth_token.map(str::to_string),
            ..crate::config::RuntimeConfig::default()
        };
        let storage = crate::storage::Storage::open_in_memory().expect("in-memory storage");
        let events = crate::events::EventBus::new(storage.clone(), 16);
        let metrics = crate::metrics::MetricsCollector::new();
        WorkerPool::new(config, storage, events, metrics)
    }

    fn request_with_uri(uri: &str, host: Option<&str>) -> Request {
        let mut builder = HttpRequest::builder().uri(uri);
        if let Some(host) = host {
            builder = builder.header(HOST, host);
        }
        builder.body(Body::empty()).expect("request")
    }

    fn token_app(auth_token: Option<&str>) -> Router {
        Router::new()
            .route("/", get(ok_handler))
            .layer(axum::middleware::from_fn_with_state(
                test_pool(auth_token),
                require_api_or_ws_token,
            ))
    }

    #[tokio::test]
    async fn require_api_or_ws_token_401_and_200() {
        let app = token_app(Some("s3cret"));
        let unauthorized = app
            .clone()
            .oneshot(request_with_uri("/", Some("127.0.0.1:8080")))
            .await
            .expect("response");
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            unauthorized
                .headers()
                .get(WWW_AUTHENTICATE)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer")
        );
        let bearer_app = token_app(Some("s3cret"));
        let authorized_bearer = bearer_app
            .oneshot(test_request(
                Some("127.0.0.1:8080"),
                &[("authorization", "Bearer s3cret")],
            ))
            .await
            .expect("response");
        assert_eq!(authorized_bearer.status(), StatusCode::OK);
        let query_app = token_app(Some("s3cret"));
        let authorized_query = query_app
            .clone()
            .oneshot(request_with_uri("/?token=s3cret", Some("127.0.0.1:8080")))
            .await
            .expect("response");
        assert_eq!(authorized_query.status(), StatusCode::OK);
        let encoded_query = query_app
            .clone()
            .oneshot(request_with_uri("/?token=s3%63ret", Some("127.0.0.1:8080")))
            .await
            .expect("response");
        assert_eq!(encoded_query.status(), StatusCode::OK);
        let bad_query = query_app
            .oneshot(request_with_uri("/?token=wrong", Some("127.0.0.1:8080")))
            .await
            .expect("response");
        assert_eq!(bad_query.status(), StatusCode::UNAUTHORIZED);
    }
}
