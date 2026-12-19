//! MCP (JSON-RPC 2.0) endpoints for the DSH Nexus worker pool.
//!
//! Routes a single JSON-RPC request object or a JSON-RPC batch array over
//! POST /mcp/dsh, exposing the original seven MCP tools plus three
//! non-blocking batch scheduling tools.

use std::convert::Infallible;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::future::join_all;
use futures_util::Stream;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::watch;
use tokio_stream::wrappers::ReceiverStream;

use crate::config::{DEFAULT_SSE_KEEPALIVE_SECS, DEFAULT_TIMEOUT_MS};
use crate::models::WorkerStatus;
use crate::pool::{PoolError, RunTaskRequest, RunTaskResult, SpawnBatchRequest, WorkerPool};

pub const MCP_SERVER_NAME: &str = "dsh-mcp-nexus";
pub const MCP_SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MCP_ENDPOINT: &str = "/mcp/dsh";

const JSONRPC_VERSION: &str = "2.0";
const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const INTERNAL_ERROR: i64 = -32603;

const CAPABILITIES: &[&str] = &[
    "tools.list",
    "tools.call",
    "session.run",
    "session.cancel",
    "session.history",
    "session.list",
    "batch.spawn",
    "batch.poll",
    "batch.wait_any",
    "resources.none",
    "prompts.none",
];

const TOOL_DSH_RUN: &str = "dsh_run";
const TOOL_DSH_SESSIONS: &str = "dsh_sessions";
const TOOL_DSH_HISTORY: &str = "dsh_history";
const TOOL_DSH_TOOLS: &str = "dsh_tools";
const TOOL_DSH_MODELS: &str = "dsh_models";
const TOOL_DSH_CANCEL: &str = "dsh_cancel";
const TOOL_DSH_STATUS: &str = "dsh_status";
const TOOL_DSH_SPAWN_BATCH: &str = "dsh_spawn_batch";
const TOOL_DSH_POLL: &str = "dsh_poll";
const TOOL_DSH_WAIT_ANY: &str = "dsh_wait_any";

const ALL_TOOL_NAMES: &[&str] = &[
    TOOL_DSH_RUN,
    TOOL_DSH_SESSIONS,
    TOOL_DSH_HISTORY,
    TOOL_DSH_TOOLS,
    TOOL_DSH_MODELS,
    TOOL_DSH_CANCEL,
    TOOL_DSH_STATUS,
    TOOL_DSH_SPAWN_BATCH,
    TOOL_DSH_POLL,
    TOOL_DSH_WAIT_ANY,
];

#[derive(Debug, Clone, Serialize)]
struct ToolInputSchema {
    #[serde(rename = "type")]
    schema_type: String,
    properties: Value,
    required: Vec<String>,
}

impl ToolInputSchema {
    fn object(properties: Value, required: Vec<String>) -> Self {
        Self {
            schema_type: "object".to_string(),
            properties,
            required,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolDefinition {
    name: String,
    description: String,
    input_schema: ToolInputSchema,
}

fn bool_prop(description: &str) -> Value {
    json!({ "type": "boolean", "description": description })
}

fn string_prop(description: &str) -> Value {
    json!({ "type": "string", "description": description })
}

fn integer_prop(description: &str) -> Value {
    json!({ "type": "integer", "description": description })
}

fn array_prop(description: &str, items: Value) -> Value {
    json!({ "type": "array", "description": description, "items": items })
}

fn tool(name: &str, description: &str, schema: ToolInputSchema) -> ToolDefinition {
    ToolDefinition {
        name: name.to_string(),
        description: description.to_string(),
        input_schema: schema,
    }
}

/// All ten MCP tools exposed by the gateway.
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        tool(
            TOOL_DSH_RUN,
            "Run a synchronous DSH worker turn against the ACP pool and return its output.",
            ToolInputSchema::object(
                json!({
                    "prompt": string_prop("Prompt sent to the worker."),
                    "session_id": string_prop("Optional existing session id to resume."),
                    "cwd": string_prop("Optional working directory for the worker."),
                    "provider": string_prop("Optional provider override."),
                    "model": string_prop("Optional model override."),
                    "timeout_ms": integer_prop("Timeout in milliseconds (default 2400000, max 3600000)."),
                    "worktree": bool_prop("Whether to run inside an isolated git worktree."),
                }),
                vec!["prompt".to_string()],
            ),
        ),
        tool(
            TOOL_DSH_SESSIONS,
            "List recent sessions from the SQLite store with optional filtering.",
            ToolInputSchema::object(
                json!({
                    "limit": integer_prop("Maximum number of sessions to return."),
                    "status": string_prop("Optional status filter."),
                    "q": string_prop("Optional free-text search query."),
                    "cwd": string_prop("Optional working directory filter."),
                }),
                vec![],
            ),
        ),
        tool(
            TOOL_DSH_HISTORY,
            "Fetch persisted event history for a session.",
            ToolInputSchema::object(
                json!({
                    "session_id": string_prop("Session id to read history for."),
                    "limit": integer_prop("Maximum number of events to return."),
                    "max_text_chars": integer_prop("Maximum number of payload characters to include."),
                }),
                vec!["session_id".to_string()],
            ),
        ),
        tool(
            TOOL_DSH_TOOLS,
            "Return metadata for every tool exposed by this MCP server.",
            ToolInputSchema::object(json!({}), vec![]),
        ),
        tool(
            TOOL_DSH_MODELS,
            "Return the configured default provider, model and runtime configuration.",
            ToolInputSchema::object(json!({}), vec![]),
        ),
        tool(
            TOOL_DSH_CANCEL,
            "Cancel a running or queued session.",
            ToolInputSchema::object(
                json!({
                    "session_id": string_prop("Session id to cancel."),
                    "reason": string_prop("Optional cancellation reason."),
                }),
                vec!["session_id".to_string()],
            ),
        ),
        tool(
            TOOL_DSH_STATUS,
            "Return gateway status, capabilities and concurrency configuration.",
            ToolInputSchema::object(json!({}), vec![]),
        ),
        tool(
            TOOL_DSH_SPAWN_BATCH,
            "Spawn a non-blocking batch of worker tasks and return immediately.",
            ToolInputSchema::object(
                json!({
                    "tasks": array_prop(
                        "Tasks to spawn. Each item mirrors the dsh_run arguments.",
                        json!({ "type": "object" }),
                    ),
                    "batch_id": string_prop("Optional caller supplied batch id."),
                }),
                vec!["tasks".to_string()],
            ),
        ),
        tool(
            TOOL_DSH_POLL,
            "Poll batch or session state without blocking.",
            ToolInputSchema::object(
                json!({
                    "batch_id": string_prop("Optional batch id to poll."),
                    "session_ids": array_prop("Optional list of session ids to poll.", json!({ "type": "string" })),
                }),
                vec![],
            ),
        ),
        tool(
            TOOL_DSH_WAIT_ANY,
            "Wait until at least one target session reaches a terminal state.",
            ToolInputSchema::object(
                json!({
                    "batch_id": string_prop("Optional batch id to wait on."),
                    "session_ids": array_prop("Optional list of session ids to wait on.", json!({ "type": "string" })),
                    "timeout_ms": integer_prop("Wait timeout in milliseconds (default 2400000)."),
                }),
                vec![],
            ),
        ),
    ]
}

/// Cancels the underlying ACP session/prompt when dropped.
///
/// The guard owns a watch::Sender<bool>; the matching watch::Receiver is
/// handed to WorkerPool::run_sync. Dropping the guard (for example because
/// the HTTP connection or SSE stream was dropped) immediately signals true.
struct CancelOnDropGuard {
    tx: watch::Sender<bool>,
}

impl CancelOnDropGuard {
    fn new() -> (Self, watch::Receiver<bool>) {
        let (tx, rx) = watch::channel(false);
        (Self { tx }, rx)
    }

    fn signal(&self) {
        let _ = self.tx.send_replace(true);
    }

    fn clone_guard(&self) -> Self {
        Self {
            tx: self.tx.clone(),
        }
    }
}

impl Drop for CancelOnDropGuard {
    fn drop(&mut self) {
        self.signal();
    }
}

fn parse_error_response(id: Value) -> Value {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": { "code": PARSE_ERROR, "message": "Parse error" },
    })
}

fn invalid_request_response(id: Value) -> Value {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": { "code": INVALID_REQUEST, "message": "Invalid Request" },
    })
}

fn method_not_found_response(id: Value, method: &str) -> Value {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": { "code": METHOD_NOT_FOUND, "message": format!("Method not found: {method}") },
    })
}

fn invalid_params_response(id: Value, message: &str) -> Value {
    json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": { "code": INVALID_PARAMS, "message": message },
    })
}

fn request_id(request: &Value) -> Value {
    request.get("id").cloned().unwrap_or(Value::Null)
}

fn has_id(request: &Value) -> bool {
    request
        .get("id")
        .map(|value| !value.is_null())
        .unwrap_or(false)
}

fn error_message(err: &PoolError) -> String {
    match err {
        PoolError::InvalidRequest(message)
        | PoolError::NotFound(message)
        | PoolError::InvalidConcurrency(message)
        | PoolError::InvalidConfig(message)
        | PoolError::InvalidApprovalPolicy(message)
        | PoolError::Internal(message) => message.clone(),
        PoolError::ApprovalExpiredCancelled => {
            "approval expired because the session was cancelled".to_string()
        }
        PoolError::Storage(err) => format!("storage error: {err}"),
        PoolError::Acp(err) => format!("acp error: {err}"),
    }
}

fn required_string(params: &Value, key: &str) -> Result<String, String> {
    match params.get(key).and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => Ok(value.to_string()),
        _ => Err(format!("missing or invalid required argument: {key}")),
    }
}

fn optional_string(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty())
}

fn optional_bool(params: &Value, key: &str) -> Option<bool> {
    params.get(key).and_then(Value::as_bool)
}

fn optional_u64(params: &Value, key: &str) -> Option<u64> {
    params.get(key).and_then(Value::as_u64)
}

fn optional_usize(params: &Value, key: &str) -> Option<usize> {
    params
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
}

fn string_array(params: &Value, key: &str) -> Result<Vec<String>, String> {
    match params.get(key).and_then(Value::as_array) {
        Some(items) => {
            let values = items
                .iter()
                .map(|item| {
                    item.as_str()
                        .map(str::to_string)
                        .filter(|value| !value.trim().is_empty())
                        .ok_or_else(|| format!("invalid string in argument: {key}"))
                })
                .collect::<Result<Vec<String>, String>>()?;
            Ok(values)
        }
        None => Ok(Vec::new()),
    }
}

fn parse_status(raw: &str) -> Option<WorkerStatus> {
    match raw.trim() {
        "idle" => Some(WorkerStatus::Idle),
        "queued" => Some(WorkerStatus::Queued),
        "thinking" => Some(WorkerStatus::Thinking),
        "tool_running" => Some(WorkerStatus::ToolRunning),
        "awaiting_approval" => Some(WorkerStatus::AwaitingApproval),
        "completed" => Some(WorkerStatus::Completed),
        "error" => Some(WorkerStatus::Error),
        "cancelled" => Some(WorkerStatus::Cancelled),
        _ => None,
    }
}

fn ok_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": JSONRPC_VERSION, "id": id, "result": result })
}

fn tool_error(name: &str, message: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": message }],
        "isError": true,
        "tool": name,
    })
}

fn tool_text(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

fn run_result_value(result: &RunTaskResult) -> Value {
    json!({
        "session_id": result.session_id,
        "turn_id": result.turn_id,
        "batch_id": result.batch_id,
        "status": result.status,
        "output": result.output,
        "stop_reason": result.stop_reason,
        "exit_reason": result.exit_reason,
        "error": result.error,
        "duration_ms": result.duration_ms,
        "usage": {
            "context_tokens": result.context_tokens,
            "context_limit": result.context_limit,
            "output_tokens": result.output_tokens,
        },
        "worktree_path": result.worktree_path,
        "worktree_branch": result.worktree_branch,
    })
}

async fn execute_tool_call(pool: &WorkerPool, name: &str, params: &Value) -> Value {
    match name {
        TOOL_DSH_RUN => {
            let prompt = match required_string(params, "prompt") {
                Ok(value) => value,
                Err(err) => return tool_error(name, &err),
            };
            let request = RunTaskRequest {
                prompt,
                session_id: optional_string(params, "session_id"),
                cwd: optional_string(params, "cwd"),
                provider: optional_string(params, "provider"),
                model: optional_string(params, "model"),
                timeout_ms: optional_u64(params, "timeout_ms"),
                worktree: optional_bool(params, "worktree").unwrap_or(false),
            };
            let (guard, cancel_rx) = CancelOnDropGuard::new();
            let result = pool.run_sync(request, cancel_rx).await;
            drop(guard);
            match result {
                Ok(value) => {
                    let text = serde_json::to_string(&run_result_value(&value))
                        .unwrap_or_else(|_| "{}".to_string());
                    tool_text(text)
                }
                Err(err) => tool_error(name, &error_message(&err)),
            }
        }
        TOOL_DSH_SESSIONS => {
            let query = crate::models::SessionsQuery {
                q: optional_string(params, "q"),
                status: optional_string(params, "status")
                    .and_then(|value| value.split(',').find_map(|token| parse_status(token))),
                cwd: optional_string(params, "cwd"),
                limit: optional_usize(params, "limit"),
                ..Default::default()
            };
            match pool.storage().query_sessions(&query) {
                Ok((items, next_cursor)) => {
                    let text = serde_json::to_string(&json!({
                        "items": items,
                        "next_cursor": next_cursor,
                    }))
                    .unwrap_or_else(|_| "{}".to_string());
                    tool_text(text)
                }
                Err(err) => tool_error(name, &format!("storage error: {err}")),
            }
        }
        TOOL_DSH_HISTORY => {
            let session_id = match required_string(params, "session_id") {
                Ok(value) => value,
                Err(err) => return tool_error(name, &err),
            };
            let limit = optional_usize(params, "limit").unwrap_or(200);
            let max_text_chars = optional_usize(params, "max_text_chars");
            match pool
                .storage()
                .query_session_events(&session_id, None, None, limit)
            {
                Ok(events) => {
                    let trimmed: Vec<Value> = events
                        .iter()
                        .map(|event| {
                            let mut value = serde_json::to_value(event).unwrap_or(Value::Null);
                            if let Some(limit) = max_text_chars {
                                if let Some(payload) =
                                    value.get_mut("payload").and_then(Value::as_object_mut)
                                {
                                    let text = payload
                                        .get("text")
                                        .and_then(Value::as_str)
                                        .unwrap_or_default();
                                    if text.chars().count() > limit {
                                        let truncated: String = text.chars().take(limit).collect();
                                        payload
                                            .insert("text".to_string(), Value::String(truncated));
                                    }
                                }
                            }
                            value
                        })
                        .collect();
                    let text = serde_json::to_string(&json!({
                        "session_id": session_id,
                        "events": trimmed,
                    }))
                    .unwrap_or_else(|_| "{}".to_string());
                    tool_text(text)
                }
                Err(err) => tool_error(name, &format!("storage error: {err}")),
            }
        }
        TOOL_DSH_TOOLS => {
            let tools = tool_definitions();
            let text = serde_json::to_string(&json!({
                "tools": tools,
                "count": tools.len(),
            }))
            .unwrap_or_else(|_| "{}".to_string());
            tool_text(text)
        }
        TOOL_DSH_MODELS => {
            let config = pool.config();
            let text = serde_json::to_string(&json!({
                "default_provider": config.default_provider,
                "default_model": config.default_model,
                "upstream_url": config.upstream_url,
                "dsh_bin": config.dsh_bin,
                "default_timeout_ms": config.default_timeout_ms,
                "max_timeout_ms": config.max_timeout_ms,
                "max_concurrency": config.max_concurrency,
            }))
            .unwrap_or_else(|_| "{}".to_string());
            tool_text(text)
        }
        TOOL_DSH_CANCEL => {
            let session_id = match required_string(params, "session_id") {
                Ok(value) => value,
                Err(err) => return tool_error(name, &err),
            };
            let response =
                pool.cancel_session(&session_id, optional_string(params, "reason").as_deref());
            let text = serde_json::to_string(&response).unwrap_or_else(|_| "{}".to_string());
            tool_text(text)
        }
        TOOL_DSH_STATUS => {
            let config = pool.config();
            let health = pool.health();
            let text = serde_json::to_string(&json!({
                "server": MCP_SERVER_NAME,
                "version": MCP_SERVER_VERSION,
                "endpoint": MCP_ENDPOINT,
                "auth": "loopback-only",
                "process": {
                    "pid": health.pid,
                    "started_at_ms": health.started_at_ms,
                    "uptime_ms": health.uptime_ms,
                },
                "default_model": {
                    "provider": config.default_provider,
                    "model": config.default_model,
                },
                "live_agents": health.active_sessions,
                "tool_count": ALL_TOOL_NAMES.len(),
                "capabilities": CAPABILITIES,
                "concurrency": {
                    "max_concurrency": config.max_concurrency,
                    "running": health.active_sessions,
                    "draining": health.draining,
                },
                "default_timeout_ms": config.default_timeout_ms,
                "max_timeout_ms": config.max_timeout_ms,
            }))
            .unwrap_or_else(|_| "{}".to_string());
            tool_text(text)
        }
        TOOL_DSH_SPAWN_BATCH => {
            let tasks = match params.get("tasks").and_then(Value::as_array) {
                Some(items) => items
                    .iter()
                    .map(|item| {
                        serde_json::from_value::<RunTaskRequest>(item.clone())
                            .map_err(|err| format!("invalid task: {err}"))
                    })
                    .collect::<Result<Vec<RunTaskRequest>, String>>(),
                None => Err("missing required argument: tasks".to_string()),
            };
            let tasks = match tasks {
                Ok(value) => value,
                Err(err) => return tool_error(name, &err),
            };
            let request = SpawnBatchRequest {
                tasks,
                batch_id: optional_string(params, "batch_id"),
            };
            match pool.spawn_batch(request) {
                Ok(response) => {
                    let text =
                        serde_json::to_string(&response).unwrap_or_else(|_| "{}".to_string());
                    tool_text(text)
                }
                Err(err) => tool_error(name, &error_message(&err)),
            }
        }
        TOOL_DSH_POLL => {
            let batch_id = optional_string(params, "batch_id");
            let session_ids = string_array(params, "session_ids").unwrap_or_default();
            let response = pool.poll_tasks(batch_id.as_deref(), &session_ids);
            let text = serde_json::to_string(&response).unwrap_or_else(|_| "{}".to_string());
            tool_text(text)
        }
        TOOL_DSH_WAIT_ANY => {
            let batch_id = optional_string(params, "batch_id");
            let session_ids = string_array(params, "session_ids").unwrap_or_default();
            let timeout_ms = optional_u64(params, "timeout_ms").unwrap_or(DEFAULT_TIMEOUT_MS);
            let result = pool
                .wait_any(batch_id.as_deref(), &session_ids, Some(timeout_ms))
                .await;
            match result {
                Ok(response) => {
                    let text =
                        serde_json::to_string(&response).unwrap_or_else(|_| "{}".to_string());
                    tool_text(text)
                }
                Err(err) => tool_error(name, &error_message(&err)),
            }
        }
        other => tool_error(name, &format!("unknown tool: {other}")),
    }
}

async fn execute_request(pool: &WorkerPool, request: &Value) -> Value {
    let id = request_id(request);
    let is_notification = !has_id(request);

    let method = match request.get("method").and_then(Value::as_str) {
        Some(value) => value.to_string(),
        None => {
            return if is_notification {
                Value::Null
            } else {
                invalid_request_response(id)
            }
        }
    };

    match method.as_str() {
        "initialize" => ok_result(
            id,
            json!({
                "protocolVersion": "2024-11-05",
                "serverInfo": { "name": MCP_SERVER_NAME, "version": MCP_SERVER_VERSION },
                "capabilities": { "tools": { "listChanged": false } },
                "instructions": "DSH Nexus loopback MCP gateway for scheduling ACP workers.",
            }),
        ),
        "notifications/initialized" => Value::Null,
        "ping" => ok_result(id, json!({})),
        "tools/list" => ok_result(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let params = request
                .get("params")
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let name = match params.get("name").and_then(Value::as_str) {
                Some(value) => value.to_string(),
                None => {
                    return if is_notification {
                        Value::Null
                    } else {
                        invalid_params_response(id, "missing tool name")
                    }
                }
            };
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| Value::Object(Map::new()));
            let value = execute_tool_call(pool, &name, &arguments).await;
            if is_notification {
                Value::Null
            } else {
                ok_result(id, value)
            }
        }
        other => {
            if is_notification {
                Value::Null
            } else {
                method_not_found_response(id, other)
            }
        }
    }
}

async fn run_one(pool: &WorkerPool, request: &Value) -> Value {
    execute_request(pool, request).await
}

fn wants_sse(headers: &HeaderMap) -> bool {
    headers
        .get(axum::http::header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.contains("text/event-stream"))
        .unwrap_or(false)
}

/// SSE stream that aborts the worker task and cancels the ACP prompt when the
/// client disconnects and the stream is dropped.
struct SseStream {
    rx: ReceiverStream<Result<Event, Infallible>>,
    handle: tokio::task::JoinHandle<()>,
    _guard: CancelOnDropGuard,
}

impl Stream for SseStream {
    type Item = Result<Event, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.rx).poll_next(cx)
    }
}

impl Drop for SseStream {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

/// POST /mcp/dsh handler.
pub async fn mcp_dsh_handler(
    State(pool): State<WorkerPool>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return Json(vec![parse_error_response(Value::Null)]).into_response();
        }
    };

    match parsed {
        Value::Array(items) => {
            if items.is_empty() {
                return Json(vec![invalid_request_response(Value::Null)]).into_response();
            }
            let responses = join_all(items.iter().map(|item| run_one(&pool, item))).await;
            let filtered: Vec<Value> = responses
                .into_iter()
                .zip(items.iter())
                .filter_map(|(response, request)| {
                    if has_id(request) {
                        Some(response)
                    } else {
                        None
                    }
                })
                .collect();
            if filtered.is_empty() {
                return StatusCode::ACCEPTED.into_response();
            }
            Json(filtered).into_response()
        }
        single => {
            let is_notification = !has_id(&single);
            if is_notification && !wants_sse(&headers) {
                return StatusCode::ACCEPTED.into_response();
            }
            if wants_sse(&headers) {
                let (guard, cancel_rx) = CancelOnDropGuard::new();
                let task_guard = guard.clone_guard();
                let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(4);
                let handle = tokio::spawn(async move {
                    let _task_guard = task_guard;
                    let response = run_one(&pool, &single).await;
                    let _ = cancel_rx;
                    let payload =
                        serde_json::to_string(&response).unwrap_or_else(|_| "{}".to_string());
                    let event = Event::default().event("message").data(payload);
                    let _ = tx.send(Ok(event)).await;
                });
                let stream = SseStream {
                    rx: ReceiverStream::new(rx),
                    handle,
                    _guard: guard,
                };
                let sse = Sse::new(stream).keep_alive(
                    KeepAlive::new()
                        .interval(Duration::from_secs(DEFAULT_SSE_KEEPALIVE_SECS))
                        .text("keepalive"),
                );
                return sse.into_response();
            }
            let (guard, cancel_rx) = CancelOnDropGuard::new();
            let response = run_json_request(pool.clone(), single, cancel_rx, guard).await;
            response.into_response()
        }
    }
}

async fn run_json_request(
    pool: WorkerPool,
    request: Value,
    cancel_rx: watch::Receiver<bool>,
    guard: CancelOnDropGuard,
) -> Response {
    let _guard = guard;
    let _ = cancel_rx;
    let is_notification = !has_id(&request);
    let response = run_one(&pool, &request).await;
    if is_notification {
        StatusCode::ACCEPTED.into_response()
    } else {
        Json(response).into_response()
    }
}

/// DELETE /mcp/dsh handler: returns 204 No Content.
pub async fn mcp_dsh_delete_handler() -> Response {
    StatusCode::NO_CONTENT.into_response()
}
