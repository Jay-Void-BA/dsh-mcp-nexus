use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use axum::extract::Request;
use axum::http::header::{HOST, ORIGIN};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::Response;

const SEC_FETCH_SITE_HEADER: &str = "sec-fetch-site";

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
