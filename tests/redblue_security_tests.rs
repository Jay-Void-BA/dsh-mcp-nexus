//! Red/blue security regression tests (R11–R13, R15–R16) for DSH MCP Nexus.

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use dsh_mcp_nexus::build_app;
use dsh_mcp_nexus::config::{RuntimeConfig, DEFAULT_MAX_LIVE_WORKERS};
use dsh_mcp_nexus::events::EventBus;
use dsh_mcp_nexus::metrics::MetricsCollector;
use dsh_mcp_nexus::models::MAX_JSONRPC_BATCH_ITEMS;
use dsh_mcp_nexus::pool::WorkerPool;
use dsh_mcp_nexus::storage::Storage;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tower::ServiceExt;

const MOCK_ACP_PY: &str = r##"#!/usr/bin/env python3
import json
import os
import sys
import time


def send(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        method = message.get("method")
        if method == "initialize":
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {
                    "protocolVersion": 1,
                    "capabilities": {},
                    "agentInfo": {"name": "mock-acp", "version": "1.0"},
                },
            })
        elif method == "session/new":
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {"sessionId": "mock-%s" % os.getpid()},
            })
        elif method in ("session/load", "session/resume"):
            sid = str((message.get("params") or {}).get("sessionId") or "mock")
            send({"jsonrpc": "2.0", "id": message.get("id"), "result": {"sessionId": sid}})
        elif method == "session/prompt":
            sys.stderr.write("Authorization: Bearer sk-live-987654\n")
            sys.stderr.write("Cookie: sid=topsecret\n")
            sys.stderr.write("x-api-key: key-xyz\n")
            sys.stderr.flush()
            time.sleep(0.1)
            raise SystemExit(2)
        elif method == "session/close":
            if message.get("id") is not None:
                send({"jsonrpc": "2.0", "id": message["id"], "result": {}})


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
"##;

type SpawnResult = (String, WorkerPool, TempDir, JoinHandle<()>);

async fn spawn_server(auth_token: Option<String>) -> SpawnResult {
    let tmpdir = tempfile::tempdir().expect("create tempdir");
    let script = tmpdir.path().join("mock_acp.py");
    std::fs::write(&script, MOCK_ACP_PY).expect("write mock script");
    #[cfg(unix)]
    {
        let mut perms = std::fs::metadata(&script).expect("metadata").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).expect("chmod mock script");
    }
    let config = RuntimeConfig {
        max_concurrency: 2,
        spawn_jitter_ms: 0,
        max_live_workers: DEFAULT_MAX_LIVE_WORKERS.max(6),
        dsh_bin: script.to_string_lossy().to_string(),
        auth_token,
        exports_path: Some(tmpdir.path().join("exports.json")),
        ..RuntimeConfig::default()
    };
    let storage = Storage::open(&tmpdir.path().join("nexus.db")).expect("open storage");
    let events = EventBus::new(storage.clone(), 16);
    let metrics = MetricsCollector::new();
    let pool = WorkerPool::new(config, storage, events, metrics);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("addr");
    pool.set_bind_addr(address.to_string());
    let app = build_app(pool.clone());
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{address}"), pool, tmpdir, server)
}

async fn oneshot_status(app: &axum::Router, request: Request<Body>) -> StatusCode {
    let response = app.clone().oneshot(request).await.expect("oneshot");
    response.status()
}

fn get_request(uri: &str, host: Option<&str>) -> Request<Body> {
    let mut b = Request::builder().method("GET").uri(uri);
    if let Some(host) = host {
        b = b.header(header::HOST, host);
    }
    b.body(Body::empty()).expect("build request")
}

fn guard_request(uri: &str, extra: (&str, &str)) -> Request<Body> {
    Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::HOST, "127.0.0.1:3081")
        .header(extra.0, extra.1)
        .body(Body::empty())
        .expect("build guard request")
}

fn assert_not_reflected(status: StatusCode, body: &str, forbidden: &str) {
    assert!(
        status == StatusCode::BAD_REQUEST || status == StatusCode::UNPROCESSABLE_ENTITY,
        "expected 400/422 for malicious input, got {status}: {body}"
    );
    assert!(
        !body.contains(forbidden),
        "response reflected {forbidden}: {body}"
    );
}

async fn assert_mcp_rejected(client: &reqwest::Client, base: &str, request: Value) {
    let response = client
        .post(format!("{base}/mcp/dsh"))
        .json(&request)
        .send()
        .await
        .expect("send MCP request");
    let status = response.status();
    let body = response.text().await.expect("read MCP body");
    let json_error = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|value| value.get("error").cloned())
        .is_some();
    assert!(
        status == StatusCode::BAD_REQUEST || json_error,
        "expected 400 or JSON-RPC error, got {status}: {body}"
    );
    assert!(!body.contains("../etc/passwd"), "reflected payload: {body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_loopback_host_origin_referer_sec_fetch_site_guard() {
    let (_base, pool, _tmpdir, server) = spawn_server(None).await;
    let app = build_app(pool.clone());

    let cases = [
        ("missing Host", get_request("/api/snapshot", None)),
        (
            "evil Host",
            get_request("/api/snapshot", Some("evil.example:3081")),
        ),
        (
            "evil Origin",
            guard_request(
                "/api/snapshot",
                (header::ORIGIN.as_str(), "https://evil.example"),
            ),
        ),
        (
            "cross-site",
            guard_request("/api/snapshot", ("sec-fetch-site", "cross-site")),
        ),
        (
            "evil Referer",
            guard_request(
                "/api/snapshot",
                (header::REFERER.as_str(), "https://evil.example/pwn"),
            ),
        ),
    ];
    for (label, request) in cases {
        assert_eq!(
            oneshot_status(&app, request).await,
            StatusCode::FORBIDDEN,
            "{label} must be forbidden"
        );
    }
    let valid = get_request("/api/snapshot", Some("127.0.0.1:3081"));
    assert_eq!(
        oneshot_status(&app, valid).await,
        StatusCode::OK,
        "valid loopback Host must be allowed"
    );
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r12_unified_token_protects_mcp_api_ws_while_root_static_stays_open() {
    let token = "tok+a/b=c 123";
    let (base, pool, _tmpdir, server) = spawn_server(Some(token.to_string())).await;
    let client = reqwest::Client::new();

    let root_url = format!("{base}/");
    let root = client.get(root_url).send().await.expect("GET root");
    assert_eq!(
        root.status(),
        StatusCode::OK,
        "static console must stay open"
    );
    assert!(!root.text().await.expect("root body").contains(token));

    let endpoints = [
        ("POST", "/mcp/dsh"),
        ("GET", "/mcp/dsh/api"),
        ("GET", "/api/snapshot"),
        ("GET", "/api/health"),
        ("GET", "/ws/events"),
    ];
    for (method, path) in endpoints {
        for auth in [None, Some("Bearer wrong-token")] {
            let mut req = if method == "POST" {
                client.post(format!("{base}{path}")).json(&json!({
                    "jsonrpc": "2.0", "id": 1, "method": "tools/list",
                }))
            } else {
                client.get(format!("{base}{path}"))
            };
            if let Some(value) = auth {
                req = req.header(header::AUTHORIZATION, value);
            }
            let resp = req.send().await.expect("send protected request");
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{method} {path}");
            let body = resp.text().await.expect("unauthorized body");
            assert!(!body.contains(token), "{path} leaked token");
        }
    }
    for path in ["/api/snapshot", "/api/health"] {
        let resp = client
            .get(format!("{base}{path}"))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .expect("GET with bearer");
        assert_eq!(resp.status(), StatusCode::OK, "{path} bearer auth failed");
    }
    let mcp = client
        .post(format!("{base}/mcp/dsh"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .json(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        .send()
        .await
        .expect("POST mcp bearer");
    assert_eq!(mcp.status(), StatusCode::OK, "/mcp/dsh bearer auth failed");

    let encoded = "tok%2Ba%2Fb%3Dc%20123";
    let query_api = client
        .get(format!("{base}/api/snapshot?token={encoded}"))
        .send()
        .await
        .expect("query token snapshot");
    assert_eq!(
        query_api.status(),
        StatusCode::OK,
        "percent-decoded query token"
    );
    let ws_base = base.replacen("http://", "ws://", 1);
    let ws_url = format!("{ws_base}/ws/events?token={encoded}");
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect("percent-decoded query token must authenticate WebSocket");
    let _ = tokio::time::timeout(Duration::from_millis(200), ws.close(None)).await;
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r13_path_traversal_and_malicious_ids_rejected_without_reflection() {
    let (base, pool, _tmpdir, server) = spawn_server(None).await;
    let client = reqwest::Client::new();

    let encoded = client
        .get(format!("{base}/api/sessions/..%2Fetc/events"))
        .send()
        .await
        .expect("GET encoded traversal");
    let status = encoded.status();
    let body = encoded.text().await.expect("read traversal body");
    assert_not_reflected(status, &body, "../etc/passwd");

    for path in [
        "/api/sessions/a..b/cancel",
        "/api/batches/.hidden/cancel",
        "/mcp/dsh/..%2Fsecret",
    ] {
        let resp = client
            .post(format!("{base}{path}"))
            .json(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}))
            .send()
            .await
            .expect("POST malicious path");
        let status = resp.status();
        let body = resp.text().await.expect("malicious path body");
        assert_not_reflected(status, &body, "../etc/passwd");
    }

    let long_id = "a".repeat(130);
    let bad_ids = ["../etc/passwd", ".hidden", "a/b", "a..b", long_id.as_str()];
    for bad_id in bad_ids {
        for tool in ["dsh_run", "dsh_history", "dsh_cancel"] {
            let arguments = if tool == "dsh_run" {
                json!({"prompt": "hello", "session_id": bad_id})
            } else {
                json!({"session_id": bad_id})
            };
            let request = json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": tool, "arguments": arguments},
            });
            assert_mcp_rejected(&client, &base, request).await;
        }
    }
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r15_jsonrpc_batch_limit_and_body_size_limit() {
    let (base, pool, _tmpdir, server) = spawn_server(None).await;
    let client = reqwest::Client::new();

    let batch: Vec<Value> = (0..=MAX_JSONRPC_BATCH_ITEMS)
        .map(|id| json!({"jsonrpc": "2.0", "id": id, "method": "tools/list"}))
        .collect();
    let resp = client
        .post(format!("{base}/mcp/dsh"))
        .json(&batch)
        .send()
        .await
        .expect("POST oversized batch");
    let status = resp.status();
    let body = resp.text().await.expect("batch body");
    let code = serde_json::from_str::<Value>(&body).ok().and_then(|value| {
        value["error"]["code"]
            .as_i64()
            .or_else(|| value[0]["error"]["code"].as_i64())
    });
    assert_eq!(status, StatusCode::OK);
    assert_eq!(code, Some(-32600), "oversized batch body: {body}");

    let app = build_app(pool.clone());
    let huge_request = Request::builder()
        .method("POST")
        .uri("/mcp/dsh")
        .header(header::HOST, "127.0.0.1:3081")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(vec![b'a'; 5 * 1024 * 1024]))
        .expect("build oversized body request");
    assert_eq!(
        oneshot_status(&app, huge_request).await,
        StatusCode::PAYLOAD_TOO_LARGE,
        "413 expected"
    );
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r16_secret_redaction_preserves_valid_json_with_header_like_errors() {
    let (base, pool, tmpdir, server) = spawn_server(None).await;
    let client = reqwest::Client::new();
    let cwd = tmpdir.path().join("workspace");
    std::fs::create_dir_all(&cwd).expect("create workspace");

    let resp = client
        .post(format!("{base}/mcp/dsh"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "dsh_run",
                "arguments": {
                    "prompt": "FAIL: header secrets",
                    "cwd": cwd.to_string_lossy().to_string(),
                    "timeout_ms": 10_000,
                },
            },
        }))
        .send()
        .await
        .expect("POST dsh_run");
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.text().await.expect("MCP body");
    let parsed: Value =
        serde_json::from_str(&body).expect("MCP response with header-like errors must be JSON");
    assert!(parsed.get("result").is_some(), "expected result: {body}");
    for secret in ["sk-live-987654", "topsecret", "key-xyz"] {
        assert!(!body.contains(secret), "MCP response leaked {secret}");
    }

    let snapshot = client
        .get(format!("{base}/api/snapshot"))
        .send()
        .await
        .expect("GET snapshot");
    assert_eq!(snapshot.status(), StatusCode::OK);
    let text = snapshot.text().await.expect("snapshot body");
    let _: Value = serde_json::from_str(&text).expect("snapshot must be valid JSON");
    for secret in ["sk-live-987654", "topsecret", "key-xyz"] {
        assert!(!text.contains(secret), "snapshot leaked {secret}");
    }
    pool.shutdown_all().await;
    server.abort();
}
