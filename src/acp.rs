use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, watch};

use crate::config::GRACEFUL_SIGTERM_WAIT_MS;
use crate::pool::sanitize_error_message;

const ACP_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_NATURAL_WAIT_MS: u64 = 250;
const SHUTDOWN_POLL_INTERVAL_MS: u64 = 25;
const STDERR_DEBUG_LINE_LIMIT: u64 = 64;

/// Configuration used to spawn one isolated DSH ACP worker process group.
#[derive(Debug, Clone)]
pub struct AcpSpawnConfig {
    pub dsh_bin: String,
    pub cwd: PathBuf,
    pub overlay_path: Option<PathBuf>,
    pub session_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Error)]
pub enum AcpError {
    #[error("failed to spawn ACP worker: {0}")]
    Spawn(String),
    #[error("ACP protocol error: {0}")]
    Protocol(String),
    #[error("ACP RPC error {code}: {message}")]
    Rpc { code: i64, message: String },
    #[error("ACP worker process exited")]
    ProcessExited,
    #[error("ACP request was cancelled")]
    Cancelled,
    #[error("ACP request timed out")]
    TimedOut,
    #[error("ACP stdin is closed")]
    Closed,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Structured ACP session/update event consumed by the pool and the UI stream.
#[derive(Debug, Clone)]
pub enum AcpEvent {
    UserPrompt {
        block_id: Option<String>,
        content: Value,
        text: String,
    },
    AgentThoughtChunk {
        block_id: Option<String>,
        delta: String,
        content: Value,
    },
    AgentMessageChunk {
        block_id: Option<String>,
        delta: String,
        content: Value,
    },
    ToolCall {
        tool_call_id: String,
        tool_name: String,
        tool_status: String,
        args: Value,
    },
    ToolCallUpdate {
        tool_call_id: String,
        tool_name: Option<String>,
        tool_status: Option<String>,
        args: Option<Value>,
        result: Option<Value>,
    },
    UsageUpdate {
        usage: Value,
        context_tokens: u64,
        context_limit: u64,
        output_tokens: u64,
    },
    Unknown {
        kind: String,
        params: Value,
    },
}

impl AcpEvent {
    pub fn from_params(params: &Value) -> Self {
        let scope = params
            .get("update")
            .filter(|value| value.is_object())
            .unwrap_or(params);
        let raw_kind = lookup_str(
            scope,
            &["sessionUpdate", "kind", "updateType", "eventType", "type"],
        )
        .unwrap_or("unknown");
        let kind = normalize_kind(raw_kind);
        let block_id = lookup_string(scope, &["blockId", "block_id", "messageId", "message_id"]);

        match kind.as_str() {
            "user_prompt" => {
                let content = lookup_value(scope, &["content", "prompt", "text"])
                    .cloned()
                    .unwrap_or(Value::Null);
                let text = extract_text(Some(&content))
                    .or_else(|| lookup_string(scope, &["text", "delta"]))
                    .unwrap_or_default();
                Self::UserPrompt {
                    block_id,
                    content,
                    text,
                }
            }
            "agent_thought_chunk" | "agent_message_chunk" => {
                let content = lookup_value(scope, &["content", "text", "message"])
                    .cloned()
                    .unwrap_or(Value::Null);
                let delta = lookup_string(scope, &["delta"])
                    .or_else(|| extract_text(Some(&content)))
                    .or_else(|| lookup_string(scope, &["text"]))
                    .unwrap_or_default();
                if kind == "agent_thought_chunk" {
                    Self::AgentThoughtChunk {
                        block_id,
                        delta,
                        content,
                    }
                } else {
                    Self::AgentMessageChunk {
                        block_id,
                        delta,
                        content,
                    }
                }
            }
            "tool_call" => {
                let (tool_call_id, tool_name, tool_status, args, _) = parse_tool_call(scope);
                Self::ToolCall {
                    tool_call_id,
                    tool_name,
                    tool_status,
                    args,
                }
            }
            "tool_call_update" => {
                let (tool_call_id, _, _, parsed_args, parsed_result) = parse_tool_call(scope);
                let tool_name =
                    lookup_tool_string(scope, &["toolName", "tool_name", "name", "title", "kind"]);
                let tool_status =
                    lookup_tool_string(scope, &["status", "toolStatus", "tool_status", "state"]);
                let args = if parsed_args.is_null() {
                    None
                } else {
                    Some(parsed_args)
                };
                Self::ToolCallUpdate {
                    tool_call_id,
                    tool_name,
                    tool_status,
                    args,
                    result: parsed_result,
                }
            }
            "usage_update" => {
                let usage = lookup_value(scope, &["usage"])
                    .cloned()
                    .unwrap_or(Value::Null);
                let (context_tokens, context_limit, output_tokens) = extract_usage_counts(scope);
                Self::UsageUpdate {
                    usage,
                    context_tokens,
                    context_limit,
                    output_tokens,
                }
            }
            _ => Self::Unknown {
                kind,
                params: params.clone(),
            },
        }
    }

    pub fn kind(&self) -> &str {
        match self {
            Self::UserPrompt { .. } => "user_prompt",
            Self::AgentThoughtChunk { .. } => "agent_thought_chunk",
            Self::AgentMessageChunk { .. } => "agent_message_chunk",
            Self::ToolCall { .. } => "tool_call",
            Self::ToolCallUpdate { .. } => "tool_call_update",
            Self::UsageUpdate { .. } => "usage_update",
            Self::Unknown { kind, .. } => kind.as_str(),
        }
    }

    pub fn to_payload(&self, turn_id: &str) -> Value {
        match self {
            Self::UserPrompt {
                block_id,
                content,
                text,
            } => json!({
                "kind": "user_prompt",
                "turn_id": turn_id,
                "block_id": block_id,
                "content": content,
                "delta": text,
            }),
            Self::AgentThoughtChunk {
                block_id,
                delta,
                content,
            } => json!({
                "kind": "agent_thought_chunk",
                "turn_id": turn_id,
                "block_id": block_id,
                "delta": delta,
                "content": content,
            }),
            Self::AgentMessageChunk {
                block_id,
                delta,
                content,
            } => json!({
                "kind": "agent_message_chunk",
                "turn_id": turn_id,
                "block_id": block_id,
                "delta": delta,
                "content": content,
            }),
            Self::ToolCall {
                tool_call_id,
                tool_name,
                tool_status,
                args,
            } => json!({
                "kind": "tool_call",
                "turn_id": turn_id,
                "tool_call_id": tool_call_id,
                "tool_name": tool_name,
                "tool_status": tool_status,
                "args": args,
                "result": Value::Null,
            }),
            Self::ToolCallUpdate {
                tool_call_id,
                tool_name,
                tool_status,
                args,
                result,
            } => json!({
                "kind": "tool_call_update",
                "turn_id": turn_id,
                "tool_call_id": tool_call_id,
                "tool_name": tool_name,
                "tool_status": tool_status,
                "args": args,
                "result": result,
            }),
            Self::UsageUpdate {
                usage,
                context_tokens,
                context_limit,
                output_tokens,
            } => json!({
                "kind": "usage_update",
                "turn_id": turn_id,
                "usage": usage,
                "context_tokens": context_tokens,
                "context_limit": context_limit,
                "output_tokens": output_tokens,
            }),
            Self::Unknown { kind, params } => json!({
                "kind": kind,
                "turn_id": turn_id,
                "params": params,
            }),
        }
    }
}

/// Reader output routed to the pool: streamed updates or reverse permission requests.
#[derive(Debug, Clone)]
pub enum AcpIncoming {
    Event(AcpEvent),
    PermissionRequest { rpc_id: Value, params: Value },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AcpTurnResult {
    pub stop_reason: Option<String>,
    pub final_text: String,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    pub raw: Value,
}

#[derive(Debug, Clone, Default)]
struct TurnAccumulator {
    output_text: String,
    context_tokens: u64,
    context_limit: u64,
    output_tokens: u64,
}

/// Map of outstanding JSON-RPC request ids to the senders that resolve them.
type PendingRequestMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, AcpError>>>>>;

/// One running `dsh --profile acp` worker process with a bidirectional JSON-RPC client.
pub struct AcpWorker {
    child: tokio::sync::Mutex<Child>,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending_requests: PendingRequestMap,
    next_request_id: AtomicU64,
    event_sink: Arc<Mutex<Option<mpsc::UnboundedSender<AcpIncoming>>>>,
    turn_accumulator: Arc<Mutex<TurnAccumulator>>,
    exit_tx: watch::Sender<bool>,
    shutdown_lock: tokio::sync::Mutex<()>,
    shutdown_complete: AtomicBool,
    session_id: String,
    cwd: PathBuf,
    pid: Option<u32>,
}

impl AcpWorker {
    pub async fn spawn(config: AcpSpawnConfig) -> Result<Self, AcpError> {
        let mut command = Command::new(&config.dsh_bin);
        command.arg("--profile").arg("acp");
        if let Some(overlay_path) = &config.overlay_path {
            command.arg("--patch").arg(overlay_path);
        }
        if let Ok(extra_args) = std::env::var("DSH_EXTRA_ARGS") {
            for arg in extra_args.split_whitespace() {
                command.arg(arg);
            }
        }
        command.current_dir(&config.cwd);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        command.kill_on_drop(true);

        let mut child = command.spawn().map_err(|err| {
            AcpError::Spawn(format!("unable to start '{}': {err}", config.dsh_bin))
        })?;
        let pid = child.id();
        let (stdin, stdout, stderr) =
            match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
                (Some(stdin), Some(stdout), Some(stderr)) => (stdin, stdout, stderr),
                _ => {
                    let _ = child.start_kill();
                    return Err(AcpError::Spawn(
                        "failed to capture worker stdio pipes".to_string(),
                    ));
                }
            };

        let pending_requests = Arc::new(Mutex::new(HashMap::new()));
        let event_sink = Arc::new(Mutex::new(None));
        let turn_accumulator = Arc::new(Mutex::new(TurnAccumulator::default()));
        let (exit_tx, _exit_rx) = watch::channel(false);

        tokio::spawn(read_stdout(
            stdout,
            pending_requests.clone(),
            event_sink.clone(),
            turn_accumulator.clone(),
            exit_tx.clone(),
            pid,
        ));
        tokio::spawn(read_stderr(stderr, pid));

        let mut worker = Self {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            pending_requests,
            next_request_id: AtomicU64::new(1),
            event_sink,
            turn_accumulator,
            exit_tx,
            shutdown_lock: tokio::sync::Mutex::new(()),
            shutdown_complete: AtomicBool::new(false),
            session_id: String::new(),
            cwd: config.cwd.clone(),
            pid,
        };

        match worker.handshake(&config).await {
            Ok(session_id) => {
                worker.session_id = session_id;
                Ok(worker)
            }
            Err(err) => {
                let safe_error = sanitize_error_message(&err.to_string());
                tracing::warn!(
                    worker_pid = ?worker.pid,
                    error = %safe_error,
                    "acp worker handshake failed"
                );
                let _ = worker.shutdown().await;
                Err(err)
            }
        }
    }

    pub fn acp_session_id(&self) -> &str {
        &self.session_id
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    pub fn is_exited(&self) -> bool {
        *self.exit_tx.borrow()
    }

    async fn handshake(&self, config: &AcpSpawnConfig) -> Result<String, AcpError> {
        self.request_with_timeout(
            "initialize",
            json!({"protocolVersion": 1}),
            ACP_INITIALIZE_TIMEOUT,
        )
        .await?;

        let requested = config
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());

        if let Some(requested_session_id) = requested {
            let load_params = json!({
                "sessionId": requested_session_id,
                "cwd": config.cwd.to_string_lossy().into_owned(),
                "mcpServers": [],
            });
            match self
                .request_with_timeout("session/load", load_params, ACP_INITIALIZE_TIMEOUT)
                .await
            {
                Ok(result) => {
                    return Ok(extract_session_id(&result)
                        .unwrap_or_else(|| requested_session_id.to_string()));
                }
                Err(_) => {
                    tracing::debug!(
                        worker_pid = ?self.pid,
                        "acp session/load unavailable; falling back to session/new"
                    );
                }
            }
        }

        let first_params = build_new_session_params(config, requested.is_some());
        let result = match self
            .request_with_timeout("session/new", first_params, ACP_INITIALIZE_TIMEOUT)
            .await
        {
            Ok(result) => result,
            Err(first_error) if requested.is_some() => {
                tracing::debug!(
                    worker_pid = ?self.pid,
                    "acp session/new with resume id failed; retrying without sessionId"
                );
                let fallback_params = build_new_session_params(config, false);
                self.request_with_timeout("session/new", fallback_params, ACP_INITIALIZE_TIMEOUT)
                    .await
                    .map_err(|_| first_error)?
            }
            Err(error) => return Err(error),
        };
        extract_session_id(&result).ok_or_else(|| {
            AcpError::Protocol("session/new response did not include a session id".to_string())
        })
    }

    async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        let (request_id, response_rx) = self.start_request(method, params).await?;
        match tokio::time::timeout(timeout, response_rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => {
                self.remove_pending(request_id);
                Err(AcpError::ProcessExited)
            }
            Err(_) => {
                self.remove_pending(request_id);
                Err(AcpError::TimedOut)
            }
        }
    }

    async fn start_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(u64, oneshot::Receiver<Result<Value, AcpError>>), AcpError> {
        let request_id = self.next_request_id.fetch_add(1, Ordering::SeqCst);
        let (response_tx, response_rx) = oneshot::channel();
        {
            let mut pending = lock_unpoison(&self.pending_requests);
            pending.insert(request_id, response_tx);
        }
        let message = json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_json(&message).await {
            self.remove_pending(request_id);
            return Err(err);
        }
        Ok((request_id, response_rx))
    }

    fn remove_pending(&self, request_id: u64) {
        let mut pending = lock_unpoison(&self.pending_requests);
        pending.remove(&request_id);
    }

    async fn write_json(&self, message: &Value) -> Result<(), AcpError> {
        let mut bytes = serde_json::to_vec(message)
            .map_err(|err| AcpError::Protocol(format!("unable to encode JSON-RPC: {err}")))?;
        bytes.push(b'\n');
        let mut stdin_guard = self.stdin.lock().await;
        let Some(stdin) = stdin_guard.as_mut() else {
            return Err(AcpError::Closed);
        };
        stdin.write_all(&bytes).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn send_notification(&self, method: &str, params: Value) -> Result<(), AcpError> {
        let message = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.write_json(&message).await
    }

    pub async fn send_cancel(&self, acp_session_id: &str) -> Result<(), AcpError> {
        self.send_notification("session/cancel", json!({"sessionId": acp_session_id}))
            .await
    }

    pub async fn respond_permission(&self, rpc_id: Value, outcome: Value) -> Result<(), AcpError> {
        let message = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {"outcome": outcome},
        });
        self.write_json(&message).await
    }

    pub async fn run_prompt(
        &self,
        acp_session_id: &str,
        prompt: &str,
        turn_id: &str,
        cancel_rx: watch::Receiver<bool>,
        timeout: Duration,
        event_tx: mpsc::UnboundedSender<AcpIncoming>,
    ) -> Result<AcpTurnResult, AcpError> {
        self.set_event_sink(Some(event_tx));
        let result = self
            .run_prompt_inner(acp_session_id, prompt, turn_id, cancel_rx, timeout)
            .await;
        self.set_event_sink(None);
        result
    }

    async fn run_prompt_inner(
        &self,
        acp_session_id: &str,
        prompt: &str,
        turn_id: &str,
        mut cancel_rx: watch::Receiver<bool>,
        timeout: Duration,
    ) -> Result<AcpTurnResult, AcpError> {
        {
            let mut accumulator = lock_unpoison(&self.turn_accumulator);
            *accumulator = TurnAccumulator::default();
        }
        if *cancel_rx.borrow() {
            let _ = self.send_cancel(acp_session_id).await;
            return Err(AcpError::Cancelled);
        }

        let params = json!({
            "sessionId": acp_session_id,
            "prompt": [{"type": "text", "text": prompt}],
        });
        let (request_id, mut response_rx) = match self.start_request("session/prompt", params).await
        {
            Ok(pair) => pair,
            Err(err) => return Err(err),
        };

        let timeout_sleep = tokio::time::sleep(timeout);
        tokio::pin!(timeout_sleep);
        let mut exit_rx = self.exit_tx.subscribe();

        if *cancel_rx.borrow() {
            self.remove_pending(request_id);
            let _ = self.send_cancel(acp_session_id).await;
            return Err(AcpError::Cancelled);
        }
        if *exit_rx.borrow() {
            self.remove_pending(request_id);
            return Err(AcpError::ProcessExited);
        }

        tokio::select! {
            biased;
            response = &mut response_rx => {
                match response {
                    Ok(Ok(result)) => self.finish_prompt_result(result),
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(AcpError::ProcessExited),
                }
            }
            _ = &mut timeout_sleep => {
                tracing::debug!(turn_id = %turn_id, "acp prompt timed out");
                self.remove_pending(request_id);
                let _ = self.send_cancel(acp_session_id).await;
                Err(AcpError::TimedOut)
            }
            _ = wait_for_cancel(&mut cancel_rx) => {
                tracing::debug!(turn_id = %turn_id, "acp prompt cancelled");
                self.remove_pending(request_id);
                let _ = self.send_cancel(acp_session_id).await;
                Err(AcpError::Cancelled)
            }
            _ = wait_for_exit(&mut exit_rx) => {
                self.remove_pending(request_id);
                Err(AcpError::ProcessExited)
            }
        }
    }

    fn finish_prompt_result(&self, result: Value) -> Result<AcpTurnResult, AcpError> {
        let stop_reason = result
            .get("stopReason")
            .or_else(|| result.get("stop_reason"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if matches!(stop_reason.as_deref(), Some("cancelled" | "canceled")) {
            return Err(AcpError::Cancelled);
        }

        let accumulator = lock_unpoison(&self.turn_accumulator).clone();
        let (response_context, response_limit, response_output) = extract_usage_counts(&result);
        let context_tokens = if response_context > 0 {
            response_context
        } else {
            accumulator.context_tokens
        };
        let context_limit = if response_limit > 0 {
            response_limit
        } else {
            accumulator.context_limit
        };
        let output_tokens = if response_output > 0 {
            response_output
        } else {
            accumulator.output_tokens
        };
        Ok(AcpTurnResult {
            stop_reason,
            final_text: accumulator.output_text,
            context_tokens,
            context_limit,
            output_tokens,
            raw: result,
        })
    }

    fn set_event_sink(&self, sender: Option<mpsc::UnboundedSender<AcpIncoming>>) {
        let mut sink = lock_unpoison(&self.event_sink);
        *sink = sender;
    }

    /// Graceful shutdown: close the ACP session, close stdin, wait briefly, then
    /// terminate the whole process group with SIGTERM (5.5s grace) and SIGKILL.
    pub async fn shutdown(&self) -> Result<(), AcpError> {
        if self.shutdown_complete.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _shutdown_guard = self.shutdown_lock.lock().await;
        if self.shutdown_complete.load(Ordering::SeqCst) {
            return Ok(());
        }

        if !self.session_id.is_empty() {
            let _ = self
                .send_notification("session/close", json!({"sessionId": self.session_id}))
                .await;
        }
        {
            let mut stdin_guard = self.stdin.lock().await;
            let _ = stdin_guard.take();
        }

        let natural_deadline =
            tokio::time::Instant::now() + Duration::from_millis(SHUTDOWN_NATURAL_WAIT_MS);
        loop {
            let try_wait = {
                let mut child = self.child.lock().await;
                child.try_wait()
            };
            match try_wait {
                Ok(Some(_)) => {
                    self.finish_shutdown();
                    return Ok(());
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::debug!(
                        worker_pid = ?self.pid,
                        error = %err,
                        "acp worker try_wait failed during shutdown"
                    );
                }
            }
            if tokio::time::Instant::now() >= natural_deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(SHUTDOWN_POLL_INTERVAL_MS)).await;
        }

        let mut child = self.child.lock().await;
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            signal_process_group(pid, libc::SIGTERM);
        }
        #[cfg(not(unix))]
        {
            let _ = child.start_kill();
        }

        match tokio::time::timeout(
            Duration::from_millis(GRACEFUL_SIGTERM_WAIT_MS),
            child.wait(),
        )
        .await
        {
            Ok(Ok(_)) => {
                // The direct child is gone; sweep the group so grandchildren that
                // ignored SIGTERM cannot outlive this worker.
                #[cfg(unix)]
                if let Some(pid) = self.pid {
                    signal_process_group(pid, libc::SIGKILL);
                }
            }
            Ok(Err(err)) => {
                tracing::debug!(
                    worker_pid = ?self.pid,
                    error = %err,
                    "acp worker wait failed after SIGTERM"
                );
            }
            Err(_) => {
                #[cfg(unix)]
                if let Some(pid) = self.pid {
                    signal_process_group(pid, libc::SIGKILL);
                }
                #[cfg(not(unix))]
                {
                    let _ = child.kill().await;
                }
                let _ = child.wait().await;
            }
        }
        drop(child);
        self.finish_shutdown();
        Ok(())
    }

    fn finish_shutdown(&self) {
        self.shutdown_complete.store(true, Ordering::SeqCst);
        let _ = self.exit_tx.send_replace(true);
        fail_pending(&self.pending_requests);
    }
}

fn lock_unpoison<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn build_new_session_params(config: &AcpSpawnConfig, include_session_id: bool) -> Value {
    let mut params = Map::new();
    params.insert(
        "cwd".to_string(),
        Value::String(config.cwd.to_string_lossy().into_owned()),
    );
    params.insert("mcpServers".to_string(), Value::Array(Vec::new()));
    if include_session_id {
        if let Some(session_id) = config
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            params.insert(
                "sessionId".to_string(),
                Value::String(session_id.to_string()),
            );
        }
    }
    if let Some(provider) = config
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        params.insert("provider".to_string(), Value::String(provider.to_string()));
    }
    if let Some(model) = config
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        params.insert("model".to_string(), Value::String(model.to_string()));
    }
    Value::Object(params)
}

fn extract_session_id(result: &Value) -> Option<String> {
    result
        .get("sessionId")
        .or_else(|| result.get("session_id"))
        .or_else(|| result.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn normalize_kind(raw: &str) -> String {
    match raw.trim() {
        "userPrompt" | "user-prompt" => "user_prompt",
        "agentThoughtChunk" | "agent-thought-chunk" => "agent_thought_chunk",
        "agentMessageChunk" | "agent-message-chunk" => "agent_message_chunk",
        "toolCall" | "tool-call" => "tool_call",
        "toolCallUpdate" | "tool-call-update" => "tool_call_update",
        "usageUpdate" | "usage-update" => "usage_update",
        other => other,
    }
    .to_string()
}

fn lookup_value<'a>(scope: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let object = scope.as_object()?;
    for key in keys {
        if let Some(value) = object.get(*key) {
            if !value.is_null() {
                return Some(value);
            }
        }
    }
    None
}

fn lookup_tool_value<'a>(scope: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    for nested_key in ["toolCall", "tool_call"] {
        if let Some(nested) = scope.get(nested_key) {
            if let Some(value) = lookup_value(nested, keys) {
                return Some(value);
            }
        }
    }
    lookup_value(scope, keys)
}

fn lookup_str<'a>(scope: &'a Value, keys: &[&str]) -> Option<&'a str> {
    lookup_value(scope, keys).and_then(Value::as_str)
}

fn lookup_string(scope: &Value, keys: &[&str]) -> Option<String> {
    lookup_str(scope, keys)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn lookup_tool_string(scope: &Value, keys: &[&str]) -> Option<String> {
    lookup_tool_value(scope, keys)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn parse_tool_call(scope: &Value) -> (String, String, String, Value, Option<Value>) {
    let tool_call_id = lookup_tool_string(
        scope,
        &["toolCallId", "tool_call_id", "callId", "call_id", "id"],
    )
    .unwrap_or_default();
    let tool_name = lookup_tool_string(scope, &["toolName", "tool_name", "name", "title", "kind"])
        .unwrap_or_else(|| "unknown_tool".to_string());
    let tool_status = lookup_tool_string(scope, &["status", "toolStatus", "tool_status", "state"])
        .unwrap_or_else(|| "in_progress".to_string());
    let args = lookup_tool_value(
        scope,
        &["args", "arguments", "input", "rawInput", "raw_input"],
    )
    .cloned()
    .unwrap_or(Value::Null);
    let result = lookup_tool_value(scope, &["result", "output"]).cloned();
    (tool_call_id, tool_name, tool_status, args, result)
}

fn extract_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            if text.is_empty() {
                None
            } else {
                Some(text.clone())
            }
        }
        Value::Array(items) => {
            let mut combined = String::new();
            for item in items {
                if let Some(part) = extract_text(Some(item)) {
                    combined.push_str(&part);
                }
            }
            if combined.is_empty() {
                None
            } else {
                Some(combined)
            }
        }
        Value::Object(map) => {
            for key in ["text", "delta", "content", "value"] {
                if let Some(inner) = map.get(key) {
                    if let Some(text) = extract_text(Some(inner)) {
                        return Some(text);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn value_to_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_i64().and_then(|raw| u64::try_from(raw).ok())),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn lookup_u64(scope: &Value, keys: &[&str]) -> Option<u64> {
    lookup_value(scope, keys).and_then(value_to_u64)
}

fn extract_usage_counts(scope: &Value) -> (u64, u64, u64) {
    let usage = lookup_value(scope, &["usage"]).filter(|value| value.is_object());
    let source = usage.unwrap_or(scope);
    let context_tokens = lookup_u64(
        source,
        &[
            "contextTokens",
            "context_tokens",
            "inputTokens",
            "input_tokens",
            "totalTokens",
            "total_tokens",
        ],
    )
    .or_else(|| {
        lookup_u64(
            scope,
            &[
                "contextTokens",
                "context_tokens",
                "inputTokens",
                "input_tokens",
                "totalTokens",
                "total_tokens",
            ],
        )
    })
    .unwrap_or(0);
    let context_limit = lookup_u64(
        source,
        &[
            "contextLimit",
            "context_limit",
            "maxTokens",
            "max_tokens",
            "contextWindow",
            "context_window",
        ],
    )
    .or_else(|| {
        lookup_u64(
            scope,
            &[
                "contextLimit",
                "context_limit",
                "maxTokens",
                "max_tokens",
                "contextWindow",
                "context_window",
            ],
        )
    })
    .unwrap_or(0);
    let output_tokens = lookup_u64(
        source,
        &[
            "outputTokens",
            "output_tokens",
            "completionTokens",
            "completion_tokens",
        ],
    )
    .or_else(|| {
        lookup_u64(
            scope,
            &[
                "outputTokens",
                "output_tokens",
                "completionTokens",
                "completion_tokens",
            ],
        )
    })
    .unwrap_or(0);
    (context_tokens, context_limit, output_tokens)
}

fn json_id_to_u64(value: &Value) -> Option<u64> {
    value_to_u64(value)
}

fn record_event(accumulator: &Mutex<TurnAccumulator>, event: &AcpEvent) {
    let mut guard = lock_unpoison(accumulator);
    match event {
        AcpEvent::AgentMessageChunk { delta, .. } => guard.output_text.push_str(delta),
        AcpEvent::UsageUpdate {
            context_tokens,
            context_limit,
            output_tokens,
            ..
        } => {
            if *context_tokens > 0 {
                guard.context_tokens = *context_tokens;
            }
            if *context_limit > 0 {
                guard.context_limit = *context_limit;
            }
            if *output_tokens > 0 {
                guard.output_tokens = *output_tokens;
            }
        }
        _ => {}
    }
}

fn send_incoming(
    event_sink: &Mutex<Option<mpsc::UnboundedSender<AcpIncoming>>>,
    incoming: AcpIncoming,
) -> bool {
    let sender = {
        let sink = lock_unpoison(event_sink);
        sink.clone()
    };
    match sender {
        Some(sender) => sender.send(incoming).is_ok(),
        None => false,
    }
}

fn handle_stdout_message(
    message: Value,
    pending_requests: &Mutex<HashMap<u64, oneshot::Sender<Result<Value, AcpError>>>>,
    event_sink: &Mutex<Option<mpsc::UnboundedSender<AcpIncoming>>>,
    accumulator: &Mutex<TurnAccumulator>,
    worker_pid: Option<u32>,
) {
    let Some(object) = message.as_object() else {
        tracing::debug!(worker_pid = ?worker_pid, "acp stdout message was not an object");
        return;
    };

    if let Some(method) = object.get("method").and_then(Value::as_str) {
        let params = object.get("params").cloned().unwrap_or(Value::Null);
        if let Some(rpc_id) = object.get("id") {
            if method == "session/request_permission" {
                let delivered = send_incoming(
                    event_sink,
                    AcpIncoming::PermissionRequest {
                        rpc_id: rpc_id.clone(),
                        params,
                    },
                );
                if !delivered {
                    tracing::debug!(
                        worker_pid = ?worker_pid,
                        "acp permission request arrived with no active turn consumer"
                    );
                }
            } else {
                tracing::debug!(
                    worker_pid = ?worker_pid,
                    method = %method,
                    "acp worker reverse request ignored"
                );
            }
            return;
        }
        if method == "session/update" {
            let event = AcpEvent::from_params(&params);
            record_event(accumulator, &event);
            let _ = send_incoming(event_sink, AcpIncoming::Event(event));
        } else {
            tracing::debug!(
                worker_pid = ?worker_pid,
                method = %method,
                "acp notification ignored"
            );
        }
        return;
    }

    let Some(id_value) = object.get("id") else {
        return;
    };
    let Some(request_id) = json_id_to_u64(id_value) else {
        return;
    };
    let result = if let Some(error) = object.get("error") {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32_000);
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown ACP error")
            .to_string();
        let safe_message = sanitize_error_message(&message);
        tracing::warn!(
            worker_pid = ?worker_pid,
            request_id,
            code,
            rpc_message = %safe_message,
            "acp worker returned a json-rpc error response"
        );
        Err(AcpError::Rpc { code, message })
    } else {
        Ok(object.get("result").cloned().unwrap_or(Value::Null))
    };
    let sender = {
        let mut pending = lock_unpoison(pending_requests);
        pending.remove(&request_id)
    };
    match sender {
        Some(sender) => {
            let _ = sender.send(result);
        }
        None => {
            tracing::debug!(
                worker_pid = ?worker_pid,
                request_id,
                "acp response had no pending requester"
            );
        }
    }
}

fn fail_pending(pending_requests: &Mutex<HashMap<u64, oneshot::Sender<Result<Value, AcpError>>>>) {
    let senders: Vec<oneshot::Sender<Result<Value, AcpError>>> = {
        let mut pending = lock_unpoison(pending_requests);
        pending.drain().map(|(_, sender)| sender).collect()
    };
    for sender in senders {
        let _ = sender.send(Err(AcpError::ProcessExited));
    }
}

async fn read_stdout(
    stdout: ChildStdout,
    pending_requests: PendingRequestMap,
    event_sink: Arc<Mutex<Option<mpsc::UnboundedSender<AcpIncoming>>>>,
    accumulator: Arc<Mutex<TurnAccumulator>>,
    exit_tx: watch::Sender<bool>,
    worker_pid: Option<u32>,
) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        match reader.read_line(&mut line).await {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(message) => handle_stdout_message(
                            message,
                            &pending_requests,
                            &event_sink,
                            &accumulator,
                            worker_pid,
                        ),
                        Err(_) => {
                            tracing::debug!(
                                worker_pid = ?worker_pid,
                                line_bytes = trimmed.len(),
                                "acp stdout line was not valid JSON"
                            );
                        }
                    }
                }
                line.clear();
            }
            Err(err) => {
                tracing::debug!(
                    worker_pid = ?worker_pid,
                    error = %err,
                    "acp stdout reader stopped"
                );
                break;
            }
        }
    }
    let _ = exit_tx.send_replace(true);
    fail_pending(&pending_requests);
}

async fn read_stderr(stderr: ChildStderr, worker_pid: Option<u32>) {
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    let mut line_count: u64 = 0;
    loop {
        match reader.read_line(&mut line).await {
            Ok(0) => break,
            Ok(_) => {
                line_count = line_count.saturating_add(1);
                if line_count <= STDERR_DEBUG_LINE_LIMIT {
                    tracing::debug!(
                        worker_pid = ?worker_pid,
                        stderr_line_bytes = line.len(),
                        "acp worker stderr line content suppressed"
                    );
                }
                line.clear();
            }
            Err(_) => break,
        }
    }
    if line_count > STDERR_DEBUG_LINE_LIMIT {
        tracing::debug!(
            worker_pid = ?worker_pid,
            suppressed_lines = line_count - STDERR_DEBUG_LINE_LIMIT,
            "acp worker emitted additional stderr lines"
        );
    }
}

async fn wait_for_cancel(cancel_rx: &mut watch::Receiver<bool>) {
    if *cancel_rx.borrow() {
        return;
    }
    loop {
        if cancel_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if *cancel_rx.borrow() {
            return;
        }
    }
}

async fn wait_for_exit(exit_rx: &mut watch::Receiver<bool>) {
    if *exit_rx.borrow() {
        return;
    }
    loop {
        if exit_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if *exit_rx.borrow() {
            return;
        }
    }
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: i32) {
    if let Ok(raw_pid) = libc::pid_t::try_from(pid) {
        if raw_pid > 0 {
            let _ = unsafe { libc::kill(-raw_pid, signal) };
        }
    }
}
