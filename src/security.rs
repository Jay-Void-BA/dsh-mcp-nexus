use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, HOST, ORIGIN};
use axum::http::{HeaderMap, StatusCode};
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

/// Extracts `?token=<token>` from a raw query string. The first `token` pair
/// wins; empty values are ignored.
pub fn query_token(query: Option<&str>) -> Option<String> {
    let query = query?;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key == "token" {
            let value = value.trim();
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
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": AUTH_ERROR_CODE, "message": "Unauthorized" },
        })),
    )
        .into_response()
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
    let presented = bearer_token(request.headers())
        .or_else(|| query_token(request.uri().query()));
    match presented {
        Some(token) if token_matches(&expected, &token) => next.run(request).await,
        _ => unauthorized_response(),
    }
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

pub async fn loopback_security_middleware(
    req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let headers = req.headers();

    if headers.get_all(HOST).iter().count() > 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(host) = headers.get(HOST) {
        let Ok(host_str) = host.to_str() else {
            return Err(StatusCode::FORBIDDEN);
        };
        if !is_allowed_host_header(host_str.trim()) {
            return Err(StatusCode::FORBIDDEN);
        }
    }

    if headers.get_all(ORIGIN).iter().count() > 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(origin) = headers.get(ORIGIN) {
        let Ok(origin_str) = origin.to_str() else {
            return Err(StatusCode::FORBIDDEN);
        };
        if !is_allowed_origin_header(origin_str.trim()) {
            return Err(StatusCode::FORBIDDEN);
        }
    }

    if headers.get_all(SEC_FETCH_SITE_HEADER).iter().count() > 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(site) = headers.get(SEC_FETCH_SITE_HEADER) {
        let Ok(site_str) = site.to_str() else {
            return Err(StatusCode::FORBIDDEN);
        };
        if site_str.trim().eq_ignore_ascii_case("cross-site") {
            return Err(StatusCode::FORBIDDEN);
        }
    }

    Ok(next.run(req).await)
}
