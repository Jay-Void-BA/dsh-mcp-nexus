use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::config::GRACEFUL_SIGTERM_WAIT_MS;
use crate::models::MAX_STDOUT_LINE_BYTES;
use crate::pool::{sanitize_error_line, sanitize_error_message};

const ACP_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
/// Bound every stdin lock acquisition and write so a wedged worker cannot
/// block the cancellation or shutdown path forever.
const STDIN_IO_TIMEOUT_MS: u64 = 5_000;
/// Bound the standard `session/close` JSON-RPC request round-trip.
const SESSION_CLOSE_TIMEOUT_MS: u64 = 2_000;
const SHUTDOWN_NATURAL_WAIT_MS: u64 = 250;
const SHUTDOWN_POLL_INTERVAL_MS: u64 = 25;
const STDERR_DEBUG_LINE_LIMIT: u64 = 64;
const STDERR_TAIL_MAX_LINES: usize = 40;
const STDERR_TAIL_MAX_CHARS: usize = 8_192;
const STDERR_TAIL_SETTLE_MS: u64 = 250;

/// Maximum time to keep the `session/prompt` request pending after sending
/// `session/cancel`, so DSH can finish the active tool call and persist
/// `turn_end` before the worker is shut down.
const CANCEL_ACK_GRACE_MS: u64 = 5_000;
/// A worker that has stopped reading stdin must not be able to block the
/// cancellation path before the acknowledgement grace window even starts.
const CANCEL_SEND_TIMEOUT_MS: u64 = 500;
/// Linux can transiently report `ETXTBSY` when a concurrently forked test
/// process still inherits the write handle of a freshly created mock script.
const SPAWN_ETXTBSY_MAX_RETRIES: u32 = 5;
const SPAWN_ETXTBSY_BACKOFF_MS: u64 = 20;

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
    #[error("ACP worker handshake failed: {message}")]
    SpawnWithStderr {
        message: String,
        stderr_tail: Option<String>,
    },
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
    #[error("ACP response stream was idle for too long")]
    IdleTimedOut,
    #[error("ACP stdin is closed")]
    Closed,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl AcpError {
    /// Stable, low-cardinality code for session diagnostics and UI grouping.
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::Spawn(_) | Self::SpawnWithStderr { .. } => "spawn_failed",
            Self::Protocol(_) => "protocol_error",
            Self::Rpc { .. } => "rpc_error",
            Self::ProcessExited => "worker_exited",
            Self::Cancelled => "cancelled",
            Self::TimedOut => "timeout",
            Self::IdleTimedOut => "idle_timeout",
            Self::Closed | Self::Io(_) => "io_error",
        }
    }

    /// Best-effort worker stderr captured by the handshake-failure path.
    pub fn stderr_tail(&self) -> Option<&str> {
        match self {
            Self::SpawnWithStderr { stderr_tail, .. } => stderr_tail.as_deref(),
            _ => None,
        }
    }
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
                let usage = lookup_nested_usage(scope)
                    .cloned()
                    .unwrap_or_else(|| scope.clone());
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
pub struct AcpPromptResult {
    pub stop_reason: Option<String>,
    pub final_text: String,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub thought_chars: u64,
    #[serde(default)]
    pub message_chars: u64,
    #[serde(default)]
    pub tool_call_count: u32,
    #[serde(default)]
    pub trailing_thought_chars: u64,
    #[serde(default)]
    pub trailing_message_chars: u64,
    pub raw: Value,
}

/// Snapshot of accumulated progress for the in-flight prompt turn.
#[derive(Debug, Clone, Default)]
pub struct AcpTurnSnapshot {
    pub output_text: String,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    pub thought_chars: u64,
    pub message_chars: u64,
    pub tool_call_count: u32,
}

/// Backward-compatible name used by existing pool call sites.
pub type AcpTurnResult = AcpPromptResult;
/// Alternate public name for prompt-outcome consumers.
pub type PromptOutcome = AcpPromptResult;

#[derive(Debug, Clone, Default)]
struct TurnAccumulator {
    output_text: String,
    context_tokens: u64,
    context_limit: u64,
    output_tokens: u64,
    thought_chars: u64,
    message_chars: u64,
    trailing_thought_chars: u64,
    trailing_message_chars: u64,
    tool_call_count: u32,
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
    stderr_buf: Arc<Mutex<VecDeque<String>>>,
    exit_tx: watch::Sender<bool>,
    activity_tx: watch::Sender<u64>,
    response_idle_timeout_ms: AtomicU64,
    stdout_reader: JoinHandle<()>,
    stderr_reader: JoinHandle<()>,
    shutdown_lock: tokio::sync::Mutex<()>,
    shutdown_complete: AtomicBool,
    session_id: String,
    cwd: PathBuf,
    pid: Option<u32>,
}

/// Build a fresh worker command for one spawn attempt.
fn worker_command(config: &AcpSpawnConfig) -> Command {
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
    command
}

#[cfg(unix)]
fn is_executable_file_busy(err: &std::io::Error) -> bool {
    err.raw_os_error() == Some(libc::ETXTBSY)
}

#[cfg(not(unix))]
fn is_executable_file_busy(_err: &std::io::Error) -> bool {
    false
}

/// Spawn the worker, rebuilding `Command` and backing off on Linux `ETXTBSY`.
async fn spawn_worker_child(config: &AcpSpawnConfig) -> Result<Child, AcpError> {
    let mut retries = 0;
    loop {
        let mut command = worker_command(config);
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(err) => {
                if !is_executable_file_busy(&err) || retries >= SPAWN_ETXTBSY_MAX_RETRIES {
                    return Err(AcpError::Spawn(format!(
                        "unable to start '{}': {err}",
                        config.dsh_bin
                    )));
                }
                retries += 1;
                tokio::time::sleep(Duration::from_millis(
                    SPAWN_ETXTBSY_BACKOFF_MS * u64::from(retries),
                ))
                .await;
            }
        }
    }
}

impl AcpWorker {
    pub async fn spawn(config: AcpSpawnConfig) -> Result<Self, AcpError> {
        let mut child = spawn_worker_child(&config).await?;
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
        let stderr_buf = Arc::new(Mutex::new(VecDeque::new()));
        let (exit_tx, _exit_rx) = watch::channel(false);
        let (activity_tx, _activity_rx) = watch::channel(0_u64);

        let stdout_reader = tokio::spawn(read_stdout(
            stdout,
            pending_requests.clone(),
            event_sink.clone(),
            turn_accumulator.clone(),
            exit_tx.clone(),
            activity_tx.clone(),
            pid,
        ));
        let stderr_reader = tokio::spawn(read_stderr(stderr, pid, stderr_buf.clone()));

        let mut worker = Self {
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            pending_requests,
            next_request_id: AtomicU64::new(1),
            event_sink,
            turn_accumulator,
            stderr_buf,
            exit_tx,
            activity_tx,
            response_idle_timeout_ms: AtomicU64::new(0),
            stdout_reader,
            stderr_reader,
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
                let stderr_tail = worker.wait_for_stderr_tail().await;
                let safe_error = sanitize_error_message(&err.to_string());
                tracing::warn!(
                    worker_pid = ?worker.pid,
                    error = %safe_error,
                    stderr_tail = ?stderr_tail.as_deref(),
                    "acp worker handshake failed"
                );
                let _ = worker.shutdown().await;
                Err(AcpError::SpawnWithStderr {
                    message: err.to_string(),
                    stderr_tail,
                })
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

    /// Sanitized tail of the worker's recent stderr output, if any.
    pub fn stderr_tail(&self) -> Option<String> {
        stderr_tail_from_buffer(&self.stderr_buf)
    }

    pub(crate) async fn wait_for_stderr_tail(&self) -> Option<String> {
        if let Some(tail) = self.stderr_tail() {
            return Some(tail);
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(STDERR_TAIL_SETTLE_MS);
        loop {
            if let Some(tail) = self.stderr_tail() {
                return Some(tail);
            }
            if tokio::time::Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    pub fn is_exited(&self) -> bool {
        *self.exit_tx.borrow()
    }

    /// Reads partial progress captured so far for the current prompt turn.
    pub fn turn_snapshot(&self) -> AcpTurnSnapshot {
        let guard = lock_unpoison(&self.turn_accumulator);
        AcpTurnSnapshot {
            output_text: guard.output_text.clone(),
            context_tokens: guard.context_tokens,
            context_limit: guard.context_limit,
            output_tokens: guard.output_tokens,
            thought_chars: guard.thought_chars,
            message_chars: guard.message_chars,
            tool_call_count: guard.tool_call_count,
        }
    }

    /// Enables per-turn stdout idle detection. `0` disables it.
    pub fn set_response_idle_timeout_ms(&self, timeout_ms: u64) {
        self.response_idle_timeout_ms
            .store(timeout_ms, Ordering::Relaxed);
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
            let resume_params = json!({
                "sessionId": requested_session_id,
                "cwd": config.cwd.to_string_lossy().into_owned(),
                "mcpServers": [],
            });
            match self
                .request_with_timeout("session/resume", resume_params, ACP_INITIALIZE_TIMEOUT)
                .await
            {
                Ok(result) => {
                    return Ok(extract_session_id(&result)
                        .unwrap_or_else(|| requested_session_id.to_string()));
                }
                Err(err) => {
                    let method_not_found = matches!(&err, AcpError::Rpc { code: -32601, .. });
                    let safe_error = sanitize_error_message(&err.to_string());
                    tracing::warn!(
                        worker_pid = ?self.pid,
                        requested_session_id = %requested_session_id,
                        method_not_found,
                        error = %safe_error,
                        "acp session/resume unavailable; explicitly falling back to session/new"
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
        let write = async {
            let mut stdin_guard = self.stdin.lock().await;
            let Some(stdin) = stdin_guard.as_mut() else {
                return Err(AcpError::Closed);
            };
            stdin.write_all(&bytes).await?;
            stdin.flush().await?;
            Ok::<(), AcpError>(())
        };
        match tokio::time::timeout(Duration::from_millis(STDIN_IO_TIMEOUT_MS), write).await {
            Ok(result) => result,
            Err(_) => Err(AcpError::TimedOut),
        }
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
    ) -> Result<AcpPromptResult, AcpError> {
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
    ) -> Result<AcpPromptResult, AcpError> {
        {
            let mut accumulator = lock_unpoison(&self.turn_accumulator);
            *accumulator = TurnAccumulator::default();
        }
        if *cancel_rx.borrow() {
            let _ = tokio::time::timeout(
                Duration::from_millis(CANCEL_SEND_TIMEOUT_MS),
                self.send_cancel(acp_session_id),
            )
            .await;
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
        let idle_timeout_ms = self.response_idle_timeout_ms.load(Ordering::Relaxed);
        let idle_enabled = idle_timeout_ms > 0;
        let idle_duration = Duration::from_millis(idle_timeout_ms.max(1));
        let mut activity_rx = self.activity_tx.subscribe();

        if *cancel_rx.borrow() {
            return self
                .await_cancel_ack(
                    acp_session_id,
                    turn_id,
                    request_id,
                    &mut response_rx,
                    &mut exit_rx,
                    false,
                )
                .await;
        }
        if *exit_rx.borrow() {
            self.remove_pending(request_id);
            return Err(AcpError::ProcessExited);
        }

        tokio::select! {
            biased;
            response = &mut response_rx => {
                match response {
                    Ok(Ok(result)) => {
                        let stop_reason = extract_stop_reason(&result);
                        if matches!(stop_reason.as_deref(), Some("cancelled" | "canceled")) {
                            tracing::info!(
                                session_id = %acp_session_id,
                                turn_id = %turn_id,
                                worker_pid = ?self.pid,
                                request_id,
                                stop_reason = ?stop_reason,
                                graceful_ack = true,
                                "acp prompt ended cancelled by worker"
                            );
                        }
                        self.finish_prompt_result(result)
                    }
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(AcpError::ProcessExited),
                }
            }
            _ = &mut timeout_sleep => {
                tracing::debug!(turn_id = %turn_id, "acp prompt timed out");
                self.await_cancel_ack(
                    acp_session_id,
                    turn_id,
                    request_id,
                    &mut response_rx,
                    &mut exit_rx,
                    true,
                )
                .await
            }
            _ = wait_for_cancel(&mut cancel_rx) => {
                tracing::debug!(turn_id = %turn_id, "acp prompt cancelled");
                self.await_cancel_ack(
                    acp_session_id,
                    turn_id,
                    request_id,
                    &mut response_rx,
                    &mut exit_rx,
                    false,
                )
                .await
            }
            _ = wait_for_exit(&mut exit_rx) => {
                self.remove_pending(request_id);
                Err(AcpError::ProcessExited)
            }
            _ = wait_for_idle(&mut activity_rx, idle_duration), if idle_enabled => {
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    idle_timeout_ms,
                    "acp response stream idle timeout"
                );
                let _ = self
                    .await_cancel_ack(
                        acp_session_id,
                        turn_id,
                        request_id,
                        &mut response_rx,
                        &mut exit_rx,
                        false,
                    )
                    .await;
                Err(AcpError::IdleTimedOut)
            }
        }
    }

    /// Sends `session/cancel` and keeps the prompt request pending until DSH
    /// acknowledges the cancellation (normally `stopReason: "cancelled"`) or
    /// exits, bounded by [`CANCEL_ACK_GRACE_MS`]. Keeping the request pending is
    /// what gives the worker time to finish its active tool call and persist
    /// `turn_end`; only the grace-expired and process-exit paths drop it.
    async fn await_cancel_ack(
        &self,
        acp_session_id: &str,
        turn_id: &str,
        request_id: u64,
        response_rx: &mut oneshot::Receiver<Result<Value, AcpError>>,
        exit_rx: &mut watch::Receiver<bool>,
        timed_out: bool,
    ) -> Result<AcpPromptResult, AcpError> {
        let cancel_kind = if timed_out { "timeout" } else { "cancelled" };
        match tokio::time::timeout(
            Duration::from_millis(CANCEL_SEND_TIMEOUT_MS),
            self.send_cancel(acp_session_id),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                let safe_error = sanitize_error_message(&err.to_string());
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    error = %safe_error,
                    "failed to send session/cancel; waiting for worker acknowledgement anyway"
                );
            }
            Err(_) => {
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    timeout_ms = CANCEL_SEND_TIMEOUT_MS,
                    "timed out sending session/cancel; waiting for worker acknowledgement anyway"
                );
            }
        }

        match wait_for_cancel_ack(response_rx, exit_rx, CANCEL_ACK_GRACE_MS).await {
            CancelAck::Response(Ok(result)) => {
                let stop_reason = extract_stop_reason(&result);
                tracing::info!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    stop_reason = ?stop_reason,
                    graceful_ack = true,
                    "acp prompt cancel acknowledged; worker can persist turn_end"
                );
                Err(cancelled_error(timed_out))
            }
            CancelAck::Response(Err(err)) => {
                self.remove_pending(request_id);
                let safe_error = sanitize_error_message(&err.to_string());
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    graceful_ack = true,
                    rpc_error = %safe_error,
                    "acp prompt cancel was answered with an rpc error"
                );
                Err(cancelled_error(timed_out))
            }
            CancelAck::Exited => {
                self.remove_pending(request_id);
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    graceful_ack = false,
                    ack_failure = "worker_exited",
                    "acp worker exited before acknowledging cancellation"
                );
                Err(cancelled_error(timed_out))
            }
            CancelAck::GraceExpired => {
                self.remove_pending(request_id);
                tracing::warn!(
                    session_id = %acp_session_id,
                    turn_id = %turn_id,
                    worker_pid = ?self.pid,
                    request_id,
                    cancel_kind,
                    graceful_ack = false,
                    ack_failure = "grace_expired",
                    grace_ms = CANCEL_ACK_GRACE_MS,
                    "acp worker did not acknowledge cancellation within grace window"
                );
                Err(cancelled_error(timed_out))
            }
        }
    }

    fn finish_prompt_result(&self, result: Value) -> Result<AcpPromptResult, AcpError> {
        let stop_reason = extract_stop_reason(&result);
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
        Ok(AcpPromptResult {
            stop_reason,
            final_text: accumulator.output_text,
            context_tokens,
            context_limit,
            output_tokens,
            thought_chars: accumulator.thought_chars,
            message_chars: accumulator.message_chars,
            tool_call_count: accumulator.tool_call_count,
            trailing_thought_chars: accumulator.trailing_thought_chars,
            trailing_message_chars: accumulator.trailing_message_chars,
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
            let close_params = json!({"sessionId": self.session_id});
            let close = self.request_with_timeout(
                "session/close",
                close_params,
                Duration::from_millis(SESSION_CLOSE_TIMEOUT_MS),
            );
            match tokio::time::timeout(Duration::from_millis(SESSION_CLOSE_TIMEOUT_MS), close).await
            {
                Ok(Ok(_)) => {}
                Ok(Err(err)) => {
                    let safe_error = sanitize_error_message(&err.to_string());
                    tracing::warn!(
                        worker_pid = ?self.pid,
                        error = %safe_error,
                        "acp session/close request failed"
                    );
                }
                Err(_) => {
                    tracing::warn!(
                        worker_pid = ?self.pid,
                        timeout_ms = SESSION_CLOSE_TIMEOUT_MS,
                        "acp session/close request timed out"
                    );
                }
            }
        }

        let stdin_closed = match tokio::time::timeout(
            Duration::from_millis(STDIN_IO_TIMEOUT_MS),
            self.stdin.lock(),
        )
        .await
        {
            Ok(mut stdin_guard) => {
                let _ = stdin_guard.take();
                true
            }
            Err(_) => {
                tracing::warn!(
                    worker_pid = ?self.pid,
                    timeout_ms = STDIN_IO_TIMEOUT_MS,
                    "timed out acquiring acp stdin for shutdown; escalating to SIGTERM/SIGKILL"
                );
                false
            }
        };

        if stdin_closed {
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
        self.stdout_reader.abort();
        self.stderr_reader.abort();
        self.shutdown_complete.store(true, Ordering::SeqCst);
        let _ = self.exit_tx.send_replace(true);
        fail_pending(&self.pending_requests);
    }
}

impl Drop for AcpWorker {
    fn drop(&mut self) {
        if self.shutdown_complete.load(Ordering::SeqCst) {
            return;
        }
        // `shutdown()` was bypassed (for example when an `Arc<AcpWorker>` was
        // dropped during a cancellation storm). Kill the whole process group
        // synchronously so grandchildren cannot outlive this value, then abort
        // the reader tasks so their pipe FDs are released promptly.
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            signal_process_group(pid, libc::SIGKILL);
        }
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.start_kill();
        }
        self.stdout_reader.abort();
        self.stderr_reader.abort();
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

fn extract_stop_reason(result: &Value) -> Option<String> {
    result
        .get("stopReason")
        .or_else(|| result.get("stop_reason"))
        .and_then(Value::as_str)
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
    let result = parse_tool_result(
        scope,
        &[
            "result",
            "output",
            "rawOutput",
            "raw_output",
            "content",
            "response",
        ],
    );
    (tool_call_id, tool_name, tool_status, args, result)
}

/// Finds the first non-empty, readable tool result. Each candidate is normalized
/// before deciding it is usable, so an empty `content` placeholder cannot mask a
/// later populated `response`/`rawOutput` field.
fn parse_tool_result(scope: &Value, keys: &[&str]) -> Option<Value> {
    for nested_key in ["toolCall", "tool_call"] {
        if let Some(nested) = scope.get(nested_key) {
            if let Some(value) = normalized_tool_result_in_scope(nested, keys) {
                return Some(value);
            }
        }
    }
    normalized_tool_result_in_scope(scope, keys)
}

fn normalized_tool_result_in_scope(scope: &Value, keys: &[&str]) -> Option<Value> {
    let object = scope.as_object()?;
    for key in keys {
        let Some(value) = object.get(*key) else {
            continue;
        };
        if !is_meaningful_value(value) {
            continue;
        }
        if let Some(normalized) = normalize_tool_result(value) {
            if is_meaningful_value(&normalized) {
                return Some(normalized);
            }
        }
    }
    None
}

fn is_meaningful_value(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => !items.is_empty() && items.iter().any(is_meaningful_value),
        Value::Object(map) => !map.is_empty(),
        Value::Bool(_) | Value::Number(_) => true,
    }
}

enum ContentText {
    Pure(String),
    Empty,
    Structured,
}

fn normalize_tool_result(value: &Value) -> Option<Value> {
    match classify_content_text(value) {
        ContentText::Pure(text) => Some(Value::String(text)),
        ContentText::Empty => None,
        ContentText::Structured => Some(value.clone()),
    }
}

/// Classifies an ACP content block. Pure text blocks (including nested
/// `{"type":"content","content":{"type":"text",...}}` wrappers) are merged into
/// one newline-separated string, while diff/resource/unknown blocks stay
/// structured so the UI can still render paths and before/after text.
fn classify_content_text(value: &Value) -> ContentText {
    match value {
        Value::String(text) => {
            if text.trim().is_empty() {
                ContentText::Empty
            } else {
                ContentText::Pure(text.clone())
            }
        }
        Value::Array(items) => classify_content_array(items),
        Value::Object(map) => classify_content_object(map),
        Value::Null => ContentText::Empty,
        Value::Bool(_) | Value::Number(_) => ContentText::Structured,
    }
}

fn classify_content_array(items: &[Value]) -> ContentText {
    if items.is_empty() {
        return ContentText::Empty;
    }
    let mut parts: Vec<String> = Vec::new();
    for item in items {
        match classify_content_text(item) {
            ContentText::Pure(text) => {
                if !text.is_empty() {
                    parts.push(text);
                }
            }
            ContentText::Empty => {}
            ContentText::Structured => return ContentText::Structured,
        }
    }
    if parts.is_empty() {
        ContentText::Empty
    } else {
        ContentText::Pure(parts.join("\n"))
    }
}

fn classify_content_object(map: &Map<String, Value>) -> ContentText {
    if let Some(kind) = map.get("type").and_then(Value::as_str) {
        return match kind.trim() {
            "text" => map
                .get("text")
                .or_else(|| map.get("content"))
                .map(classify_text_payload)
                .unwrap_or(ContentText::Empty),
            "content" => map
                .get("content")
                .map(classify_content_text)
                .unwrap_or(ContentText::Empty),
            _ => ContentText::Structured,
        };
    }

    // A bare wrapper is only flattened when it carries nothing but text. Any
    // extra metadata (`path`, `oldText`, `newText`, `truncated`, ...) means the
    // caller should keep the structured value instead of losing those fields.
    let plain_text_container = map
        .keys()
        .all(|key| matches!(key.as_str(), "text" | "content" | "annotations" | "_meta"));
    if !plain_text_container {
        return ContentText::Structured;
    }

    if let Some(content) = map.get("content") {
        match classify_content_text(content) {
            ContentText::Structured => return ContentText::Structured,
            ContentText::Pure(text) => return ContentText::Pure(text),
            ContentText::Empty => {}
        }
    }
    if let Some(text) = map.get("text") {
        return classify_text_payload(text);
    }
    if map.is_empty() {
        ContentText::Empty
    } else {
        ContentText::Structured
    }
}

fn classify_text_payload(value: &Value) -> ContentText {
    match value {
        Value::String(text) => {
            if text.trim().is_empty() {
                ContentText::Empty
            } else {
                ContentText::Pure(text.clone())
            }
        }
        Value::Array(items) => classify_content_array(items),
        other => classify_content_text(other),
    }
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

fn lookup_nested_usage(scope: &Value) -> Option<&Value> {
    let object = scope.as_object()?;
    for key in ["usage", "tokenUsage", "token_usage", "tokens"] {
        if let Some(value) = object.get(key) {
            if value.is_object() {
                return Some(value);
            }
        }
    }
    None
}

fn extract_usage_counts(scope: &Value) -> (u64, u64, u64) {
    let nested = lookup_nested_usage(scope);
    let context_tokens = lookup_usage_u64(
        nested,
        scope,
        &[
            "used",
            "usedTokens",
            "used_tokens",
            "contextTokens",
            "context_tokens",
            "inputTokens",
            "input_tokens",
            "promptTokens",
            "prompt_tokens",
            "totalTokens",
            "total_tokens",
        ],
    );
    let context_limit = lookup_usage_u64(
        nested,
        scope,
        &[
            "size",
            "contextSize",
            "context_size",
            "contextLimit",
            "context_limit",
            "maxTokens",
            "max_tokens",
            "contextWindow",
            "context_window",
            "windowSize",
            "window_size",
            "limit",
        ],
    );
    let output_tokens = lookup_usage_u64(
        nested,
        scope,
        &[
            "outputTokens",
            "output_tokens",
            "completionTokens",
            "completion_tokens",
            "generatedTokens",
            "generated_tokens",
        ],
    );
    (context_tokens, context_limit, output_tokens)
}

fn lookup_usage_u64(nested: Option<&Value>, scope: &Value, keys: &[&str]) -> u64 {
    nested
        .and_then(|usage| lookup_u64(usage, keys))
        .or_else(|| lookup_u64(scope, keys))
        .unwrap_or(0)
}

fn json_id_to_u64(value: &Value) -> Option<u64> {
    value_to_u64(value)
}

fn record_event(accumulator: &Mutex<TurnAccumulator>, event: &AcpEvent) {
    let mut guard = lock_unpoison(accumulator);
    match event {
        AcpEvent::AgentThoughtChunk { delta, .. } => {
            let chars = u64::try_from(delta.chars().count()).unwrap_or(u64::MAX);
            guard.thought_chars = guard.thought_chars.saturating_add(chars);
            guard.trailing_thought_chars = guard.trailing_thought_chars.saturating_add(chars);
        }
        AcpEvent::AgentMessageChunk { delta, .. } => {
            let chars = u64::try_from(delta.chars().count()).unwrap_or(u64::MAX);
            guard.message_chars = guard.message_chars.saturating_add(chars);
            guard.trailing_message_chars = guard.trailing_message_chars.saturating_add(chars);
            guard.output_text.push_str(delta);
        }
        AcpEvent::ToolCall { .. } => {
            guard.tool_call_count = guard.tool_call_count.saturating_add(1);
            guard.trailing_thought_chars = 0;
            guard.trailing_message_chars = 0;
        }
        AcpEvent::ToolCallUpdate { .. } => {
            guard.trailing_thought_chars = 0;
            guard.trailing_message_chars = 0;
        }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BoundedLine {
    Eof,
    Line,
    Oversized,
}

fn append_bounded_line(buffer: &mut Vec<u8>, bytes: &[u8], max_bytes: usize) -> bool {
    let remaining = max_bytes.saturating_sub(buffer.len());
    if bytes.len() > remaining {
        buffer.extend_from_slice(&bytes[..remaining]);
        false
    } else {
        buffer.extend_from_slice(bytes);
        true
    }
}

/// Reads one newline-delimited stdout record while enforcing `max_bytes`.
/// Oversized records are drained through their newline and discarded so the
/// next valid JSON-RPC message can still be parsed without resynchronizing.
async fn read_stdout_line<R>(
    reader: &mut R,
    line: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<BoundedLine>
where
    R: AsyncBufRead + Unpin,
{
    line.clear();
    let mut oversized = false;
    loop {
        let (consumed, fits, has_newline) = {
            let available = reader.fill_buf().await?;
            if available.is_empty() {
                return Ok(if oversized {
                    BoundedLine::Oversized
                } else if line.is_empty() {
                    BoundedLine::Eof
                } else {
                    BoundedLine::Line
                });
            }
            if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
                let fits = append_bounded_line(line, &available[..newline], max_bytes);
                (newline + 1, fits, true)
            } else {
                let fits = append_bounded_line(line, available, max_bytes);
                (available.len(), fits, false)
            }
        };
        oversized |= !fits;
        reader.consume(consumed);
        if has_newline {
            if oversized {
                line.clear();
                return Ok(BoundedLine::Oversized);
            }
            return Ok(BoundedLine::Line);
        }
    }
}

async fn read_stdout(
    stdout: ChildStdout,
    pending_requests: PendingRequestMap,
    event_sink: Arc<Mutex<Option<mpsc::UnboundedSender<AcpIncoming>>>>,
    accumulator: Arc<Mutex<TurnAccumulator>>,
    exit_tx: watch::Sender<bool>,
    activity_tx: watch::Sender<u64>,
    worker_pid: Option<u32>,
) {
    let mut reader = BufReader::new(stdout);
    let mut line = Vec::new();
    loop {
        match read_stdout_line(&mut reader, &mut line, MAX_STDOUT_LINE_BYTES).await {
            Ok(BoundedLine::Eof) => break,
            Ok(BoundedLine::Line) => {
                activity_tx.send_modify(|sequence| {
                    *sequence = sequence.wrapping_add(1);
                });
                let Some(trimmed) = std::str::from_utf8(&line)
                    .ok()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                else {
                    tracing::debug!(
                        worker_pid = ?worker_pid,
                        line_bytes = line.len(),
                        "acp stdout line was empty or not valid utf-8"
                    );
                    line.clear();
                    continue;
                };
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
                line.clear();
            }
            Ok(BoundedLine::Oversized) => {
                activity_tx.send_modify(|sequence| {
                    *sequence = sequence.wrapping_add(1);
                });
                tracing::warn!(
                    worker_pid = ?worker_pid,
                    line_bytes = line.len(),
                    max_stdout_line_bytes = MAX_STDOUT_LINE_BYTES,
                    "acp stdout line exceeded the size limit and was discarded"
                );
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

async fn read_stderr(
    stderr: ChildStderr,
    worker_pid: Option<u32>,
    stderr_buf: Arc<Mutex<VecDeque<String>>>,
) {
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
                let trimmed = line.trim_end();
                if !trimmed.is_empty() {
                    append_stderr_line(&stderr_buf, trimmed);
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

fn append_stderr_line(buffer: &Mutex<VecDeque<String>>, raw: &str) {
    let sanitized = sanitize_error_line(raw.trim_end());
    if sanitized.trim().is_empty() {
        return;
    }
    let mut lines = lock_unpoison(buffer);
    lines.push_back(tail_chars(&sanitized, STDERR_TAIL_MAX_CHARS));
    while lines.len() > STDERR_TAIL_MAX_LINES {
        lines.pop_front();
    }
    while stderr_lines_chars(&lines) > STDERR_TAIL_MAX_CHARS {
        if lines.len() > 1 {
            lines.pop_front();
            continue;
        }
        if let Some(line) = lines.front_mut() {
            *line = tail_chars(line, STDERR_TAIL_MAX_CHARS);
        }
        break;
    }
}

fn stderr_lines_chars(lines: &VecDeque<String>) -> usize {
    let chars: usize = lines.iter().map(|line| line.chars().count()).sum();
    chars.saturating_add(lines.len().saturating_sub(1))
}

fn stderr_tail_from_buffer(buffer: &Mutex<VecDeque<String>>) -> Option<String> {
    let lines = lock_unpoison(buffer);
    if lines.is_empty() {
        return None;
    }
    let joined = lines.iter().cloned().collect::<Vec<_>>().join("\n");
    let tail = tail_chars(&joined, STDERR_TAIL_MAX_CHARS);
    if tail.trim().is_empty() {
        None
    } else {
        Some(tail)
    }
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    chars[chars.len() - max_chars..].iter().collect()
}

#[derive(Debug)]
enum CancelAck {
    Response(Result<Value, AcpError>),
    Exited,
    GraceExpired,
}

/// Waits for the worker to answer a cancelled `session/prompt` request. The
/// response future is polled before the exit watch so a graceful `turn_end`
/// acknowledgement wins a tie against process teardown.
async fn wait_for_cancel_ack(
    response_rx: &mut oneshot::Receiver<Result<Value, AcpError>>,
    exit_rx: &mut watch::Receiver<bool>,
    grace_ms: u64,
) -> CancelAck {
    let grace = tokio::time::sleep(Duration::from_millis(grace_ms));
    tokio::pin!(grace);
    tokio::select! {
        biased;
        response = &mut *response_rx => match response {
            Ok(result) => CancelAck::Response(result),
            Err(_) => CancelAck::Exited,
        },
        _ = wait_for_exit(exit_rx) => CancelAck::Exited,
        _ = &mut grace => CancelAck::GraceExpired,
    }
}

fn cancelled_error(timed_out: bool) -> AcpError {
    if timed_out {
        AcpError::TimedOut
    } else {
        AcpError::Cancelled
    }
}

/// Completes only after no stdout activity has arrived for `idle`.
async fn wait_for_idle(activity_rx: &mut watch::Receiver<u64>, idle: Duration) {
    loop {
        match tokio::time::timeout(idle, activity_rx.changed()).await {
            Ok(Ok(())) => continue,
            // The stdout reader exited; `wait_for_exit` in the `select!` reports
            // `ProcessExited`, so a closed channel must never trigger `IdleTimedOut`.
            Ok(Err(_)) => std::future::pending::<()>().await,
            Err(_) => return,
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool_result(scope: &Value) -> Option<Value> {
        parse_tool_call(scope).4
    }

    #[cfg(unix)]
    #[test]
    fn etxtbsy_is_classified_as_retryable_spawn_error() {
        let busy = std::io::Error::from_raw_os_error(libc::ETXTBSY);
        assert!(is_executable_file_busy(&busy));
        let denied = std::io::Error::from_raw_os_error(libc::EACCES);
        assert!(!is_executable_file_busy(&denied));
    }

    #[test]
    fn parse_tool_call_reads_raw_output_and_response_aliases() {
        let raw_output = json!({
            "toolCallId": "call-1",
            "toolName": "read",
            "rawOutput": "raw output text",
        });
        assert_eq!(tool_result(&raw_output), Some(json!("raw output text")));

        let raw_output_snake = json!({
            "toolCallId": "call-2",
            "toolName": "read",
            "raw_output": "snake output text",
        });
        assert_eq!(
            tool_result(&raw_output_snake),
            Some(json!("snake output text"))
        );

        let response = json!({
            "toolCallId": "call-3",
            "toolName": "read",
            "response": "response text",
        });
        assert_eq!(tool_result(&response), Some(json!("response text")));
    }

    #[test]
    fn parse_tool_call_merges_text_content_blocks() {
        let scope = json!({
            "toolCallId": "call-4",
            "toolName": "read",
            "content": [
                {
                    "type": "content",
                    "content": {"type": "text", "text": "first line"}
                },
                {"type": "text", "text": "second line"}
            ],
        });
        assert_eq!(tool_result(&scope), Some(json!("first line\nsecond line")));
    }

    #[test]
    fn parse_tool_call_preserves_structured_content() {
        let diff = json!([{
            "type": "diff",
            "path": "src/main.rs",
            "oldText": "old",
            "newText": "new",
        }]);
        let scope = json!({
            "toolCallId": "call-5",
            "toolName": "edit_file",
            "content": diff.clone(),
        });
        assert_eq!(tool_result(&scope), Some(diff));

        let structured = json!({
            "path": "src/lib.rs",
            "oldText": "before",
            "newText": "after",
        });
        let object_scope = json!({
            "toolCallId": "call-6",
            "toolName": "edit_file",
            "rawOutput": structured.clone(),
        });
        assert_eq!(tool_result(&object_scope), Some(structured));

        let mixed = json!({
            "content": [{"type": "text", "text": "preview"}],
            "path": "src/lib.rs",
        });
        let mixed_scope = json!({
            "toolCallId": "call-6b",
            "toolName": "edit_file",
            "rawOutput": mixed.clone(),
        });
        assert_eq!(tool_result(&mixed_scope), Some(mixed));
    }

    #[test]
    fn parse_tool_call_skips_empty_output_placeholders() {
        let scope = json!({
            "toolCallId": "call-7",
            "toolName": "read",
            "result": "",
            "output": [],
            "rawOutput": {},
            "content": "   ",
            "response": "fallback output",
        });
        assert_eq!(tool_result(&scope), Some(json!("fallback output")));

        let empty_text_block = json!({
            "toolCallId": "call-8",
            "toolName": "read",
            "content": [{"type": "text", "text": ""}],
            "response": "later output",
        });
        assert_eq!(tool_result(&empty_text_block), Some(json!("later output")));
    }

    #[test]
    fn parse_tool_call_reads_nested_tool_call_payloads() {
        let scope = json!({
            "tool_call": {
                "toolCallId": "call-9",
                "toolName": "read",
                "rawOutput": "nested output",
            },
        });
        assert_eq!(tool_result(&scope), Some(json!("nested output")));

        let wrapped = json!({
            "content": {"type": "text", "text": "wrapped text"},
        });
        assert_eq!(tool_result(&wrapped), Some(json!("wrapped text")));
    }

    #[test]
    fn tool_call_payloads_serialize_missing_results_as_null() {
        let call = AcpEvent::from_params(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call-null-call",
            "toolName": "read",
        }));
        assert!(matches!(
            call.to_payload("turn-null").get("result"),
            Some(Value::Null)
        ));

        let update = AcpEvent::from_params(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call-null-update",
            "status": "completed",
        }));
        assert!(matches!(
            update.to_payload("turn-null").get("result"),
            Some(Value::Null)
        ));
    }

    #[test]
    fn extract_usage_counts_reads_used_and_size() {
        let scope = json!({
            "sessionUpdate": "usage_update",
            "used": 1_234,
            "size": 200_000,
        });
        assert_eq!(extract_usage_counts(&scope), (1_234, 200_000, 0));
    }

    #[test]
    fn extract_usage_counts_reads_context_and_prompt_token_aliases() {
        let context_size = json!({
            "contextSize": 100_000,
            "promptTokens": 321,
            "completionTokens": 45,
        });
        assert_eq!(extract_usage_counts(&context_size), (321, 100_000, 45));

        let snake = json!({
            "input_tokens": 12,
            "output_tokens": 34,
            "context_limit": 56,
        });
        assert_eq!(extract_usage_counts(&snake), (12, 56, 34));
    }

    #[test]
    fn extract_usage_counts_prefers_nested_usage_objects() {
        let token_usage = json!({
            "used": 7,
            "size": 70,
            "completionTokens": 9,
        });
        assert_eq!(
            extract_usage_counts(&json!({
                "sessionUpdate": "usage_update",
                "tokenUsage": token_usage,
            })),
            (7, 70, 9)
        );

        let tokens = json!({
            "input_tokens": 11,
            "context_limit": 22,
            "output_tokens": 33,
        });
        assert_eq!(
            extract_usage_counts(&json!({"tokens": tokens})),
            (11, 22, 33)
        );

        assert_eq!(
            extract_usage_counts(&json!({
                "used": 1,
                "size": 2,
                "usage": {"used": 3, "size": 4, "outputTokens": 5},
            })),
            (3, 4, 5)
        );
    }

    #[test]
    fn usage_update_keeps_raw_scope_when_no_nested_usage_exists() {
        let params = json!({
            "sessionUpdate": "usage_update",
            "used": 42,
            "size": 4_200,
            "output_tokens": 7,
        });
        match AcpEvent::from_params(&params) {
            AcpEvent::UsageUpdate {
                usage,
                context_tokens,
                context_limit,
                output_tokens,
            } => {
                assert_eq!(usage, params);
                assert_eq!(context_tokens, 42);
                assert_eq!(context_limit, 4_200);
                assert_eq!(output_tokens, 7);
            }
            other => panic!("expected usage_update, got {other:?}"),
        }
    }

    #[test]
    fn usage_update_uses_nested_usage_as_raw_payload() {
        let nested = json!({"used": 3, "size": 30, "outputTokens": 4});
        let params = json!({
            "sessionUpdate": "usage_update",
            "used": 1,
            "size": 10,
            "usage": nested.clone(),
        });
        match AcpEvent::from_params(&params) {
            AcpEvent::UsageUpdate {
                usage,
                context_tokens,
                context_limit,
                output_tokens,
            } => {
                assert_eq!(usage, nested);
                assert_eq!(context_tokens, 3);
                assert_eq!(context_limit, 30);
                assert_eq!(output_tokens, 4);
            }
            other => panic!("expected usage_update, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn stdout_line_reader_bounds_records_and_resynchronizes() {
        let payload = b"12345\n{\"ok\":true}\n1234\n";
        let mut reader = BufReader::new(&payload[..]);
        let mut line = Vec::new();

        assert_eq!(
            read_stdout_line(&mut reader, &mut line, 4)
                .await
                .expect("read oversized line"),
            BoundedLine::Oversized
        );
        assert!(line.is_empty(), "oversized bytes must not be retained");

        assert_eq!(
            read_stdout_line(&mut reader, &mut line, 64)
                .await
                .expect("read next JSON line"),
            BoundedLine::Line
        );
        assert_eq!(line, b"{\"ok\":true}");

        assert_eq!(
            read_stdout_line(&mut reader, &mut line, 4)
                .await
                .expect("read exact-limit line"),
            BoundedLine::Line
        );
        assert_eq!(line, b"1234");
        assert_eq!(
            read_stdout_line(&mut reader, &mut line, 4)
                .await
                .expect("read eof"),
            BoundedLine::Eof
        );
    }

    #[test]
    fn record_event_accumulates_prompt_metrics() {
        let accumulator = Mutex::new(TurnAccumulator::default());
        record_event(
            &accumulator,
            &AcpEvent::AgentThoughtChunk {
                block_id: None,
                delta: "think".to_string(),
                content: Value::Null,
            },
        );
        record_event(
            &accumulator,
            &AcpEvent::AgentMessageChunk {
                block_id: None,
                delta: "回答".to_string(),
                content: Value::Null,
            },
        );
        record_event(
            &accumulator,
            &AcpEvent::ToolCall {
                tool_call_id: "call-1".to_string(),
                tool_name: "read".to_string(),
                tool_status: "in_progress".to_string(),
                args: Value::Null,
            },
        );
        record_event(
            &accumulator,
            &AcpEvent::UsageUpdate {
                usage: Value::Null,
                context_tokens: 10,
                context_limit: 100,
                output_tokens: 7,
            },
        );

        let guard = lock_unpoison(&accumulator);
        assert_eq!(guard.thought_chars, 5);
        assert_eq!(guard.message_chars, 2);
        assert_eq!(guard.tool_call_count, 1);
        assert_eq!(guard.output_text, "回答");
        assert_eq!(guard.context_tokens, 10);
        assert_eq!(guard.context_limit, 100);
        assert_eq!(guard.output_tokens, 7);
    }

    #[tokio::test]
    async fn idle_wait_requires_a_quiet_stdout_window() {
        let (activity_tx, mut activity_rx) = watch::channel(0_u64);
        let activity_tx = Arc::new(activity_tx);
        let bumper_tx = Arc::clone(&activity_tx);
        let bumper = tokio::spawn(async move {
            for _ in 0..3 {
                tokio::time::sleep(Duration::from_millis(30)).await;
                bumper_tx.send_modify(|sequence| {
                    *sequence = sequence.wrapping_add(1);
                });
            }
        });

        let started = tokio::time::Instant::now();
        wait_for_idle(&mut activity_rx, Duration::from_millis(80)).await;
        assert!(
            started.elapsed() >= Duration::from_millis(150),
            "activity must reset the idle window"
        );
        drop(activity_tx);
        bumper.await.expect("join activity driver");
    }

    #[tokio::test]
    async fn cancel_ack_waits_for_worker_response() {
        let (response_tx, mut response_rx) = oneshot::channel();
        let (_exit_tx, mut exit_rx) = watch::channel(false);
        let responder = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let _ = response_tx.send(Ok(json!({"stopReason": "cancelled"})));
        });

        let started = tokio::time::Instant::now();
        let ack = wait_for_cancel_ack(&mut response_rx, &mut exit_rx, 500).await;
        assert!(
            started.elapsed() >= Duration::from_millis(100),
            "ack gate returned before the worker response arrived"
        );
        match ack {
            CancelAck::Response(Ok(result)) => {
                assert_eq!(extract_stop_reason(&result).as_deref(), Some("cancelled"))
            }
            other => panic!("expected a cancel acknowledgement, got {other:?}"),
        }
        responder.await.expect("join responder task");
    }

    #[tokio::test]
    async fn cancel_ack_reports_exit_and_grace_expiry() {
        let (_response_tx, mut response_rx) = oneshot::channel();
        let (exit_tx, mut exit_rx) = watch::channel(false);
        let _ = exit_tx.send_replace(true);
        assert!(matches!(
            wait_for_cancel_ack(&mut response_rx, &mut exit_rx, 500).await,
            CancelAck::Exited
        ));

        let (_pending_tx, mut pending_rx) = oneshot::channel();
        let (_exit_tx, mut exit_rx) = watch::channel(false);
        assert!(matches!(
            wait_for_cancel_ack(&mut pending_rx, &mut exit_rx, 80).await,
            CancelAck::GraceExpired
        ));
    }

    #[cfg(unix)]
    const MOCK_RESUME_WORKER: &str = r#"#!/usr/bin/env python3
import json
import sys


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


for raw_line in sys.stdin:
    try:
        message = json.loads(raw_line)
    except ValueError:
        continue
    method = message.get("method")
    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"protocolVersion": 1, "capabilities": {}},
        })
    elif method == "session/resume":
        session_id = (message.get("params") or {}).get("sessionId")
        if session_id == "unsupported":
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "error": {"code": -32601, "message": "method not found"},
            })
        else:
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {"sessionId": session_id},
            })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"sessionId": "new-session"},
        })
    elif method == "session/close":
        if "id" in message:
            with open("close-request-observed", "w", encoding="utf-8") as marker:
                marker.write("request")
            send({"jsonrpc": "2.0", "id": message.get("id"), "result": {}})
"#;

    #[cfg(unix)]
    fn write_mock_worker(dir: &Path, name: &str, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;

        let path = dir.join(name);
        std::fs::write(&path, script).expect("write mock worker");
        let mut permissions = std::fs::metadata(&path)
            .expect("read mock worker metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("make mock worker executable");
        path
    }

    #[cfg(unix)]
    async fn spawn_mock_worker(script: &Path, cwd: &Path, session_id: Option<&str>) -> AcpWorker {
        let config = AcpSpawnConfig {
            dsh_bin: script.to_string_lossy().into_owned(),
            cwd: cwd.to_path_buf(),
            overlay_path: None,
            session_id: session_id.map(str::to_string),
            provider: None,
            model: None,
        };
        AcpWorker::spawn(config).await.expect("spawn mock worker")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resume_precedes_new_and_close_is_a_json_rpc_request() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let script = write_mock_worker(dir.path(), "mock_resume_worker.py", MOCK_RESUME_WORKER);

        let resumed = spawn_mock_worker(&script, dir.path(), Some("resume-session")).await;
        assert_eq!(resumed.acp_session_id(), "resume-session");
        resumed.shutdown().await.expect("shutdown resumed worker");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("close-request-observed"))
                .expect("close request marker"),
            "request"
        );

        let fallback = spawn_mock_worker(&script, dir.path(), Some("unsupported")).await;
        assert_eq!(fallback.acp_session_id(), "new-session");
        fallback.shutdown().await.expect("shutdown fallback worker");
    }

    #[cfg(unix)]
    const MOCK_CANCEL_WORKER: &str = r#"#!/usr/bin/env python3
import json
import sys
import time

SESSION_ID = "mock-cancel-session"
prompt_id = None


def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


for raw_line in sys.stdin:
    try:
        message = json.loads(raw_line)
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
                "agentInfo": {"name": "mock-cancel", "version": "1.0"},
            },
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"sessionId": SESSION_ID},
        })
    elif method == "session/prompt":
        prompt_id = message.get("id")
    elif method == "session/cancel":
        time.sleep(0.15)
        if prompt_id is not None:
            send({
                "jsonrpc": "2.0",
                "id": prompt_id,
                "result": {"stopReason": "cancelled"},
            })
            prompt_id = None
"#;

    #[cfg(unix)]
    #[tokio::test]
    async fn run_prompt_waits_for_cancelled_stop_reason_ack() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("create tempdir");
        let script = dir.path().join("mock_cancel_worker.py");
        std::fs::write(&script, MOCK_CANCEL_WORKER).expect("write mock worker");
        let mut permissions = std::fs::metadata(&script)
            .expect("read mock worker metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).expect("make mock worker executable");

        let config = AcpSpawnConfig {
            dsh_bin: script.to_string_lossy().into_owned(),
            cwd: dir.path().to_path_buf(),
            overlay_path: None,
            session_id: None,
            provider: None,
            model: None,
        };
        let worker = AcpWorker::spawn(config).await.expect("spawn mock worker");
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (event_tx, _event_rx) = mpsc::unbounded_channel();
        let prompt = worker.run_prompt(
            worker.acp_session_id(),
            "hello",
            "turn-cancel-ack",
            cancel_rx,
            Duration::from_secs(5),
            event_tx,
        );
        tokio::pin!(prompt);

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
            result = &mut prompt => {
                panic!("run_prompt returned before cancellation: {result:?}");
            }
        }

        let cancel_started = tokio::time::Instant::now();
        let _ = cancel_tx.send_replace(true);
        let result = tokio::time::timeout(Duration::from_secs(3), prompt)
            .await
            .expect("cancelled prompt did not finish");
        assert!(
            matches!(&result, Err(AcpError::Cancelled)),
            "expected cancellation, got {result:?}"
        );
        assert!(
            cancel_started.elapsed() >= Duration::from_millis(100),
            "run_prompt returned before the worker acknowledged session/cancel"
        );
        let _ = tokio::time::timeout(Duration::from_secs(5), worker.shutdown()).await;
    }

    #[test]
    fn acp_error_codes_are_stable_and_low_cardinality() {
        assert_eq!(
            AcpError::Spawn("x".to_string()).error_code(),
            "spawn_failed"
        );
        assert_eq!(
            AcpError::Protocol("x".to_string()).error_code(),
            "protocol_error"
        );
        assert_eq!(
            AcpError::Rpc {
                code: -32_000,
                message: "x".to_string(),
            }
            .error_code(),
            "rpc_error"
        );
        assert_eq!(AcpError::ProcessExited.error_code(), "worker_exited");
        assert_eq!(AcpError::Cancelled.error_code(), "cancelled");
        assert_eq!(AcpError::TimedOut.error_code(), "timeout");
        assert_eq!(AcpError::IdleTimedOut.error_code(), "idle_timeout");
        assert_eq!(AcpError::Closed.error_code(), "io_error");
        assert_eq!(
            AcpError::Io(std::io::Error::other("x")).error_code(),
            "io_error"
        );
    }

    #[test]
    fn stderr_buffer_sanitizes_trims_and_bounds_lines() {
        let buffer = Mutex::new(VecDeque::new());
        append_stderr_line(&buffer, "worker failed");
        append_stderr_line(&buffer, "api_key=supersecret");
        append_stderr_line(&buffer, "Authorization: Bearer abc123");
        append_stderr_line(&buffer, "fetch https://user:pass@example.test/x");

        let tail = stderr_tail_from_buffer(&buffer).expect("stderr tail");
        assert!(tail.contains("worker failed"));
        assert!(tail.contains("api_key=[redacted]"));
        assert!(!tail.contains("supersecret"));
        assert!(!tail.contains("abc123"));
        assert!(!tail.contains("user:pass"));

        for index in 0..60 {
            append_stderr_line(&buffer, &format!("line {index}"));
        }
        assert_eq!(
            lock_unpoison(&buffer).len(),
            STDERR_TAIL_MAX_LINES,
            "ring buffer must evict the oldest lines"
        );
        append_stderr_line(&buffer, &"y".repeat(STDERR_TAIL_MAX_CHARS + 100));
        let bounded = stderr_tail_from_buffer(&buffer).expect("bounded stderr tail");
        assert!(bounded.chars().count() <= STDERR_TAIL_MAX_CHARS);
    }

    #[cfg(unix)]
    const MOCK_STDERR_WORKER: &str = r#"#!/usr/bin/env python3
import json
import sys

sys.stderr.write("worker failure: api_key=supersecret\n")
sys.stderr.write("Authorization: Bearer abc123\n")
sys.stderr.write("target=https://user:pass@example.test/x\n")
sys.stderr.flush()

for raw_line in sys.stdin:
    try:
        message = json.loads(raw_line)
    except ValueError:
        continue
    method = message.get("method")
    if method == "initialize":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"protocolVersion": 1, "capabilities": {}},
        }) + "\n")
        sys.stdout.flush()
    elif method == "session/new":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"sessionId": "stderr-capture-session"},
        }) + "\n")
        sys.stdout.flush()
"#;

    #[cfg(unix)]
    #[tokio::test]
    async fn spawned_worker_exposes_sanitized_stderr_tail() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("create tempdir");
        let script = dir.path().join("mock_stderr_worker.py");
        std::fs::write(&script, MOCK_STDERR_WORKER).expect("write mock worker");
        let mut permissions = std::fs::metadata(&script)
            .expect("read mock worker metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).expect("make mock worker executable");

        let config = AcpSpawnConfig {
            dsh_bin: script.to_string_lossy().into_owned(),
            cwd: dir.path().to_path_buf(),
            overlay_path: None,
            session_id: None,
            provider: None,
            model: None,
        };
        let worker = AcpWorker::spawn(config).await.expect("spawn mock worker");
        let mut tail = None;
        for _ in 0..100 {
            tail = worker.stderr_tail();
            if tail.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let tail = tail.expect("worker stderr tail");
        assert!(tail.contains("worker failure"));
        assert!(tail.contains("[redacted]"));
        assert!(!tail.contains("supersecret"));
        assert!(!tail.contains("abc123"));
        assert!(!tail.contains("user:pass"));
        let _ = tokio::time::timeout(Duration::from_secs(5), worker.shutdown()).await;
    }
}
