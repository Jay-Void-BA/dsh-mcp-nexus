//! Axum HTTP and WebSocket API for the DSH Nexus gateway.

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, FromRef, Path, Query, Request, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::config::ApprovalPolicy;
use crate::events::{EventBus, ReplayResult};
use crate::mcp::{
    mcp_dsh_delete_handler, mcp_dsh_handler, mcp_dsh_session_delete_handler,
    mcp_dsh_session_handler, mcp_expose_api_get_handler, mcp_expose_api_post_handler,
};
use crate::models::{
    BatchCancelRequest, CancelRequest, ConcurrencyPatchRequest, ConfigPatchRequest, EventsQuery,
    HealthResponse, ResolveApprovalRequest, SessionMode, SessionsQuery, SystemSnapshot,
    WorkerStatus, WsEnvelope,
};
use crate::pool::{ApprovalDecision, PoolError, WorkerPool};
use crate::storage::StorageError;

#[derive(rust_embed::RustEmbed)]
#[folder = "web/dist"]
struct WebAssets;

/// Shared router state; the pool is also exposed directly so handlers can
/// request `State<WorkerPool>`.
#[derive(Clone)]
pub struct AppState {
    pub pool: WorkerPool,
}

impl FromRef<AppState> for WorkerPool {
    fn from_ref(state: &AppState) -> Self {
        state.pool.clone()
    }
}

/// Builds the router for an existing shared application state.
///
/// The loopback security middleware is applied to every route, including the
/// static-asset fallback.
pub fn build_router(state: AppState) -> Router {
    let mcp_routes: Router<AppState> = Router::new()
        .route(
            "/mcp/dsh",
            post(mcp_dsh_handler).delete(mcp_dsh_delete_handler),
        )
        .route(
            "/mcp/dsh/api",
            get(mcp_expose_api_get_handler).post(mcp_expose_api_post_handler),
        )
        .route(
            "/mcp/dsh/:session_id",
            post(mcp_dsh_session_handler).delete(mcp_dsh_session_delete_handler),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.pool.clone(),
            crate::security::require_mcp_token,
        ));

    let api_routes: Router<AppState> = Router::new()
        .route("/api/ws", get(ws_handler))
        .route("/ws/events", get(ws_handler))
        .route("/api/snapshot", get(snapshot_handler))
        .route("/api/sessions", get(sessions_handler))
        .route("/api/history", get(sessions_handler))
        .route("/api/sessions/:id/events", get(session_events_handler))
        .route("/api/sessions/:id/cancel", post(cancel_session_handler))
        .route("/api/sessions/batch-cancel", post(batch_cancel_handler))
        .route("/api/batches/:id/cancel", post(batch_cancel_by_id_handler))
        .route(
            "/api/approvals/:request_id/resolve",
            post(resolve_approval_handler),
        )
        .route(
            "/api/permissions/:id/resolve",
            post(resolve_approval_handler),
        )
        .route("/api/config/concurrency", patch(update_concurrency_handler))
        .route("/api/config", patch(update_config_handler))
        .route(
            "/api/config/approval-policy",
            patch(update_approval_policy_handler),
        )
        .route("/api/health", get(health_handler))
        .route_layer(axum::middleware::from_fn_with_state(
            state.pool.clone(),
            crate::security::require_api_or_ws_token,
        ));

    Router::new()
        .merge(mcp_routes)
        .merge(api_routes)
        .fallback(static_assets_handler)
        .with_state(state)
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .layer(axum::middleware::from_fn(
            crate::security::loopback_security_middleware,
        ))
}

/// Builds the complete application router around a worker pool.
pub fn build_app(pool: WorkerPool) -> Router {
    build_router(AppState { pool })
}

async fn snapshot_handler(State(pool): State<WorkerPool>) -> Json<SystemSnapshot> {
    Json(pool.snapshot())
}

async fn health_handler(State(pool): State<WorkerPool>) -> Json<HealthResponse> {
    Json(pool.health())
}

#[derive(Debug, Deserialize)]
struct SessionsParams {
    q: Option<String>,
    status: Option<String>,
    mode: Option<String>,
    batch_id: Option<String>,
    cwd: Option<String>,
    sort_by: Option<String>,
    sort_dir: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

async fn sessions_handler(
    State(pool): State<WorkerPool>,
    Query(params): Query<SessionsParams>,
) -> Response {
    let statuses = match parse_status_filter(params.status.as_deref()) {
        Ok(statuses) => statuses,
        Err(message) => return error_response(StatusCode::BAD_REQUEST, message),
    };
    let mode = match params
        .mode
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => match value.to_ascii_lowercase().as_str() {
            "sync" => Some(SessionMode::Sync),
            "batch" => Some(SessionMode::Batch),
            _ => {
                return error_response(StatusCode::BAD_REQUEST, "invalid session mode");
            }
        },
        None => None,
    };
    let query = SessionsQuery {
        q: params.q,
        status: None,
        mode,
        batch_id: params.batch_id,
        cwd: params.cwd,
        sort_by: params.sort_by,
        sort_dir: params.sort_dir,
        limit: params.limit,
        cursor: params.cursor,
    };
    match pool
        .storage()
        .query_sessions_with_statuses(&query, &statuses)
    {
        Ok((items, next_cursor)) => {
            let total_returned = items.len();
            Json(json!({
                "items": items,
                "next_cursor": next_cursor,
                "total_returned": total_returned,
            }))
            .into_response()
        }
        Err(err) => storage_error_response(err),
    }
}

fn parse_status_filter(raw: Option<&str>) -> Result<Vec<WorkerStatus>, String> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut statuses = Vec::new();
    for token in raw.split(',') {
        let token = token.trim();
        if token.is_empty() {
            continue;
        }
        let Some(status) = parse_worker_status(token) else {
            return Err("invalid worker status".to_string());
        };
        if !statuses.contains(&status) {
            statuses.push(status);
        }
    }
    Ok(statuses)
}

fn parse_worker_status(raw: &str) -> Option<WorkerStatus> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "idle" => Some(WorkerStatus::Idle),
        "queued" => Some(WorkerStatus::Queued),
        "thinking" => Some(WorkerStatus::Thinking),
        "tool-running" | "tool_running" => Some(WorkerStatus::ToolRunning),
        "awaiting-approval" | "awaiting_approval" => Some(WorkerStatus::AwaitingApproval),
        "completed" => Some(WorkerStatus::Completed),
        "error" => Some(WorkerStatus::Error),
        "cancelled" | "canceled" => Some(WorkerStatus::Cancelled),
        _ => None,
    }
}

async fn session_events_handler(
    State(pool): State<WorkerPool>,
    Path(session_id): Path<String>,
    Query(params): Query<EventsQuery>,
) -> Response {
    if crate::security::validate_session_id(&session_id).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid session_id");
    }
    let limit = params.limit.unwrap_or(200).min(1_000);
    let fetch_limit = limit.saturating_add(1);
    match pool.storage().query_session_events(
        &session_id,
        params.after_seq,
        params.before_seq,
        fetch_limit,
    ) {
        Ok(mut events) => {
            let has_more = events.len() > limit;
            if params.after_seq.is_some() {
                events.truncate(limit);
            } else if has_more {
                let excess = events.len() - limit;
                events = events.split_off(excess);
            }
            Json(json!({
                "session_id": session_id,
                "events": events,
                "has_more": has_more,
            }))
            .into_response()
        }
        Err(err) => storage_error_response(err),
    }
}

async fn cancel_session_handler(
    State(pool): State<WorkerPool>,
    Path(session_id): Path<String>,
    body: Bytes,
) -> Response {
    if crate::security::validate_session_id(&session_id).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid session_id");
    }
    let request = if body.is_empty() {
        CancelRequest::default()
    } else {
        match serde_json::from_slice::<CancelRequest>(body.as_ref()) {
            Ok(request) => request,
            Err(_) => {
                return error_response(StatusCode::BAD_REQUEST, "invalid cancel request");
            }
        }
    };
    Json(pool.cancel_session(&session_id, request.reason.as_deref())).into_response()
}

async fn batch_cancel_handler(State(pool): State<WorkerPool>, body: Bytes) -> Response {
    let request = if body.is_empty() {
        BatchCancelRequest::default()
    } else {
        match serde_json::from_slice::<BatchCancelRequest>(body.as_ref()) {
            Ok(request) => request,
            Err(_) => {
                return error_response(StatusCode::BAD_REQUEST, "invalid batch cancel request");
            }
        }
    };
    let batch_id = request.batch_id;
    let session_ids = request.session_ids.unwrap_or_default();
    if batch_id
        .as_deref()
        .is_some_and(|id| crate::security::validate_batch_id(id).is_err())
    {
        return error_response(StatusCode::BAD_REQUEST, "Invalid batch_id");
    }
    for session_id in &session_ids {
        if crate::security::validate_session_id(session_id).is_err() {
            return error_response(StatusCode::BAD_REQUEST, "Invalid session_id");
        }
    }
    Json(pool.cancel_batch(batch_id.as_deref(), &session_ids)).into_response()
}

async fn batch_cancel_by_id_handler(
    State(pool): State<WorkerPool>,
    Path(batch_id): Path<String>,
) -> Response {
    if crate::security::validate_batch_id(&batch_id).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid batch_id");
    }
    let session_ids: Vec<String> = Vec::new();
    Json(pool.cancel_batch(Some(batch_id.as_str()), &session_ids)).into_response()
}

async fn resolve_approval_handler(
    State(pool): State<WorkerPool>,
    Path(request_id): Path<String>,
    Json(request): Json<ResolveApprovalRequest>,
) -> Response {
    if crate::security::validate_request_id(&request_id).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid request_id");
    }
    let Some(decision) = ApprovalDecision::parse_wire(&request.decision) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "decision must be allow_once or reject_once",
        );
    };
    match pool.resolve_permission(
        &request_id,
        decision,
        request.client_action_id.as_deref(),
        "api",
    ) {
        Ok(response) => Json(response).into_response(),
        Err(PoolError::ApprovalExpiredCancelled) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "expired_cancelled",
                "status": "expired_cancelled",
                "request_id": request_id,
            })),
        )
            .into_response(),
        Err(PoolError::NotFound(message)) => error_response(StatusCode::NOT_FOUND, message),
        Err(PoolError::InvalidRequest(message)) => error_response(StatusCode::BAD_REQUEST, message),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    }
}

async fn update_concurrency_handler(
    State(pool): State<WorkerPool>,
    Json(request): Json<ConcurrencyPatchRequest>,
) -> Response {
    match pool.update_concurrency(request.max_concurrency) {
        Ok(response) => Json(response).into_response(),
        Err(err) => pool_error_response(err),
    }
}

async fn update_config_handler(
    State(pool): State<WorkerPool>,
    Json(request): Json<ConfigPatchRequest>,
) -> Response {
    match pool.update_config(request) {
        Ok(config) => Json(config).into_response(),
        Err(err) => pool_error_response(err),
    }
}

async fn update_approval_policy_handler(
    State(pool): State<WorkerPool>,
    Json(policy): Json<ApprovalPolicy>,
) -> Response {
    match pool.update_approval_policy(policy) {
        Ok(policy) => Json(policy).into_response(),
        Err(err) => pool_error_response(err),
    }
}

fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    let message: String = message.into();
    let message = crate::security::redact_sensitive_text(&message);
    (status, Json(json!({ "error": message }))).into_response()
}

fn storage_error_response(err: StorageError) -> Response {
    match err {
        StorageError::InvalidCursor(message) => error_response(StatusCode::BAD_REQUEST, message),
        other => error_response(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    }
}

fn pool_error_response(err: PoolError) -> Response {
    match err {
        PoolError::InvalidRequest(message)
        | PoolError::InvalidConcurrency(message)
        | PoolError::InvalidConfig(message)
        | PoolError::InvalidApprovalPolicy(message) => {
            error_response(StatusCode::BAD_REQUEST, message)
        }
        PoolError::NotFound(message) => error_response(StatusCode::NOT_FOUND, message),
        PoolError::ApprovalExpiredCancelled => {
            error_response(StatusCode::CONFLICT, "expired_cancelled")
        }
        other => error_response(StatusCode::INTERNAL_SERVER_ERROR, other.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    last_event_id: Option<u64>,
}

async fn ws_handler(
    State(pool): State<WorkerPool>,
    Query(query): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let last_event_id = query.last_event_id;
    ws.on_upgrade(move |socket| handle_ws(socket, pool, last_event_id))
        .into_response()
}

async fn handle_ws(socket: WebSocket, pool: WorkerPool, last_event_id: Option<u64>) {
    let boot_id = pool.boot_id().to_string();
    let events = pool.events();
    let mut receiver = events.subscribe();
    let (mut sender, mut socket_rx) = socket.split();
    let mut sent_max_seq = last_event_id.unwrap_or(0);

    if let Some(last_seq) = last_event_id {
        if !send_replay(&mut sender, &events, &boot_id, last_seq, &mut sent_max_seq).await {
            return;
        }
    }

    let mut ping_interval = tokio::time::interval(Duration::from_secs(15));
    ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_interval.tick().await;

    loop {
        tokio::select! {
            _ = ping_interval.tick() => {
                if sender.send(Message::Ping(Vec::new())).await.is_err() {
                    break;
                }
            }
            incoming = socket_rx.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            received = receiver.recv() => {
                match received {
                    Ok(envelope) => {
                        if envelope.seq_id <= sent_max_seq {
                            continue;
                        }
                        sent_max_seq = envelope.seq_id;
                        if !send_envelope(&mut sender, &envelope).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        let requested_seq = sent_max_seq;
                        let latest_seq = events.latest_seq();
                        sent_max_seq = sent_max_seq.max(latest_seq);
                        let control = sync_control_envelope(
                            json!({
                                "phase": "gap_exceeded",
                                "requested_seq": requested_seq,
                                "oldest_available_seq": latest_seq.saturating_add(1),
                                "latest_seq": latest_seq,
                                "dropped_count": skipped,
                            }),
                            boot_id.as_str(),
                        );
                        if !send_envelope(&mut sender, &control).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn send_replay(
    sender: &mut SplitSink<WebSocket, Message>,
    events: &EventBus,
    boot_id: &str,
    last_event_id: u64,
    sent_max_seq: &mut u64,
) -> bool {
    match events.replay_since(last_event_id) {
        ReplayResult::UpToDate { latest_seq } => {
            if !send_sync_control(
                sender,
                boot_id,
                json!({
                    "phase": "replay_start",
                    "from_seq": last_event_id.saturating_add(1),
                    "to_seq": latest_seq,
                }),
            )
            .await
            {
                return false;
            }
            if !send_sync_control(
                sender,
                boot_id,
                json!({
                    "phase": "replay_end",
                    "from_seq": last_event_id.saturating_add(1),
                    "to_seq": latest_seq,
                }),
            )
            .await
            {
                return false;
            }
            *sent_max_seq = (*sent_max_seq).max(latest_seq);
            true
        }
        ReplayResult::Events {
            from_seq,
            to_seq,
            events: replayed,
        } => {
            if !send_sync_control(
                sender,
                boot_id,
                json!({
                    "phase": "replay_start",
                    "from_seq": from_seq,
                    "to_seq": to_seq,
                }),
            )
            .await
            {
                return false;
            }
            for envelope in replayed {
                if envelope.seq_id <= *sent_max_seq {
                    continue;
                }
                if !send_envelope(sender, &envelope).await {
                    return false;
                }
                *sent_max_seq = (*sent_max_seq).max(envelope.seq_id);
            }
            if !send_sync_control(
                sender,
                boot_id,
                json!({
                    "phase": "replay_end",
                    "from_seq": from_seq,
                    "to_seq": to_seq,
                }),
            )
            .await
            {
                return false;
            }
            *sent_max_seq = (*sent_max_seq).max(to_seq);
            true
        }
        ReplayResult::GapExceeded {
            requested_seq,
            oldest_available_seq,
            latest_seq,
            dropped_count,
        } => {
            *sent_max_seq = (*sent_max_seq).max(latest_seq);
            send_sync_control(
                sender,
                boot_id,
                json!({
                    "phase": "gap_exceeded",
                    "requested_seq": requested_seq,
                    "oldest_available_seq": oldest_available_seq,
                    "latest_seq": latest_seq,
                    "dropped_count": dropped_count,
                }),
            )
            .await
        }
    }
}

async fn send_sync_control(
    sender: &mut SplitSink<WebSocket, Message>,
    boot_id: &str,
    payload: Value,
) -> bool {
    let envelope = sync_control_envelope(payload, boot_id);
    send_envelope(sender, &envelope).await
}

fn sync_control_envelope(payload: Value, boot_id: &str) -> WsEnvelope {
    let payload = match payload {
        Value::Object(mut map) => {
            map.insert("boot_id".to_string(), Value::String(boot_id.to_string()));
            Value::Object(map)
        }
        other => json!({ "payload": other, "boot_id": boot_id }),
    };
    WsEnvelope {
        seq_id: 0,
        ts_ms: chrono::Utc::now().timestamp_millis(),
        event_type: "sync_control".to_string(),
        session_id: None,
        batch_id: None,
        payload,
    }
}

async fn send_envelope(sender: &mut SplitSink<WebSocket, Message>, envelope: &WsEnvelope) -> bool {
    let Ok(text) = serde_json::to_string(envelope) else {
        return false;
    };
    sender.send(Message::Text(text)).await.is_ok()
}

async fn static_assets_handler(request: Request) -> Response {
    let path = request.uri().path().trim_start_matches('/');
    let first_segment = path.split('/').next().unwrap_or("");
    if matches!(first_segment, "api" | "mcp" | "ws") {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.split('/').any(|segment| segment == "..") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let requested = if path.is_empty() { "index.html" } else { path };
    if let Some(file) = WebAssets::get(requested) {
        let mime = mime_guess::from_path(requested).first_or_octet_stream();
        return static_response(mime.as_ref(), file.data.to_vec());
    }
    match WebAssets::get("index.html") {
        Some(file) => static_response("text/html; charset=utf-8", file.data.to_vec()),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn static_response(content_type: &str, data: Vec<u8>) -> Response {
    let content_type = axum::http::HeaderValue::from_str(content_type)
        .unwrap_or_else(|_| axum::http::HeaderValue::from_static("application/octet-stream"));
    ([(header::CONTENT_TYPE, content_type)], data).into_response()
}
