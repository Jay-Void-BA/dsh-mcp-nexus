use dsh_mcp_nexus::{
    build_app, config::RuntimeConfig, events::EventBus, metrics::MetricsCollector,
    models::MAX_BATCH_TASKS, pool::WorkerPool, storage::Storage,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

const MOCK_PY: &str = r#"
import fcntl, json, os, sys, threading, time
LOG = __LOG_PATH__
PEAK = __PEAK_PATH__
STATE = PEAK + ".state"
LOCK = PEAK + ".lock"
lock = threading.Lock()
sessions = {}
sess_active = {}
active_ids = {}

def prompt_text(params):
    p = params.get("prompt", "")
    if isinstance(p, list):
        parts = []
        for item in p:
            if isinstance(item, dict):
                parts.append(str(item.get("text", "")))
            else:
                parts.append(str(item))
        return "".join(parts)
    return str(p)

def record(obj):
    with lock:
        with open(LOG, "a") as f:
            f.write(json.dumps(obj) + "\n")

def reply(msg):
    with lock:
        print(json.dumps(msg), flush=True)

def read_int(path):
    try:
        with open(path, "r") as f:
            return int(f.read().strip() or "0")
    except (OSError, ValueError):
        return 0

def bump_active(delta):
    with lock:
        with open(LOCK, "a+") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            try:
                active = max(0, read_int(STATE) + delta)
                with open(STATE, "w") as f:
                    f.write(str(active))
                peak = read_int(PEAK)
                if active > peak:
                    peak = active
                    tmp = f"{PEAK}.{os.getpid()}.tmp"
                    with open(tmp, "w") as f:
                        f.write(str(peak))
                    os.replace(tmp, PEAK)
            finally:
                fcntl.flock(lf, fcntl.LOCK_UN)

def handle(msg):
    method = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        reply({"jsonrpc": "2.0", "id": rid, "result": {"capabilities": {}}})
    elif method in ("session/new", "session/resume"):
        sid = str(params.get("sessionId", ""))
        record({"method": method, "sessionId": sid})
        if method == "session/resume" and ("fallback" in sid or sid.startswith("s-")):
            err = {"code": -32601, "message": "not supported"}
            reply({"jsonrpc": "2.0", "id": rid, "error": err})
            return
        sessions.setdefault(sid, threading.Event())
        out = {"sessionId": sid or f"s-{time.time_ns()}"}
        reply({"jsonrpc": "2.0", "id": rid, "result": out})
    elif method == "session/cancel":
        sid = str(params.get("sessionId", ""))
        with lock:
            ev = sessions.get(sid)
            aid = active_ids.get(sid)
            if ev is not None:
                ev.set()
        if aid is not None:
            out = {"stopReason": "cancelled"}
            reply({"jsonrpc": "2.0", "id": aid, "result": out})
    elif method == "session/close":
        with lock:
            sessions.pop(str(params.get("sessionId", "")), None)
        if rid is not None:
            reply({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt":
        sid = str(params.get("sessionId", ""))
        text = prompt_text(params)
        if text.startswith("SLEEP:"):
            ms = int(text.split(":", 1)[1].split()[0])
            ev = threading.Event()
            with lock:
                overlap = sess_active.get(sid, 0) > 0
                sess_active[sid] = sess_active.get(sid, 0) + 1
                sessions[sid] = ev
                active_ids[sid] = rid
                with open(LOG, "a") as f:
                    f.write(json.dumps({
                        "method": "session/prompt",
                        "sessionId": sid,
                        "prompt": text,
                        "overlap": overlap,
                    }) + "\n")
            cancelled = False
            entered = False
            try:
                entered = True
                bump_active(1)
                deadline = time.time() + ms / 1000.0
                while time.time() < deadline:
                    if ev.wait(0.01):
                        cancelled = True
                        break
            finally:
                if entered:
                    bump_active(-1)
                with lock:
                    sess_active[sid] = max(0, sess_active.get(sid, 1) - 1)
                    if active_ids.get(sid) == rid:
                        active_ids.pop(sid, None)
            if not cancelled:
                update = {
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "DONE"},
                        },
                    },
                }
                reply(update)
                out = {"stopReason": "end_turn"}
                reply({"jsonrpc": "2.0", "id": rid, "result": out})
        else:
            record({"method": "session/prompt", "sessionId": sid, "prompt": text})
            update = {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "ECHO:" + text},
                    },
                },
            }
            reply(update)
            reply({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
    elif rid is not None:
        reply({"jsonrpc": "2.0", "id": rid, "result": {}})

def run_handle(msg):
    try:
        handle(msg)
    except Exception as exc:
        print(f"mock handler error: {exc!r}", file=sys.stderr, flush=True)
        rid = msg.get("id")
        if rid is not None:
            try:
                err = {"code": -32603, "message": f"mock error: {exc}"}
                reply({"jsonrpc": "2.0", "id": rid, "error": err})
            except Exception as reply_exc:
                msg = f"mock reply error: {reply_exc!r}"
                print(msg, file=sys.stderr, flush=True)

def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as exc:
            print(f"mock json error: {exc!r}", file=sys.stderr, flush=True)
            continue
        threading.Thread(target=run_handle, args=(msg,), daemon=True).start()

if __name__ == "__main__":
    main()
"#;

struct Mock {
    script: PathBuf,
    log: PathBuf,
    peak: PathBuf,
}

async fn spawn_mock_server(tmp: &TempDir) -> Mock {
    let script = tmp.path().join("mock.py");
    let log = tmp.path().join("mock.log");
    let peak = tmp.path().join("mock.peak");
    let log_lit = format!("{:?}", log.display().to_string());
    let peak_lit = format!("{:?}", peak.display().to_string());
    let body = MOCK_PY
        .replace("__LOG_PATH__", &log_lit)
        .replace("__PEAK_PATH__", &peak_lit);
    let mut content = String::from("#!/usr/bin/env python3\n");
    content.push_str(&body);
    let write = tokio::fs::write(&script, content);
    write.await.expect("write mock");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::metadata(&script).expect("meta");
        let mut perms = meta.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).expect("chmod");
    }
    Mock { script, log, peak }
}

async fn start_app(
    tmp: &TempDir,
    mock: &Mock,
    storage: Storage,
    cfg: RuntimeConfig,
) -> (String, WorkerPool, JoinHandle<()>) {
    let exports = tmp.path().join("exports.json");
    let cfg = RuntimeConfig {
        dsh_bin: mock.script.to_string_lossy().to_string(),
        spawn_jitter_ms: 0,
        exports_path: Some(exports),
        ..cfg
    };
    let cfg = if cfg.default_timeout_ms == 2_400_000 {
        RuntimeConfig {
            default_timeout_ms: 30_000,
            ..cfg
        }
    } else {
        cfg
    };
    let events = EventBus::new(storage.clone(), 64);
    let metrics = MetricsCollector::new();
    let pool = WorkerPool::new(cfg, storage, events, metrics);
    let app = build_app(pool.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), pool, server)
}

async fn call_mcp(client: &reqwest::Client, url: &str, body: Value) -> Value {
    let resp = client
        .post(url)
        .header("Accept", "application/json")
        .json(&body)
        .send()
        .await
        .expect("request")
        .error_for_status()
        .expect("status");
    resp.json::<Value>().await.expect("json")
}

async fn call_tool(client: &reqwest::Client, url: &str, name: &str, args: Value) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": name, "arguments": args}
    });
    call_mcp(client, url, body).await
}

async fn call_prompt(client: &reqwest::Client, url: &str, session: &str, text: &str) -> Value {
    let args = json!({"session_id": session, "prompt": text});
    call_tool(client, url, "dsh_run", args).await
}

#[tokio::test]
async fn r6_burst_16_tasks_respects_concurrency_cap_and_rejects_over_64() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mock = spawn_mock_server(&tmp).await;
    let cfg = RuntimeConfig {
        max_concurrency: 4,
        ..RuntimeConfig::default()
    };
    let storage = Storage::open_in_memory().expect("storage");
    let (base, pool, server) = start_app(&tmp, &mock, storage, cfg).await;
    let url = format!("{base}/mcp/dsh");
    let client = reqwest::Client::new();
    let cwd = tmp.path().display().to_string();
    let tasks: Vec<Value> = (0..16)
        .map(|_| json!({"prompt": "SLEEP:80", "cwd": cwd}))
        .collect();
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "dsh_spawn_batch",
            "arguments": {"tasks": tasks, "wait_mode": "all"}
        }
    });
    let batch = call_mcp(&client, &url, body).await;
    assert!(batch.get("result").is_some(), "batch failed: {batch}");
    let peak_text = std::fs::read_to_string(&mock.peak).expect("peak file");
    let peak: usize = peak_text.trim().parse().expect("peak parse");
    assert!(peak <= 4, "peak {peak} exceeded concurrency cap 4");
    let over: Vec<Value> = (0..=MAX_BATCH_TASKS)
        .map(|i| json!({"prompt": format!("ECHO:{i}"), "cwd": cwd}))
        .collect();
    assert_eq!(over.len(), 65);
    let over_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "dsh_spawn_batch",
            "arguments": {"tasks": over, "wait_mode": "all"}
        }
    });
    let rejected = call_mcp(&client, &url, over_body).await;
    let is_err = rejected["result"]["isError"].as_bool() == Some(true);
    assert!(rejected.get("error").is_some() || is_err);
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r7_same_session_concurrent_requests_serialize_safely() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mock = spawn_mock_server(&tmp).await;
    let storage = Storage::open_in_memory().expect("storage");
    let cfg = RuntimeConfig::default();
    let (base, pool, server) = start_app(&tmp, &mock, storage, cfg).await;
    let url = format!("{base}/mcp/dsh");
    let client = reqwest::Client::new();
    let (a, b) = tokio::join!(
        call_prompt(&client, &url, "shared-session", "SLEEP:120 one"),
        call_prompt(&client, &url, "shared-session", "SLEEP:120 two"),
    );
    assert!(a.get("result").is_some(), "first failed: {a}");
    assert!(b.get("result").is_some(), "second failed: {b}");
    let log_text = std::fs::read_to_string(&mock.log).expect("mock log");
    assert!(log_text.contains("one") && log_text.contains("two"));
    for line in log_text.lines() {
        let v: Value = serde_json::from_str(line).expect("log json");
        assert_ne!(v["overlap"].as_bool(), Some(true), "overlap: {line}");
    }
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r8_graceful_drain_reduces_concurrency_without_killing_inflight() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mock = spawn_mock_server(&tmp).await;
    let storage = Storage::open_in_memory().expect("storage");
    let cfg = RuntimeConfig::default();
    let (base, pool, server) = start_app(&tmp, &mock, storage, cfg).await;
    let url = format!("{base}/mcp/dsh");
    let client = reqwest::Client::new();
    let mut inflight = Vec::new();
    for i in 0..6 {
        let c = client.clone();
        let u = url.clone();
        let sess = format!("drain-{i}");
        inflight.push(tokio::spawn(async move {
            call_prompt(&c, &u, &sess, "SLEEP:600").await
        }));
    }
    let wait_start = Instant::now();
    while wait_start.elapsed() < Duration::from_secs(3) {
        if pool.health().active_sessions >= 6 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(pool.health().active_sessions, 6);
    let drain_url = format!("{base}/api/config/concurrency");
    let drain_resp = client
        .patch(&drain_url)
        .header("Accept", "application/json")
        .json(&json!({"max_concurrency": 2}))
        .send()
        .await
        .expect("drain");
    let drain_status = drain_resp.status();
    assert!(drain_status.is_success(), "drain failed: {drain_status}");
    let after = call_prompt(&client, &url, "drain-new", "SLEEP:50").await;
    let mut all = Vec::new();
    for h in inflight {
        all.push(h.await.expect("join"));
    }
    all.push(after);
    for (i, r) in all.iter().enumerate() {
        assert!(r.get("result").is_some(), "task {i} died: {r}");
    }
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r9_sse_client_disconnect_cancels_inflight_and_leaks_zero_slots() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mock = spawn_mock_server(&tmp).await;
    let storage = Storage::open_in_memory().expect("storage");
    let cfg = RuntimeConfig::default();
    let (base, pool, server) = start_app(&tmp, &mock, storage, cfg).await;
    let url = format!("{base}/mcp/dsh");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("client");
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "dsh_run",
            "arguments": {"session_id": "sse-sess", "prompt": "SLEEP:8000"}
        }
    });
    let req = client
        .post(&url)
        .header("Accept", "text/event-stream")
        .json(&body);
    let sse_resp = req.send().await.expect("sse");
    let start_wait = Instant::now();
    while start_wait.elapsed() < Duration::from_secs(3) {
        let logged = std::fs::read_to_string(&mock.log)
            .map(|s| s.contains("SLEEP:8000"))
            .unwrap_or(false);
        if logged && pool.health().active_sessions >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(sse_resp);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let health = pool.health();
        let idle = health.active_sessions == 0 && health.queued_sessions == 0;
        if idle {
            break;
        }
        if Instant::now() >= deadline {
            panic!("slots leaked: {health:?}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let start = Instant::now();
    let quick = call_prompt(&client, &url, "sse-sess", "ECHO:ok").await;
    assert!(quick.get("result").is_some(), "new task failed: {quick}");
    assert!(start.elapsed() < Duration::from_secs(2));
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r10_cold_session_resume_and_boot_id_consistency() {
    let tmp = tempfile::tempdir().expect("tmp");
    let mock = spawn_mock_server(&tmp).await;
    let db = tmp.path().join("state.db");
    let storage1 = Storage::open(&db).expect("open1");
    let cfg1 = RuntimeConfig::default();
    let (base1, pool1, server1) = start_app(&tmp, &mock, storage1, cfg1).await;
    let url1 = format!("{base1}/mcp/dsh");
    let client = reqwest::Client::new();
    let seed = call_prompt(&client, &url1, "fallback-1", "ECHO:seed").await;
    assert!(seed.get("result").is_some(), "seed failed: {seed}");
    pool1.shutdown_all().await;
    server1.abort();
    std::fs::write(&mock.log, "").expect("clear mock log");
    let storage2 = Storage::open(&db).expect("open2");
    let cfg2 = RuntimeConfig::default();
    let (base, pool, server) = start_app(&tmp, &mock, storage2, cfg2).await;
    let boot = pool.boot_id().to_string();
    let url = format!("{base}/mcp/dsh");
    let resume = call_prompt(&client, &url, "fallback-1", "ECHO:hi").await;
    assert!(resume.get("result").is_some(), "resume failed: {resume}");
    let log_text = std::fs::read_to_string(&mock.log).expect("mock log");
    assert!(log_text.contains("session/resume"), "no resume attempt");
    assert!(
        log_text.contains("session/new"),
        "no fallback to session/new"
    );
    let health_url = format!("{base}/api/health");
    let health_resp = client.get(health_url).send().await.expect("health");
    let health: Value = health_resp.json().await.expect("health json");
    let snap_url = format!("{base}/api/snapshot");
    let snap_resp = client.get(snap_url).send().await.expect("snapshot");
    let snap: Value = snap_resp.json().await.expect("snapshot json");
    let ws_base = format!("{base}/ws/events?last_event_id=0");
    let ws_url = ws_base.replace("http", "ws");
    let connect = tokio_tungstenite::connect_async(ws_url);
    let (mut ws, _) = connect.await.expect("ws");
    let first = tokio::time::timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("ws timeout")
        .expect("ws closed")
        .expect("ws err");
    let first_text = match first {
        Message::Text(t) => t.to_string(),
        other => panic!("unexpected ws frame: {other:?}"),
    };
    let first_json: Value = serde_json::from_str(&first_text).expect("ws json");
    assert_eq!(first_json["type"], "sync_control");
    assert_eq!(health["boot_id"], boot);
    assert_eq!(snap["boot_id"], boot);
    assert_eq!(first_json["payload"]["boot_id"], boot);
    pool.shutdown_all().await;
    server.abort();
}
