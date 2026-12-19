# dsh-mcp-nexus

English | [简体中文](./README.zh-CN.md)

> **Role boundary — read this first.**
>
> **`dsh-mcp-nexus` is a high-concurrency Rust MCP bridge gateway and real-time telemetry control plane. It does not perform inference itself.** The processes that actually reason, edit code, and execute tools are isolated multi-process **DeepSeek Harness workers launched as `dsh --profile acp`**.
>
> * **The gateway** (`dsh-mcp-nexus`, one Rust binary) owns concurrency scheduling, MCP/JSON-RPC protocol bridging, OS process-group isolation and reaping, SQLite WAL state persistence, event replay, and the embedded visualization console.
> * **The workers** (`dsh --profile acp`, one OS process group per session) own the real LLM inference, file reads/writes, shell/tool execution, and ACP permission requests.
>
> Put differently: the gateway schedules and observes; the DSH workers do the work.

---

## Table of contents

1. [Overview, Role Boundary & Core Features](#1-overview-role-boundary--core-features)
2. [Installation & Persistent Deployment](#2-installation--persistent-deployment)
3. [MCP Client Integration](#3-mcp-client-integration)
4. [All 10 MCP Tools Reference](#4-all-10-mcp-tools-reference)
5. [Web Console Guide](#5-web-console-guide-http1270013081)
6. [REST API & WebSocket Protocol](#6-rest-api--websocket-protocol)
7. [Security, Troubleshooting & CI/CD](#7-security-troubleshooting--cicd)

---

## 1. Overview, Role Boundary & Core Features

### 1.1 What this project is

`dsh-mcp-nexus` exposes a single loopback MCP endpoint, `POST /mcp/dsh`, speaking JSON-RPC 2.0 (MCP protocol version `2024-11-05`). A request becomes a turn on a DSH ACP worker. The gateway keeps the session state, enforces a bounded FIFO concurrency gate, streams events to the browser over a `seq_id`-ordered WebSocket, and persists sessions, batches, events, and approval decisions in SQLite WAL.

It is deliberately **not**:

* an LLM server or a model proxy (the upstream at `http://127.0.0.1:8787/v1` is only probed for health);
* a public network service (it refuses to bind anything except loopback);
* a replacement for the `dsh` CLI (it supervises `dsh --profile acp`).

### 1.2 Architecture 9A

**Single Rust binary + isolated OS process groups of `dsh --profile acp` workers + SQLite WAL + embedded web console.**

```text
┌──────────────────────────────┐
│ Antigravity / MCP client     │
│ (Streamable HTTP, JSON-RPC)  │
└──────────────┬───────────────┘
               │ POST /mcp/dsh            GET /  ·  GET /api/*  ·  WS /api/ws
               ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ dsh-mcp-nexus  (ONE Rust binary, tokio + axum, loopback only)               │
│                                                                             │
│  ┌──────────────────┐  ┌────────────────────┐  ┌─────────────────────────┐  │
│  │ MCP router       │  │ WorkerPool         │  │ EventBus                │  │
│  │ 10 tools         │─▶│ DynamicGate 1..32  │─▶│ seq_id ring (10,000)    │  │
│  │ JSON-RPC batch   │  │ FIFO + drain       │  │ broadcast (2,048)       │  │
│  │ SSE + keepalive  │  │ per-session locks  │  │ WS replay / gap control │  │
│  └──────────────────┘  └─────────┬──────────┘  └───────────┬─────────────┘  │
│                                  │                         │                │
│  ┌──────────────────┐  ┌─────────▼──────────┐  ┌───────────▼─────────────┐  │
│  │ Security layer   │  │ SQLite WAL         │  │ Metrics + process RSS/FD│  │
│  │ Host/Origin/     │  │ sessions / batches │  │ upstream p50/p95/429    │  │
│  │ Sec-Fetch-Site   │  │ events / permissions│ │ 1 Hz sample ring (300)  │  │
│  └──────────────────┘  └────────────────────┘  └─────────────────────────┘  │
│                                                                             │
│  Embedded console (rust-embed of web/dist): no CDN, no external service     │
└──────────────┬──────────────────────────────────────────────────────────────┘
               │ one isolated process group per session
               │ stdin/stdout JSON-RPC lines, stderr content suppressed
               ▼
   ┌───────────────────────┐   ┌───────────────────────┐        ┌───────────────────────┐
   │ dsh --profile acp    │   │ dsh --profile acp    │  ...   │ dsh --profile acp    │
   │ pgid = worker pid     │   │ pgid = worker pid     │        │ pgid = worker pid     │
   │ cwd = session cwd     │   │ cwd = session cwd     │        │ cwd = session cwd     │
   │ real LLM + tools      │   │ real LLM + tools      │        │ real LLM + tools      │
   └───────────────────────┘   └───────────────────────┘        └───────────────────────┘
```

### 1.3 Module responsibilities

| Module | Responsibility | Source |
|---|---|---|
| `src/main.rs` | CLI parsing, loopback validation, overlay preparation, SQLite open, listener, graceful shutdown | `src/main.rs` |
| `src/config.rs` | Defaults, ranges, `RuntimeConfig`, `cordis.patch.yml` extraction/redaction, `acp` profile overlay | `src/config.rs` |
| `src/mcp.rs` | JSON-RPC 2.0 router, 10 MCP tools, JSON/SSE responses, 15 s SSE keepalive | `src/mcp.rs` |
| `src/pool.rs` | Worker pool, `DynamicGate`, session locks, batches, approvals, worktrees, conflicts, metrics | `src/pool.rs` |
| `src/acp.rs` | `dsh --profile acp` spawn, process group, JSON-RPC handshake/prompt/cancel, shutdown escalation | `src/acp.rs` |
| `src/api.rs` | REST + WebSocket routes, static asset serving, replay/gap control | `src/api.rs` |
| `src/security.rs` | Loopback bind validation and Host/Origin/Sec-Fetch-Site middleware | `src/security.rs` |
| `src/events.rs` | Monotonic `seq_id`, 10,000-entry ring, broadcast fan-out, replay API | `src/events.rs` |
| `src/storage.rs` | SQLite WAL schema, session/batch upsert, event queries, permissions, retention | `src/storage.rs` |
| `src/metrics.rs` | Upstream probe (5 s), p50/p95/429/error rate, RSS/FD sampling | `src/metrics.rs` |
| `src/models.rs` | Wire models shared by REST, WS, and storage | `src/models.rs` |
| `web/src/` | Embedded React console (health strip, topology, stream, approvals, history) | `web/src/` |

### 1.4 Why this rewrite replaces `dsh-mcp-expose`

The older `dsh-mcp-expose` approach is explicitly filtered out of the overlay (`name` containing `dsh-mcp-expose` / `mcp-expose` is excluded in `src/config.rs`). The rewrite targets seven high-concurrency failure modes. Every row below is implemented in this repository — the “Evidence” column is the verification anchor.

| # | Failure mode | What this codebase does instead | Evidence |
|---|---|---|---|
| 1 | Zombie / orphan worker processes; grandchildren survive a crashed turn | Each worker is spawned with `process_group(0)` and `kill_on_drop(true)`. Shutdown closes the ACP session and stdin, waits 250 ms, sends `SIGTERM` to the **whole group** (`kill(-pid)`), waits 5.5 s, then `SIGKILL`s the group; the direct child is also swept after exit. | `src/acp.rs:353-355`, `709-803`, `1324-1330` |
| 2 | Two turns racing on one session; cold-resume stampede spawning duplicate workers | A per-session `tokio::sync::Mutex` serializes turns; `spawn_inflight` is a per-session single-flight watch channel so concurrent resumers wait for one spawn; a queued ticket is released if the waiter is dropped. Persisted sessions can be cold-resumed via `session/load` with a `session/new` fallback. | `src/pool.rs:784-802`, `2404-2410`, `3030-3241`, `src/acp.rs:436-494` |
| 3 | Unbounded concurrency or a serialized batch | `DynamicGate` enforces `1..=32` with a FIFO ticket queue, chained wake-ups, cancellation, and runtime retargeting. Spawns are jittered `0..=100 ms` to avoid a thundering herd; idle workers are reaped by TTL (600 s) and a live-worker cap (16). | `src/pool.rs:276-414`, `3187-3202`, `2885-2943` |
| 4 | A turn hangs forever and pins a slot | Default per-turn timeout `2,400,000 ms` (40 min), default max `3,600,000 ms` (60 min), hard ceiling `7,200,000 ms` (120 min); per-call `timeout_ms` is clamped to `1..=max_timeout_ms`. For SSE clients, keepalive fires every 15 s while a synchronous MCP call runs; WebSocket ping is also 15 s. | `src/config.rs:16-20`, `src/pool.rs:1477-1481`, `src/mcp.rs:794-798`, `src/api.rs:399-409` |
| 5 | State lost on restart; clients cannot resume | SQLite WAL stores sessions, batches, events, and permission decisions. The event sequence is restored from `MAX(seq_id)` at startup; the in-memory ring is 10,000 entries; clients replay with `last_event_id`, and an out-of-range request receives `gap_exceeded` instead of silent loss. | `src/storage.rs:20-75`, `179-191`, `src/events.rs:56-76`, `134-184` |
| 6 | No non-blocking batch orchestration | `dsh_spawn_batch` validates the whole batch before enqueueing, assigns fresh session IDs, persists a `BatchSummary`, and returns immediately. `dsh_poll` and `dsh_wait_any` provide incremental and blocking collection (`wait_any` wakes as soon as a target is terminal **or** awaiting approval). | `src/mcp.rs:196-232`, `583-633`, `src/pool.rs:835-1111` |
| 7 | Dashboard requires a separate service, CDN, or leaks credentials | The console is embedded into the binary with `rust-embed` (`web/dist`) and served from `/`; no CDN or external database is required at runtime. The `cordis.patch.yml` overlay is sanitized (secrets stripped, environment references preserved) and the sanitized temp file is deleted after all workers exit. Error messages are scrubbed of token prefixes, bearer tokens, URL credentials, and `key=value` secrets. | `src/api.rs:29-31`, `576-599`, `src/config.rs:222-329`, `536-761`, `src/pool.rs:3632-3674` |

### 1.5 Timeouts and heartbeats (exact values)

| Constant | Value | Meaning |
|---|---:|---|
| `DEFAULT_TIMEOUT_MS` | `2_400_000` ms | Default single-turn timeout = **40 minutes** |
| `MAX_TIMEOUT_MS` | `3_600_000` ms | Default value of `--max-timeout-ms` = **60 minutes** |
| `HARD_MAX_TIMEOUT_MS` | `7_200_000` ms | Absolute ceiling accepted by `--max-timeout-ms` = **120 minutes** |
| `MIN_TIMEOUT_MS` | `1_000` ms | Lower bound for `--max-timeout-ms` only; per-run `timeout_ms` clamps to `1..=max_timeout_ms` |
| `DEFAULT_SSE_KEEPALIVE_SECS` | `15` s | SSE `keepalive` comment interval on `POST /mcp/dsh` |
| WebSocket ping | `15` s | Server `Message::Ping` interval on `/api/ws` |
| `ACP_INITIALIZE_TIMEOUT` | `30` s | ACP `initialize` / `session/load` / `session/new` timeout |
| `GRACEFUL_SIGTERM_WAIT_MS` | `5_500` ms | SIGTERM grace before SIGKILL |
| Natural shutdown wait | `250` ms | Wait for a cooperative exit after `session/close` + stdin close |

A per-call `timeout_ms` is resolved as `request.timeout_ms.unwrap_or(default_timeout_ms).clamp(1, max_timeout_ms)`. Raising `--max-timeout-ms` above 3,600,000 is allowed up to 7,200,000; values outside are clamped and then validated.

### 1.6 Concurrency model

* Default max concurrency: **8** (`DEFAULT_MAX_CONCURRENCY`).
* Runtime-adjustable: **1–32** via `PATCH /api/config/concurrency`, the console stepper, or `PATCH /api/config`.
* Queue: FIFO ticket order (`VecDeque<u64>`). A queued request may be cancelled while waiting; its ticket is removed.
* Lowering the limit does **not** kill running workers. It enters **graceful drain**: `running > max_concurrency`, `draining = true`, `draining_excess = running - max_concurrency`; new permits are withheld until `running < max_concurrency`.
* `max_live_workers` defaults to 16 and is normalized to at least `max_concurrency`. Idle workers are reaped after `idle_ttl_secs` (default 600 s) or when the live-worker cap is exceeded, oldest-idle first.
* Spawn jitter defaults to 100 ms (`0..=100`).

### 1.7 Zero-external-dependency console

`rust-embed` embeds `web/dist` into the binary. The browser loads React and all assets from the same origin; there is no CDN, no external chart library, no separate web server. At runtime you need only the binary, a `dsh` executable on `PATH`, and a writable SQLite path. Node/pnpm are build-time dependencies of CI only.

### 1.8 Source-of-truth defaults

| Setting | Default | Source |
|---|---|---|
| Port | `3081` | `DEFAULT_PORT` |
| Bind host | `127.0.0.1` | `CliArgs::host` |
| Max concurrency | `8` | `DEFAULT_MAX_CONCURRENCY` |
| Default timeout | `2,400,000 ms` | `DEFAULT_TIMEOUT_MS` |
| Max timeout | `3,600,000 ms` | `MAX_TIMEOUT_MS` |
| Spawn jitter | `100 ms` | `DEFAULT_SPAWN_JITTER_MS` |
| Idle TTL | `600 s` | `DEFAULT_IDLE_TTL_SECS` |
| Max live workers | `16` | `DEFAULT_MAX_LIVE_WORKERS` |
| SQLite path | `$HOME/.dsh/nexus/nexus.db` | `default_db_path()` |
| Cordis patch | `$HOME/.dsh/profiles/web/cordis.patch.yml` | `default_cordis_patch_path()` |
| Upstream URL | `http://127.0.0.1:8787/v1` | `DEFAULT_UPSTREAM_URL` |
| DSH binary | `dsh` | `DEFAULT_DSH_BIN` |
| SQLite max size | `256 MB` | `DEFAULT_SQLITE_MAX_MB` |
| SQLite retention | `14 days` | `DEFAULT_SQLITE_RETENTION_DAYS` |
| Event ring | `10,000` | `DEFAULT_RING_CAPACITY` |
| Broadcast buffer | `2,048` | `BROADCAST_CAPACITY` |

---

## 2. Installation & Persistent Deployment

### 2.1 Prerequisites

* macOS on Apple Silicon (`macos-15` ARM64 is the CI target).
* The `dsh` CLI installed and able to run `dsh --profile acp`.
* A loopback OpenAI-compatible upstream at `http://127.0.0.1:8787/v1` (only probed for health; the gateway does not proxy model traffic).
* No Rust toolchain is required to run a released binary. No Node.js is required at runtime.

```bash
command -v dsh
dsh --help          # confirm the CLI is callable in the same environment
```

### 2.2 Download and verify the macOS ARM64 binary

Preferred source: the repository's **GitHub Releases** page. Every `v*` tag publishes two assets:

* `dsh-mcp-nexus-darwin-arm64`
* `SHA256SUMS`

GitHub Actions also uploads the same two files as the artifact named `dsh-mcp-nexus-darwin-arm64` (Actions → the `Build and release (macOS 15 / ARM64)` job → Artifacts), so a build can be obtained without compiling locally.

```bash
# Replace YOUR_GITHUB_OWNER with the GitHub account/org that owns the repository.
curl -fL -O https://github.com/YOUR_GITHUB_OWNER/dsh-mcp-nexus/releases/latest/download/dsh-mcp-nexus-darwin-arm64
curl -fL -O https://github.com/YOUR_GITHUB_OWNER/dsh-mcp-nexus/releases/latest/download/SHA256SUMS

shasum -a 256 -c SHA256SUMS
# expected: dsh-mcp-nexus-darwin-arm64: OK

chmod +x dsh-mcp-nexus-darwin-arm64
xattr -d com.apple.quarantine dsh-mcp-nexus-darwin-arm64 2>/dev/null || true

file dsh-mcp-nexus-darwin-arm64
# expected: Mach-O 64-bit executable arm64

./dsh-mcp-nexus-darwin-arm64 --version
```

If `shasum` reports `FAILED`, delete the file and download again. Do not bypass verification.

### 2.3 The `cordis.patch.yml` overlay and `acp` profile injection

On startup, unless `--patch-file` points elsewhere, the gateway looks for:

```text
$HOME/.dsh/profiles/web/cordis.patch.yml
```

Behavior, exactly as implemented in `src/config.rs`:

1. **Missing file / unreadable / invalid YAML** → the overlay is silently disabled (a warning is logged for unreadable/invalid cases). Startup continues.
2. **Top-level sequence** (`- id: ...` entries):
   * Keeps entries whose `id` is `acp`, `agent-default-model`, `llm`, or starts with `llm-`.
   * Drops entries whose `name` contains `dsh-mcp-expose`, `mcp-expose`, or `client-ui`, and entries whose `id` starts with `ui-` or `web-`.
   * Recursively redacts sensitive keys (see below).
   * Extracts `provider` / `model` from the `agent-default-model` entry’s `config`.
   * Injects those values into the `acp` entry’s `config` (creating the entry/config if absent), because the ACP profile pins its own provider/model route independently of `agent-default-model`.
   * If nothing survives and no provider/model is found, the overlay is disabled.
3. **Flat mapping** (legacy form): extracts `default_provider` / `default_model` (and nested provider/model forms), redacts everything else, and writes only those sanitized keys.
4. **Redaction** removes any mapping key whose lowercase name contains one of:
   `key`, `token`, `secret`, `password`, `auth`, `credential`, `cookie`, `private`.
   **Exception:** `apiKeyEnv` and `api_key_env` are preserved (normalized to `apikeyenv`), because they are environment-variable *names*, not secrets.
   `baseURL`, `models`, `provider`, `model`, and other non-sensitive fields survive.
5. The sanitized overlay is written atomically to the same directory as:

   ```text
   <profile-dir>/.dsh-nexus-overlay-<uuid>.yml
   ```

   and passed to every worker as:

   ```text
   dsh --profile acp --patch <overlay-path>
   ```

6. The overlay file is removed when the process exits, **after** `pool.shutdown_all()` has drained all workers.

You can point at a different patch file:

```bash
./dsh-mcp-nexus-darwin-arm64 --patch-file /absolute/path/to/cordis.patch.yml
# or: DSH_NEXUS_PATCH_FILE=/absolute/path/to/cordis.patch.yml
```

The overlay never needs to contain plaintext credentials; `apiKeyEnv` references survive redaction.

Additional worker spawn controls that are **not** CLI flags:

| Variable | Effect | Source |
|---|---|---|
| `DSH_EXTRA_ARGS` | Whitespace-split and appended to every `dsh --profile acp` invocation | `src/acp.rs:343-347` |
| `DSH_NEXUS_WORKTREE_CLEANUP` | `1` / `true` / `yes` / `cleanup` / `remove` enables automatic `git worktree remove --force` after a turn; anything else (or unset) leaves worktrees in place | `src/pool.rs:3405-3423`, `3900-3908` |
| `RUST_LOG` | `tracing` filter; default `info` | `src/main.rs:54-58` |

### 2.4 First run

```bash
./dsh-mcp-nexus-darwin-arm64 \
  --host 127.0.0.1 \
  --port 3081 \
  --max-concurrency 8 \
  --default-timeout-ms 2400000 \
  --max-timeout-ms 3600000
```

Expected log lines:

```text
INFO dsh_mcp_nexus: sanitized cordis overlay prepared ...
INFO dsh_mcp_nexus: dsh-mcp-nexus gateway listening bind_addr=127.0.0.1:3081 db_path=/Users/you/.dsh/nexus/nexus.db max_concurrency=8 default_provider=... default_model=...
```

Open <http://127.0.0.1:3081/>. `Ctrl-C` / `SIGTERM` triggers graceful drain: running sessions are cancelled, workers are shut down by process group, then the process exits.

### 2.5 Complete CLI and environment reference

Every flag below maps 1:1 to `CliArgs` in `src/config.rs`. Flags are kebab-case; only the listed environment variables are read.

| CLI flag | Environment variable | Default | Range / notes |
|---|---|---|---|
| `--host <HOST>` | `DSH_NEXUS_HOST` | `127.0.0.1` | Only `127.0.0.1`, `::1`, or `localhost` (case-insensitive). `localhost` binds IPv4 loopback. Anything else exits with an error. |
| `--port <PORT>` | `DSH_NEXUS_PORT` | `3081` | `u16`; `0` is accepted by the type but a concrete listener port is recommended. |
| `--max-concurrency <N>` | `DSH_MAX_CONCURRENCY` | `8` | Normalized to `1..=32`, then validated. |
| `--default-timeout-ms <MS>` | `DSH_DEFAULT_TIMEOUT_MS` | `2400000` | Must be `1..=max_timeout_ms` after normalization; `0` or too-large values become `max_timeout_ms`. |
| `--max-timeout-ms <MS>` | `DSH_MAX_TIMEOUT_MS` | `3600000` | `1000..=7200000`; clamped to that hard range. |
| `--spawn-jitter-ms <MS>` | `DSH_SPAWN_JITTER_MS` | `100` | Random delay `0..=value` before each worker spawn. |
| `--idle-ttl-secs <SECS>` | `DSH_IDLE_TTL_SECS` | `600` | Minimum 1 after normalization. |
| `--max-live-workers <N>` | `DSH_MAX_LIVE_WORKERS` | `16` | Normalized to at least `max_concurrency`; minimum 1. |
| `--db-path <PATH>` | `DSH_NEXUS_DB` | `$HOME/.dsh/nexus/nexus.db` | Parent directory is created automatically. |
| `--patch-file <PATH>` | `DSH_NEXUS_PATCH_FILE` | `$HOME/.dsh/profiles/web/cordis.patch.yml` | Missing file disables the overlay. |
| `--upstream-url <URL>` | `DSH_UPSTREAM_URL` | `http://127.0.0.1:8787/v1` | Probed every 5 s; must be non-empty when patched at runtime. |
| `--dsh-bin <PATH>` | `DSH_BIN` | `dsh` | Resolved via `PATH` unless absolute. |
| `--sqlite-max-mb <MB>` | — | `256` | Minimum 1; retained DB size trigger. |
| `--sqlite-retention-days <DAYS>` | — | `14` | Minimum 1; events and terminal sessions older than this are pruned every 300 s. |

Normalization/validation behavior to be aware of:

* `max_concurrency` and `max_timeout_ms` are **clamped** before `validate()`, so an out-of-range value is corrected rather than rejected.
* `max_live_workers` is raised to at least `max_concurrency`.
* `--sqlite-max-mb` and `--sqlite-retention-days` have **no** environment variable; do not assume one.
* There is no config file other than the cordis overlay. Runtime `PATCH /api/config` changes are **in-memory only** and are lost on restart.
* If `HOME` is unset or empty, the default DB path falls back to the relative `.dsh/nexus/nexus.db`, and the default cordis patch path is disabled (there is no home directory to join).

### 2.6 macOS LaunchAgent (persistent service)

Create the log directory and install the binary somewhere stable (example uses `~/bin`):

```bash
mkdir -p "$HOME/bin" "$HOME/Library/Logs/dsh-mcp-nexus"
install -m 0755 dsh-mcp-nexus-darwin-arm64 "$HOME/bin/dsh-mcp-nexus"
```

Create `~/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist` (replace `/Users/YOU` with your real home path; launchd does **not** expand `~` or `$HOME`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.jayvoid.dsh-mcp-nexus</string>

    <key>ProgramArguments</key>
    <array>
        <string>/Users/YOU/bin/dsh-mcp-nexus</string>
        <string>--host</string>
        <string>127.0.0.1</string>
        <string>--port</string>
        <string>3081</string>
        <string>--max-concurrency</string>
        <string>8</string>
        <string>--default-timeout-ms</string>
        <string>2400000</string>
        <string>--max-timeout-ms</string>
        <string>3600000</string>
    </array>

    <key>EnvironmentVariables</key>
    <dict>
        <!-- launchd starts with a minimal PATH; include where dsh lives. -->
        <key>PATH</key>
        <string>/Users/YOU/.local/bin:/Users/YOU/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>/Users/YOU</string>
        <key>RUST_LOG</key>
        <string>info</string>
    </dict>

    <key>WorkingDirectory</key>
    <string>/Users/YOU</string>

    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>

    <key>StandardOutPath</key>
    <string>/Users/YOU/Library/Logs/dsh-mcp-nexus/out.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOU/Library/Logs/dsh-mcp-nexus/err.log</string>
</dict>
</plist>
```

Validate, load, and operate:

```bash
plutil -lint "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"

# Load (modern launchctl; use the GUI domain of the logged-in user)
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"

# Start now / restart
launchctl kickstart -k gui/$(id -u)/com.jayvoid.dsh-mcp-nexus

# Status
launchctl print gui/$(id -u)/com.jayvoid.dsh-mcp-nexus | head -40

# Logs
tail -f "$HOME/Library/Logs/dsh-mcp-nexus/out.log" "$HOME/Library/Logs/dsh-mcp-nexus/err.log"

# Stop and unload
launchctl bootout gui/$(id -u)/com.jayvoid.dsh-mcp-nexus

# Re-enable after a previous disable
launchctl enable gui/$(id -u)/com.jayvoid.dsh-mcp-nexus
```

Notes:

* `KeepAlive=true` restarts the gateway if it exits. If `dsh` is missing from `PATH`, the service will restart-loop — check `err.log`.
* To change flags, edit the plist, then `bootout` + `bootstrap` (a `kickstart -k` alone does not re-read the plist).
* The default SQLite directory `$HOME/.dsh/nexus/` is created automatically.

---

## 3. MCP Client Integration

### 3.1 Antigravity global configuration

Global file: `~/.gemini/config/mcp_config.json` (create it if absent). Project-level alternative: `.agents/mcp_config.json` in the workspace root.

```json
{
  "mcpServers": {
    "dsh-mcp-nexus": {
      "serverUrl": "http://127.0.0.1:3081/mcp/dsh",
      "timeoutSeconds": 2700
    }
  }
}
```

`timeoutSeconds: 2700` (45 min) leaves room for a 40-minute default turn plus queueing and connection overhead. It is a client-side budget; the server still enforces its own `timeout_ms`.

Or register via the CLI:

```bash
agy mcp add --type http dsh-mcp-nexus http://127.0.0.1:3081/mcp/dsh
```

If your client supports headers, send `Accept: application/json` for a plain JSON response, or `Accept: text/event-stream` for SSE (listing both causes SSE to win), plus `Content-Type: application/json`. No API key or bearer token is used; the server trusts only loopback peers that pass the Host/Origin checks.

### 3.2 Any Streamable HTTP MCP client

* Endpoint: `POST http://127.0.0.1:3081/mcp/dsh`
* Protocol: JSON-RPC 2.0; MCP `2024-11-05`.
* Single request object **or** a JSON-RPC batch array. **SSE applies only to a single request object**; a batch array always returns JSON (`202` if every item is a notification), even when `Accept` includes `text/event-stream`.
* For a single request, `Accept: application/json` → one JSON response; `Accept: text/event-stream` → SSE response: one `event: message` frame with the JSON-RPC response, plus `: keepalive` comments every 15 s while the turn runs. If the header lists both media types, **SSE wins** because the server checks for the `text/event-stream` substring.
* `DELETE /mcp/dsh` → `204 No Content` (stateless transport teardown).
* Notifications (no `id`) → `202 Accepted`, no body **when SSE is not requested**. With `Accept: text/event-stream`, the current server emits an SSE `event: message` frame whose `data` is `null`.
* An empty batch array → a JSON-RPC `-32600 Invalid Request` array.
* Malformed JSON → `-32700 Parse error` array (HTTP 200).

### 3.3 Connectivity checks with `curl`

Initialize:

```bash
curl -sS http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2024-11-05",
      "capabilities": {},
      "clientInfo": { "name": "curl", "version": "0" }
    }
  }'
```

Expected shape:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2024-11-05",
    "serverInfo": { "name": "dsh-mcp-nexus", "version": "0.1.0" },
    "capabilities": { "tools": { "listChanged": false } },
    "instructions": "DSH Nexus loopback MCP gateway for scheduling ACP workers."
  }
}
```

List tools:

```bash
curl -sS http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

Call `dsh_status`:

```bash
curl -sS http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": { "name": "dsh_status", "arguments": {} }
  }'
```

The MCP tool result wraps a JSON **string** in `content[0].text`:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"server\":\"dsh-mcp-nexus\",\"version\":\"0.1.0\",\"endpoint\":\"/mcp/dsh\",\"auth\":\"loopback-only\",...}"
      }
    ],
    "isError": false
  }
}
```

SSE stream example (note `-N` and the `Accept` header):

```bash
curl -N -sS http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -H 'Accept: text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 4,
    "method": "tools/call",
    "params": {
      "name": "dsh_run",
      "arguments": { "prompt": "Summarize the repository layout in 5 bullets." }
    }
  }'
```

Expected:

```text
event: message
data: {"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"{...}"}],"isError":false}}

: keepalive
```

When an SSE stream is dropped, `SseStream::drop` aborts the task and the `CancelOnDropGuard` in `src/mcp.rs` signals cancellation to the running ACP prompt. A plain JSON request holds the guard until its response completes.

---

## 4. All 10 MCP Tools Reference

### 4.1 Conventions

* Every tool is invoked through `tools/call` with `params.name` and `params.arguments`.
* Success result: `{ "content": [{ "type": "text", "text": "<JSON string>" }], "isError": false }`.
* Tool-level failure: `{ "content": [{ "type": "text", "text": "<message>" }], "isError": true, "tool": "<name>" }`. This is **not** a JSON-RPC error; the JSON-RPC call itself succeeds.
* Missing/invalid required arguments produce `isError: true` with a message such as `missing or invalid required argument: prompt`.
* `integer` parameters are encoded as JSON numbers; the server reads `as_u64`, so negative or fractional values are ignored (treated as absent).
* All ten tools are listed in `ALL_TOOL_NAMES`; `dsh_status.tool_count` is `10`.

### 4.2 `dsh_run` — synchronous single turn

Description: *Run a synchronous DSH worker turn against the ACP pool and return its output.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `prompt` | string | **yes** | — | Must be non-empty after trimming. |
| `session_id` | string | no | new `dsh_<uuid>` | Existing session resumes; otherwise a new session is created. |
| `cwd` | string | no | gateway process CWD | Canonicalized; must exist and be a directory. |
| `provider` | string | no | configured default | Overrides the default provider for this turn. |
| `model` | string | no | configured default | Overrides the default model for this turn. |
| `timeout_ms` | integer | no | `2400000` | Uses the runtime `default_timeout_ms`, then clamps to `1..=max_timeout_ms` (default max `3600000`). |
| `worktree` | boolean | no | `false` | Run in an isolated git worktree when `cwd` is inside a git repo. |

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "tools/call",
  "params": {
    "name": "dsh_run",
    "arguments": {
      "prompt": "Read src/mcp.rs and list the 10 tool names.",
      "cwd": "/Users/you/project",
      "model": "baoma",
      "timeout_ms": 600000,
      "worktree": false
    }
  }
}
```

Response `text` (parsed) shape:

```json
{
  "session_id": "dsh_...",
  "turn_id": "uuid",
  "batch_id": null,
  "status": "completed",
  "output": "final assistant text",
  "stop_reason": "end_turn",
  "exit_reason": "end_turn",
  "error": null,
  "duration_ms": 12345,
  "usage": { "context_tokens": 1234, "context_limit": 128000, "output_tokens": 456 },
  "worktree_path": null,
  "worktree_branch": null
}
```

`status` is one of the eight worker statuses; a turn ends `completed`, `error`, or `cancelled`. `exit_reason` is typically the ACP stop reason or `completed`, `timeout`, `acp_error`, `worker_error`, `cancelled`, `cancelled_while_queued`, `cancelled_before_start`.

### 4.3 `dsh_sessions` — list recent sessions

Description: *List recent sessions from the SQLite store with optional filtering.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `limit` | integer | no | `50` | Clamped by storage to `1..=200`. |
| `status` | string | no | — | Single status filter; comma-separated input uses the first recognized token. |
| `q` | string | no | — | Searches session id, prompt preview, last summary, cwd, and event search text. |
| `cwd` | string | no | — | Prefix match on the stored cwd. |

Recognized status tokens: `idle`, `queued`, `thinking`, `tool_running`, `awaiting_approval`, `completed`, `error`, `cancelled`.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "method": "tools/call",
  "params": {
    "name": "dsh_sessions",
    "arguments": { "limit": 20, "status": "completed", "q": "mcp.rs" }
  }
}
```

Response:

```json
{
  "items": [ { "session_id": "dsh_...", "status": "completed", "cwd": "/Users/you/project", "...": "..." } ],
  "next_cursor": null
}
```

`items` are full `SessionSummary` objects. `next_cursor` is non-null only when more rows exist.

### 4.4 `dsh_history` — persisted event history

Description: *Fetch persisted event history for a session.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `session_id` | string | **yes** | — | Session to read. |
| `limit` | integer | no | `200` | Passed through; `0` returns no events. |
| `max_text_chars` | integer | no | — | Truncates `payload.text` by Unicode characters. |

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "tools/call",
  "params": {
    "name": "dsh_history",
    "arguments": { "session_id": "dsh_...", "limit": 100, "max_text_chars": 4000 }
  }
}
```

Response:

```json
{ "session_id": "dsh_...", "events": [ { "seq_id": 42, "ts_ms": 1730000000000, "type": "session_update", "payload": { "kind": "agent_message_chunk", "...": "..." } } ] }
```

Without an `after_seq` cursor the storage layer returns the **newest** window in ascending `seq_id` order.

### 4.5 `dsh_tools` — tool metadata

Description: *Return metadata for every tool exposed by this MCP server.*

Parameters: none (`{}`).

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 13,
  "method": "tools/call",
  "params": { "name": "dsh_tools", "arguments": {} }
}
```

Response:

```json
{ "tools": [ { "name": "dsh_run", "description": "...", "inputSchema": { "type": "object", "properties": {}, "required": [] } } ], "count": 10 }
```

### 4.6 `dsh_models` — configured defaults

Description: *Return the configured default provider, model and runtime configuration.*

Parameters: none.

Response:

```json
{
  "default_provider": "aa",
  "default_model": "baoma",
  "upstream_url": "http://127.0.0.1:8787/v1",
  "dsh_bin": "dsh",
  "default_timeout_ms": 2400000,
  "max_timeout_ms": 3600000,
  "max_concurrency": 8
}
```

### 4.7 `dsh_cancel` — cancel a running or queued session

Description: *Cancel a running or queued session.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `session_id` | string | **yes** | — | Target session. |
| `reason` | string | no | `cancelled` | Trimmed; stored and surfaced as the cancel/exit reason when available. |

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 14,
  "method": "tools/call",
  "params": { "name": "dsh_cancel", "arguments": { "session_id": "dsh_...", "reason": "user_abort" } }
}
```

Response:

```json
{ "session_id": "dsh_...", "status": "cancelling" }
```

If the session is unknown or already terminal, the response is `{"session_id":"...","status":"cancelled"}`. Cancellation is cooperative: the pool sends `session/cancel`, expires pending approvals, and marks the session `cancelled` when ACP acknowledges.

### 4.8 `dsh_status` — gateway status

Description: *Return gateway status, capabilities and concurrency configuration.*

Parameters: none.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 15,
  "method": "tools/call",
  "params": { "name": "dsh_status", "arguments": {} }
}
```

Response (parsed `text`):

```json
{
  "server": "dsh-mcp-nexus",
  "version": "0.1.0",
  "endpoint": "/mcp/dsh",
  "auth": "loopback-only",
  "process": { "pid": 12345, "started_at_ms": 1730000000000, "uptime_ms": 60000 },
  "default_model": { "provider": "aa", "model": "baoma" },
  "live_agents": 2,
  "tool_count": 10,
  "capabilities": [
    "tools.list", "tools.call",
    "session.run", "session.cancel", "session.history", "session.list",
    "batch.spawn", "batch.poll", "batch.wait_any",
    "resources.none", "prompts.none"
  ],
  "concurrency": { "max_concurrency": 8, "running": 2, "draining": false },
  "default_timeout_ms": 2400000,
  "max_timeout_ms": 3600000
}
```

### 4.9 `dsh_spawn_batch` — non-blocking batch launch

Description: *Spawn a non-blocking batch of worker tasks and return immediately.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `tasks` | array<object> | **yes** | — | Must contain at least one task. Each item mirrors the `dsh_run` arguments. |
| `batch_id` | string | no | `batch_<uuid>` | Must not collide with an in-memory batch in the current process; persisted batches are not rechecked after a restart. |

Each task accepts `prompt` (required), `session_id` (overwritten: the batch always assigns a fresh `dsh_<uuid>`), `cwd`, `provider`, `model`, `timeout_ms`, `worktree`. The entire batch is validated **before** any queue ticket is created; one invalid task rejects the whole batch.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 16,
  "method": "tools/call",
  "params": {
    "name": "dsh_spawn_batch",
    "arguments": {
      "batch_id": "triage-2026-01",
      "tasks": [
        { "prompt": "Audit src/api.rs for missing endpoints.", "cwd": "/Users/you/project", "worktree": true },
        { "prompt": "Audit src/security.rs for header bypasses.", "cwd": "/Users/you/project", "worktree": true },
        { "prompt": "Audit src/storage.rs for retention bugs.", "cwd": "/Users/you/project", "worktree": true }
      ]
    }
  }
}
```

Response:

```json
{ "batch_id": "triage-2026-01", "session_ids": ["dsh_a...", "dsh_b...", "dsh_c..."], "total": 3 }
```

The HTTP/MCP call returns immediately; workers are queued FIFO behind the gate.

### 4.10 `dsh_poll` — non-blocking incremental collection

Description: *Poll batch or session state without blocking.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `batch_id` | string | no | — | If no explicit session IDs are given, expands to every session in the batch. |
| `session_ids` | array<string> | no | — | Explicit targets; takes precedence over `batch_id`. |

If both are omitted, the server returns **all** in-memory sessions (newest `updated_at_ms` first), plus all relevant batches and pending approvals.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "tools/call",
  "params": {
    "name": "dsh_poll",
    "arguments": { "batch_id": "triage-2026-01" }
  }
}
```

Response:

```json
{
  "sessions": [ { "session_id": "dsh_a...", "status": "completed", "last_summary": "...", "...": "..." } ],
  "batches": [ { "batch_id": "triage-2026-01", "total": 3, "completed": 1, "running": 2, "queued": 0, "awaiting_approval": 0, "failed": 0, "cancelled": 0, "...": "..." } ],
  "pending_approvals": []
}
```

`polling: true` is set on matching `BatchSummary` objects only for the duration of the poll call.

### 4.11 `dsh_wait_any` — block until one target is ready

Description: *Wait until at least one target session reaches a terminal state.*

| Parameter | Type | Required | Default | Notes |
|---|---|---|---|---|
| `batch_id` | string | no* | — | Must exist if supplied, otherwise `NotFound`. |
| `session_ids` | array<string> | no* | — | Explicit targets take precedence. |
| `timeout_ms` | integer | no | `2400000` | The MCP layer defaults to the `DEFAULT_TIMEOUT_MS` constant (not the runtime `default_timeout_ms`), then clamps to `1..=max_timeout_ms`. |

\* At least one of `batch_id` / `session_ids` is required at runtime; otherwise the tool returns `isError` with `wait_any requires batch_id or session_ids`.

“Ready” means the session is `completed`, `error`, `cancelled`, **or** `awaiting-approval` (so the caller can resolve the approval). `timed_out: true` means the deadline expired with an empty `ready` list.

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 18,
  "method": "tools/call",
  "params": {
    "name": "dsh_wait_any",
    "arguments": { "batch_id": "triage-2026-01", "timeout_ms": 120000 }
  }
}
```

Response:

```json
{
  "batch_id": "triage-2026-01",
  "timed_out": false,
  "ready": [ { "session_id": "dsh_a...", "status": "completed", "exit_reason": "end_turn", "...": "..." } ],
  "sessions": [ "..." ],
  "batches": [ "..." ]
}
```

`ready` is the subset; `sessions` is every target with its current snapshot.

### 4.12 End-to-end concurrent orchestration workflow

Goal: launch N workers, collect results incrementally, resolve approvals, and summarize.

**Step 1 — spawn.** Give each task a disjoint scope to reduce merge conflicts. `worktree: true` isolates writes per task when the cwd is a git repository.

```json
{
  "jsonrpc": "2.0",
  "id": 100,
  "method": "tools/call",
  "params": {
    "name": "dsh_spawn_batch",
    "arguments": {
      "batch_id": "release-audit-42",
      "tasks": [
        { "prompt": "Audit MCP tool schemas in src/mcp.rs; report mismatches.", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "Audit REST routes in src/api.rs; report missing validation.", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "Audit redaction in src/config.rs; report leaked fields.", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "Audit CI workflows; report non-hermetic steps.", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true }
      ]
    }
  }
}
```

**Step 2 — wait for the first ready target.**

```json
{
  "jsonrpc": "2.0",
  "id": 101,
  "method": "tools/call",
  "params": {
    "name": "dsh_wait_any",
    "arguments": { "batch_id": "release-audit-42", "timeout_ms": 900000 }
  }
}
```

If `ready[0].status` is `awaiting-approval`, inspect `pending_approvals` from `dsh_poll`, then resolve through the REST endpoint in §6 (MCP has no approval-resolve tool):

```bash
curl -sS -X POST http://127.0.0.1:3081/api/approvals/perm_abc/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"allow_once","client_action_id":"release-audit-42-allow-1"}'
```

**Step 3 — incremental poll.**

```json
{
  "jsonrpc": "2.0",
  "id": 102,
  "method": "tools/call",
  "params": {
    "name": "dsh_poll",
    "arguments": { "batch_id": "release-audit-42" }
  }
}
```

Repeat `dsh_wait_any` → `dsh_poll` until `batches[0].completed + failed + cancelled === total`. Each completed session exposes `last_summary` (tail of the final answer) and token usage; fetch full output with `dsh_history` using its `session_id`.

**Step 4 — cancel leftovers** (optional, if the budget expires):

```json
{
  "jsonrpc": "2.0",
  "id": 103,
  "method": "tools/call",
  "params": {
    "name": "dsh_cancel",
    "arguments": { "session_id": "dsh_c...", "reason": "budget_exceeded" }
  }
}
```

Or cancel the whole batch via `POST /api/batches/release-audit-42/cancel`.

**Step 5 — aggregate.** Merge the four `last_summary`/`dsh_history` outputs, deduplicate findings, and report.

### 4.13 Git worktree isolation and same-`cwd` write safety

How `worktree: true` actually works (`src/pool.rs:3287-3363`):

1. Runs `git rev-parse --show-toplevel` in the requested cwd.
   * Not a git repo / git missing → `Ok(None)`: the turn proceeds in the original cwd, **without** isolation.
2. Generates branch `dsh-nexus/<first-8-hex-of-uuid>`.
3. Uses base directory `std::env::temp_dir()/dsh-nexus-worktrees` and worktree path `.../<8hex>`.
4. Runs `git worktree add -b <branch> <path> HEAD` from the repo root.
5. The worker’s cwd becomes the worktree; `worktree_path` and `worktree_branch` are stored on the session and returned in `RunTaskResult`.
6. A new worktree is created **per turn** when `worktree: true`; it is not reused across turns.

Cleanup is **opt-in**:

* Default: worktrees remain on disk after the turn (useful for inspection), because `worktree_cleanup_enabled()` returns `false` unless `DSH_NEXUS_WORKTREE_CLEANUP` is truthy.
* With `DSH_NEXUS_WORKTREE_CLEANUP=1` (or `true`/`yes`/`cleanup`/`remove`), the gateway runs `git worktree remove --force <path>` after completion, cancel, timeout, or error.
* Manual cleanup:

  ```bash
  git -C /Users/you/project worktree list
  git -C /Users/you/project worktree remove --force /var/folders/.../dsh-nexus-worktrees/<8hex>
  git -C /Users/you/project branch -D dsh-nexus/<8hex>
  ```

Same-`cwd` warning: two workers in the same directory **without** `worktree: true` can overwrite each other’s files. The gateway detects this as a `workspace_conflict` (`shared` or `write_risk`) and surfaces it in the UI/`GET /api/snapshot`, but it does **not** block the writes. Recommended patterns:

* one task per cwd, or
* `worktree: true` for every writer, or
* read-only prompts for tasks that must share a cwd.

---

## 5. Web Console Guide (`http://127.0.0.1:3081/`)

The console is embedded in the binary and served from `/`. It opens in **Live Operations** mode.

> **Bilingual UI status:** the target `zh-CN` / `en` switcher (`EN | 中`) is specified in `docs/UI_UX_I18N_SPEC.md`, but **this revision’s `web/src` does not implement it**; the shipped console is English-first with Chinese annotations. The two READMEs are fully bilingual.

> **Embedded-asset note:** release binaries and CI builds run `pnpm run build` before `cargo build`, so `web/dist` contains the real console. The `web/dist/index.html` checked into this source tree is a **placeholder** that prints “Waiting for frontend build”; a from-source binary built without the web step will show that placeholder, not the console. Use a release/CI binary for the full UI.

**Language note (verified against `web/src`):** the bundled UI in this revision renders **English labels with several hard-coded Chinese annotations in the topology bar** (`Antigravity 主代理`, `信号量 / 等待队列`, `并发 DSH Workers`). There is **no i18n catalog and no runtime language switcher** in `web/src` (no `i18n`/`locale` module; `<html lang="en">`). A target bilingual design — `Locale = "zh-CN" | "en"`, `dsh_nexus_locale` localStorage key, an `EN | 中` segmented switcher, and the relationship-tree view — is specified in `docs/UI_UX_I18N_SPEC.md`, but that spec is **not implemented in the shipped `web/src` tree** (its checklists are still open, and the current code still has the 72 px topology bar). The bilingual experience today is provided by this paired documentation. A fully localized console requires implementing that spec under `web/`; this document does not claim it already exists.

### 5.1 Shell layout

The four core surfaces are: **(1)** the 64 px System Health Bar, **(2)** the 72 px Flow Topology Bar plus the virtualized swimlane matrix, **(3)** the streaming detail pane with its two-step Cancel, and **(4)** the global Approval Queue Drawer together with History & Replay.

| Surface | Size / position | What it shows |
|---|---|---|
| Top bar | 48 px, full width | Brand, Live/History mode, approval count, max-concurrency stepper, density, focus, connection phase + `seq_id` age |
| System Health Bar | 64 px collapsed / 180 px expanded | Pool running/queued/idle/max, drain badge, RSS + FD, upstream URL/health/p50/p95/429, up-to-300-sample 1 Hz canvas chart, conflict list |
| Flow Topology Bar | 72 px | `Antigravity 主代理 → MCP Gateway (信号量 / 等待队列) → 并发 DSH Workers`, throughput, active batches/sync, slots, queue |
| Swimlane matrix | fills remaining left pane; 64 px per lane comfortable, 48 px compact | Virtualized worker lanes with all 8 statuses, batch group headers, conflict badges, selection checkboxes |
| Stream detail | right pane, 60 % (40 % left) by default; 70/30 in focus mode | Selected session header, token/context, 2-step cancel, approval card, ≈60 fps event stream (one rAF flush per frame), tail lock |
| Approval Queue Drawer | right-side overlay | Global pending + expired approvals, allow/reject once, reject all, inspect |
| History & Replay | full-width mode | Session table (snapshot + live store) + read-only replay stream whose events are loaded from SQLite WAL; filters, jump-to-seq, JSONL export |

The split is CSS `grid-template-columns: minmax(0, 40%) minmax(0, 60%)`; focus mode changes it to `minmax(260px, 30%) minmax(0, 70%)` and hides the health strip and 72 px flow bar (`.dsn-topology__flow`). At widths below 1024 px the layout stacks: lanes 44 vh, detail 1 fr.

### 5.2 System Health Bar (64 px → 180 px)

* **Pool**: `Run N · Queue N · Idle N / Max N`, a bullet chart with an amber drain target, and a `Draining N` badge when `running > max_concurrency`.
* **Process**: RSS in MB for the gateway plus worker PIDs, open FDs / FD limit.
* **Upstream**: the configured URL, health state, p50/p95 latency, 429 count in the last minute, error rate, last status; a canvas chart over up to 300 one-second samples (seeded by the snapshot’s last 60). Pause/Resume freezes the chart only.
* **Conflicts**: workspace groups with 2+ active sessions; `write_risk` is raised when an active tool name looks mutating (`write`/`edit`/`patch`/`bash`/`shell`/`exec`/`delete`/`rm`/`mv`/`move`/`command`) or a mutating approval is pending. Clicking the conflict filter narrows the swimlanes.

Expand/collapse is a button on the strip; the compact height is a CSS token (`--health-strip-height: 64px`), expanded `180px`.

### 5.3 Flow topology + virtualized swimlanes (8 statuses)

The 72 px bar is a three-node deterministic flow: client/main agent → gateway → workers. Each node has a health tone; the gateway node shows `running/max slots` and `Q queued`, the worker node shows active/queued and upstream health.

Below it, the swimlane matrix is **virtualized**: only rows intersecting the viewport plus an overscan of 6 rows (and 4 lane-heights of pixels) are mounted. Batch members are grouped under a 30 px header with a bracket. Selecting a lane loads its event stream.

All 8 worker statuses and their UI labels/colors:

| Status | UI label | Meaning |
|---|---|---|
| `idle` | Idle | Known worker without a running turn (reaped after TTL). |
| `queued` | Queued | Waiting for a DynamicGate permit; carries `queue_rank`. |
| `thinking` | Thinking | ACP turn is producing reasoning/message deltas. |
| `tool-running` | Running tool | A tool call is executing. |
| `awaiting-approval` | Needs approval | ACP permission request is pending; the session is “ready” for `dsh_wait_any`. |
| `completed` | Completed | Terminal success. |
| `error` | Error | Terminal failure (timeout, ACP error, worker error, worktree error). |
| `cancelled` | Cancelled | Terminal cancellation. |

`idle`, `completed`, `error`, `cancelled` are terminal or inactive for scheduling; `thinking`, `tool-running`, `awaiting-approval` count as active.

### 5.4 Streaming detail and 2-step inline Cancel

The detail pane renders a coalesced stream: `requestAnimationFrame` flushes at most once per frame (≈60 fps), merging consecutive text chunks for the same message before committing, and capping cached events/text per session (5,000 events / 4 MiB). The stream auto-follows only while **tail lock** is on; scrolling up releases it and shows a “jump to tail” pill.

Cancel is a deliberate **two-step** inline action:

1. Click **Cancel** → the button turns red and reads **“Confirm cancel? (3s)”**.
2. Click again within 3 seconds → `POST /api/sessions/:id/cancel`; the button becomes **“Cancelling...”** and approvals for that session are locked.
   Pressing `Esc` while focus is **not** in an editable field, or waiting 3 s, dismisses the confirmation. Changing the selected lane does **not** reset an armed confirmation in this revision, so dismiss it first (otherwise the newly selected session’s button can remain armed for the rest of the 3 s window).

Batch cancel uses the same idea with a dialog: select ≥2 sessions from the same batch (checkbox column), click **Cancel selected (N)**, review the dialog, then confirm. The dialog calls `POST /api/sessions/batch-cancel` with `batch_id` + `session_ids`. The session-level two-step window is `CANCEL_CONFIRM_WINDOW_MS = 3000` in `web/src/store.ts`.

### 5.5 Approval Queue Drawer

Press `A` or click **Approvals** in the top bar. The drawer:

* sorts pending requests oldest-first, with expired requests in a separate `Closed` section at the end; resolved requests are removed from the queue and are not rendered;
* shows worker id, batch or `Sync`, tool name, waiting time, cwd, argument preview (expand/collapse), risk tone, and a policy hint;
* offers **Allow once**, **Reject once**, **Inspect**, and a global **Reject all** (with a confirmation dialog);
* locks decisions for a session that is currently cancelling;
* renders `expired_cancelled` requests as **Closed/Expired** with an explanation, not as errors.

Decisions map to `POST /api/approvals/:request_id/resolve` with `{"decision":"allow_once"|"reject_once","client_action_id":"..."}`. A `409 expired_cancelled` response is treated as a neutral state update by the client.

### 5.6 History & Replay

Switch to **History & Replay** in the top bar. The table is fed by the session snapshot plus live updates; selecting a row loads its persisted events from `GET /api/sessions/:id/events` (SQLite). Controls:

* search (debounced 250 ms), status, mode, time range, sort;
* **Event filter**: All / Prompts / Thinking / Assistant / Tools / Usage;
* **Prev tool** and **Next error** navigation;
* **Jump to seq** (numeric input + Go);
* **Export JSONL** of the loaded event window;
* a read-only replay stream (no cancel/approve controls).

The table itself is virtualized; the replay stream is read-only and follows `seq_id`. It is a **replay of persisted/live events**, not a time-travel re-execution of a turn. The table filters the already-loaded snapshot/live sessions locally; server-side SQLite search is exposed by `GET /api/sessions` but is not wired to this table in the current UI.

### 5.7 Runtime concurrency and `8 → 4` graceful drain

Use the top-bar stepper (1–32, clamp enforced in `clampConcurrency`), type a number and press Enter, or call:

```bash
curl -sS -X PATCH http://127.0.0.1:3081/api/config/concurrency \
  -H 'Content-Type: application/json' \
  -d '{"max_concurrency":4}'
```

Example: 8 workers are running; you lower the target to 4.

* The response is `{"max_concurrency":4,"running":8,"draining":true}`.
* **Nothing is killed.** No new permits are granted while `running >= 4`.
* The top bar shows `Draining · 8 running / 4 target`; the health strip shows `Draining 4` and an amber bullet target.
* As turns finish, `running` decreases. Once it drops below 4, the gate admits queued FIFO tickets again and `draining` becomes `false`.
* If you raise the target back to 8 while 6 are running, the UI clears the drain badge immediately and up to 2 queued tickets can start.

The exact UI copy is `Draining · {running} running / {max_concurrency} target` (top bar) and `Draining {draining_excess}` (health strip). There is no literal “8 → 4” string in the current source; the numbers are live values. The compact `Draining 8→4` copy belongs to the **planned** relationship-tree/i18n upgrade in `docs/UI_UX_I18N_SPEC.md`, not to the shipped `TopBar.tsx`.

### 5.8 Complete keyboard shortcut table

Single-key shortcuts are ignored while an input/textarea/select/contentEditable element has focus, while a modifier (`Ctrl`/`Meta`/`Alt`) is held, or during IME composition. `?` is handled before the Shift guard, so it works on layouts where it requires Shift. `Esc` is the universal escape hatch and is also [captured at window level](web/src/App.tsx) for dialogs.

| Key | Action | Exact behavior |
|---|---|---|
| `J` | Next session | Selects the next **visible** (filtered) session, wrapping at the end. |
| `K` | Previous session | Selects the previous visible session, wrapping at the start. |
| `A` | Toggle approval queue | Opens/closes the global drawer. Works even while the drawer is open (`if (approvalOpen && key !== "a") return`). |
| `F` | Toggle focus mode | Hides the health strip and 72 px topology bar; changes the split to 30/70. |
| `T` | Jump to tail / re-lock tail | Clicks the stream’s tail pill if present; the pill exists only while the tail is unlocked, and clicking it calls `resumeTail()` / `setTailLocked(true)`. Otherwise scrolls the stream to the bottom (`maxScroll - 48`). The help sheet labels it “Toggle tail lock”, but the handler has no unlock path. |
| `/` | Focus search | In History mode focuses the history search input; otherwise the live lane filter. Selects existing text. |
| `?` | Toggle shortcut sheet | Opens the help dialog; pressing again closes it. |
| `Esc` | Dismiss topmost layer | Closes help or batch-cancel dialog first; then a visible inline stream confirm; then the global cancel confirmation; then exits focus mode; finally blurs an editable element. It does **not** close the approval drawer (the drawer handles its own `Esc`, except while its Reject-all dialog is open). |

**IME protection:** the global shortcut handler, the approval-drawer handler, and the numeric-input handlers begin with `if (event.isComposing || event.keyCode === 229) return;`. This prevents `J`/`K`/`A`/`F`/`T`/`/`/`?` from firing while a Chinese/Japanese/Korean IME is composing. `Esc` during composition is left to the IME (the handler returns early), so it confirms/cancels the composition rather than dismissing UI. Number inputs (concurrency, jump-to-seq) apply the same guard before handling Enter/Escape. The topology tree has a local Enter/Space handler in `TopologySwimlanes.tsx` that does not carry this guard (it only activates the focused lane).

---

## 6. REST API & WebSocket Protocol

All routes are wrapped by the loopback security middleware. JSON errors use `{"error":"..."}` (sometimes with `{"error":"expired_cancelled","status":"expired_cancelled",...}`).

### 6.1 Endpoint reference

| Method | Path | Request | Response |
|---|---|---|---|
| `POST` | `/mcp/dsh` | JSON-RPC object or batch array; optional `Accept: text/event-stream` (single object only) | JSON-RPC response, `202` for notifications, or SSE (single object only) |
| `DELETE` | `/mcp/dsh` | — | `204 No Content` |
| `GET` | `/api/ws` | `?last_event_id=<u64>` | WebSocket upgrade |
| `GET` | `/ws/events` | same | Alias of `/api/ws` |
| `GET` | `/api/snapshot` | — | `SystemSnapshot` |
| `GET` | `/api/sessions` | query below | `{items,next_cursor,total_returned}` |
| `GET` | `/api/history` | same as `/api/sessions` | Same handler/response |
| `GET` | `/api/sessions/:id/events` | `?after_seq&before_seq&limit` | `{session_id,events,has_more}` |
| `POST` | `/api/sessions/:id/cancel` | `{reason?}` or empty body | `{session_id,status}` |
| `POST` | `/api/sessions/batch-cancel` | `{session_ids?,batch_id?}` | `{items:[{session_id,status,error?}]}` |
| `POST` | `/api/batches/:id/cancel` | — | Same batch-cancel shape |
| `POST` | `/api/approvals/:request_id/resolve` | `{decision,client_action_id?}` | `{request_id,decision,resolved_by}` |
| `POST` | `/api/permissions/:id/resolve` | same | Alias |
| `PATCH` | `/api/config/concurrency` | `{max_concurrency}` | `{max_concurrency,running,draining}` |
| `PATCH` | `/api/config` | `ConfigPatchRequest` | Full `RuntimeConfig` |
| `PATCH` | `/api/config/approval-policy` | Full `ApprovalPolicy` | Applied `ApprovalPolicy` |
| `GET` | `/api/health` | — | `HealthResponse` |
| `GET` | anything else | — | Embedded asset; unknown non-API path falls back to `index.html` |

Sessions query parameters:

| Param | Type | Notes |
|---|---|---|
| `q` | string | Free text over id, prompt preview, summary, cwd, and event search text (LIKE with escaped `%`/`_`). |
| `status` | CSV string | Case-insensitive; accepts `tool-running`/`tool_running`, `awaiting-approval`/`awaiting_approval`, `cancelled`/`canceled`; duplicates removed. Invalid token → `400`. |
| `mode` | `sync` \| `batch` | Anything else → `400`. |
| `batch_id` | string | Exact match. |
| `cwd` | string | Prefix match. |
| `sort_by` | string | `started_at(_ms)`, `duration(_ms)`, `tool_call_count`/`tool_calls`, `context_tokens`, `context_limit`, `output_tokens`, `session_id`/`id`, `status`, `mode`, `provider`, `model`, `cwd`, `updated_at(_ms)`; unknown → `updated_at_ms`. |
| `sort_dir` | `asc` \| `desc` | Default `desc`. |
| `limit` | integer | Default 50, clamped `1..=200`. |
| `cursor` | string | Opaque `next_cursor`; must match the same `sort_by`/`sort_dir`, else `400 invalid cursor`. |

Events query parameters: `after_seq` (u64), `before_seq` (u64), `limit` (default 200, max 1000). With `after_seq`, rows are ascending from the cursor; without it, the **newest** window is returned in ascending order. `has_more` indicates truncation.

### 6.2 Examples

Health:

```bash
curl -sS http://127.0.0.1:3081/api/health
```

```json
{
  "status": "ok",
  "version": "0.1.0",
  "pid": 12345,
  "started_at_ms": 1730000000000,
  "uptime_ms": 60000,
  "draining": false,
  "active_sessions": 2,
  "queued_sessions": 1,
  "pending_approvals": 1,
  "sqlite_wal_ok": true,
  "upstream_healthy": true
}
```

Snapshot (truncated):

```bash
curl -sS http://127.0.0.1:3081/api/snapshot
```

```json
{
  "snapshot_seq": 1234,
  "config": { "max_concurrency": 8, "default_timeout_ms": 2400000, "...": "..." },
  "metrics_history_60s": [ { "ts_ms": 1730000000000, "running": 2, "queued": 1, "...": "..." } ],
  "sessions_active": [],
  "sessions_queued": [],
  "sessions_recent": [],
  "batches": [],
  "pending_approvals": [],
  "conflicts": [],
  "gateway_meta": { "server": "dsh-mcp-nexus", "version": "0.1.0", "bind_addr": "127.0.0.1:3081", "...": "..." }
}
```

Cancel a session:

```bash
curl -sS -X POST http://127.0.0.1:3081/api/sessions/dsh_abc/cancel \
  -H 'Content-Type: application/json' \
  -d '{"reason":"manual"}'
# {"session_id":"dsh_abc","status":"cancelling"}
```

Batch cancel:

```bash
curl -sS -X POST http://127.0.0.1:3081/api/sessions/batch-cancel \
  -H 'Content-Type: application/json' \
  -d '{"batch_id":"release-audit-42"}'
```

Resolve an approval:

```bash
curl -sS -X POST http://127.0.0.1:3081/api/approvals/perm_abc/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"reject_once","client_action_id":"ui-7f3a"}'
```

`decision` must be exactly `allow_once` or `reject_once`; otherwise `400`. Unknown request → `404`. Already-expired-after-cancel → `409` with `expired_cancelled`. Repeating the same `client_action_id` for the same request is idempotent; binding it to a different request → `400`.

Patch concurrency:

```bash
curl -sS -X PATCH http://127.0.0.1:3081/api/config/concurrency \
  -H 'Content-Type: application/json' \
  -d '{"max_concurrency":16}'
```

Patch general config (all fields optional):

```json
{
  "max_concurrency": 12,
  "default_timeout_ms": 1800000,
  "max_timeout_ms": 3600000,
  "spawn_jitter_ms": 100,
  "idle_ttl_secs": 600,
  "max_live_workers": 16,
  "upstream_url": "http://127.0.0.1:8787/v1",
  "dsh_bin": "dsh",
  "sqlite_max_mb": 256,
  "sqlite_retention_days": 14,
  "approval_policy": {
    "default_mode": "ask",
    "auto_allow_read_only": true,
    "allow_tools": [],
    "deny_patterns": []
  },
  "default_provider": "aa",
  "default_model": "baoma"
}
```

Approval policy:

```bash
curl -sS -X PATCH http://127.0.0.1:3081/api/config/approval-policy \
  -H 'Content-Type: application/json' \
  -d '{
    "default_mode": "ask",
    "auto_allow_read_only": true,
    "allow_tools": ["read_*", "grep"],
    "deny_patterns": ["rm -rf", "*sudo*"]
  }'
```

`default_mode` must be `ask` or `reject` (validated). This policy is in-memory only.

### 6.3 WebSocket protocol

Connect:

```text
ws://127.0.0.1:3081/api/ws?last_event_id=1234
```

* **Only** the query parameter `last_event_id` is supported. There is no `Last-Event-ID` header handling and no other resume parameter.
* Duplicate/upgrade headers pass through the same loopback middleware as HTTP.
* The server sends `Message::Ping` every 15 s and answers client pings with pongs.
* Each event is a text frame:

```json
{
  "seq_id": 1235,
  "ts_ms": 1730000000000,
  "type": "session_update",
  "session_id": "dsh_...",
  "batch_id": null,
  "payload": { "kind": "agent_message_chunk", "delta": "..." }
}
```

`seq_id` is monotonic across the process lifetime. It is restored at startup from `MAX(seq_id)` in SQLite, so it does not reset to 1 after a restart.

Event types:

| `type` | Payload |
|---|---|
| `session_lifecycle` | Full session snapshot: `session_id`, `batch_id`, `label`, `status`, `mode`, `cwd`, `workspace_key`, `worktree_path`, `worktree_branch`, `provider`, `model`, `queue_rank`, `active_turn_id`, `active_tool`, `exit_reason`, `cancelling`, `pending_approval_count`, `duration_ms`, `pid`, `error`/`error_message`. |
| `session_update` | ACP update: `kind` = `user_prompt` \| `agent_thought_chunk` \| `agent_message_chunk` \| `tool_call` \| `tool_call_update` \| `usage_update` \| `unknown`, plus `turn_id` and kind-specific fields (`block_id`, `delta`, `content`, `tool_call_id`, `tool_name`, `tool_status`, `args`, `result`, `usage`, `params`, `context_tokens`, `context_limit`, `output_tokens`). |
| `permission_requested` | `PendingApproval`: `request_id`, `session_id`, `turn_id`, `batch_id`, `tool_name`, `summary`, `args`, `cwd`, `workspace_key`, `is_mutating`, `created_at_ms`. |
| `permission_resolved` | `request_id`, `session_id`, `turn_id`, `batch_id`, `tool_name`, `decision`, `resolved_by`, `client_action_id`. |
| `conflict_update` | `{ "conflicts": [WorkspaceConflict...], "count": N }`; bubbles of sessions sharing a `workspace_key`, with `shared`/`write_risk` severity. |
| `pool_metrics` | One `PoolMetrics` sample (1 Hz): running/queued/idle, active_workers, max_concurrency, draining, draining_excess, rss_mb, open_fds, fd_limit, upstream stats. Not persisted to SQLite. |
| `sync_control` | `seq_id: 0`; payload `phase` = `replay_start` \| `replay_end` \| `gap_exceeded`, with `from_seq`/`to_seq` or `requested_seq`/`oldest_available_seq`/`latest_seq`/`dropped_count`. |

**Replay:**

* `last_event_id >= latest_seq` → `replay_start` + `replay_end` only.
* Requested range still in the 10,000-entry ring → `replay_start`, replayed events, `replay_end`.
* Requested range older than the ring’s oldest entry (or the ring is empty after a restart) → `gap_exceeded` with:
  `requested_seq`, `oldest_available_seq` (the oldest ring entry, or `latest+1` when the ring is empty), `latest_seq`, `dropped_count`.
* If a live subscriber falls behind the 2,048-frame broadcast buffer (`RecvError::Lagged`), the server emits the same `gap_exceeded` control frame with `dropped_count = skipped` and advances its `sent_max_seq` to `latest_seq`.

**Client recovery:** on `gap_exceeded`, call `GET /api/snapshot`, replace local state from the snapshot (`snapshot_seq` is the new watermark), close/reconnect the socket with `last_event_id=<snapshot_seq>`, and resume. The bundled store does exactly this and also arms a 3 s resync failsafe.

---

## 7. Security, Troubleshooting & CI/CD

### 7.1 Loopback-only binding and request guards

* **Bind validation** (`src/security.rs:11-26`): only `127.0.0.1`, `::1`, or `localhost` are accepted. `localhost` binds IPv4 loopback. Any other host exits before the listener is created.
* The middleware runs on **every** route, including static assets.
* `Host`: at most one header; value must be `127.0.0.1`, `localhost` (case-insensitive), or `[::1]`, with an optional port `1..=65535`. Any other character/host, or duplicate headers → `403`.
* `Origin`: at most one; scheme must be `http` or `https`; authority must satisfy the same loopback host/port rules; duplicates → `403`.
* `Sec-Fetch-Site`: at most one; the value `cross-site` → `403`; other values (`same-origin`, `same-site`, `none`) are allowed; duplicates → `403`.
* Absent headers are allowed. This keeps `curl` and MCP clients working while blocking browser cross-site requests and DNS-rebinding-style Host headers.
* There is **no authentication token**. Loopback is the security boundary. Do not put this behind a public reverse proxy, tunnel, or `0.0.0.0` bind.

### 7.2 Credential redaction

Two independent layers:

1. **Overlay redaction** (`src/config.rs`): strips any key containing `key`, `token`, `secret`, `password`, `auth`, `credential`, `cookie`, `private`, recursively; preserves `apiKeyEnv`/`api_key_env`. The sanitized overlay is the only file handed to `dsh`.
2. **Error scrubbing** (`src/pool.rs:3632-3674`): error summaries drop tokens starting with `sk-`, `ghp_`, `github_pat_`, `xoxb-`, `akia`; blank the token after `Bearer`; blank URLs containing `://` and `@`; blank `name=value` when `name` is sensitive; truncate to 500 characters and append `...` (so up to 503 characters; byte length may be larger for multibyte text). Worker stderr content is **not** logged — only line counts/byte counts, up to 64 lines at debug level.

### 7.3 Approval policy boundary

Defaults (`ApprovalPolicy::default`):

```json
{ "default_mode": "ask", "auto_allow_read_only": true, "allow_tools": [], "deny_patterns": [] }
```

Evaluation order for each ACP permission request (`src/pool.rs:2211-2258`):

1. `deny_patterns` match (case-insensitive substring, or glob with `*`/`?`) against the tool name **or** the serialized arguments → reject once, `resolved_by = "policy:deny"`.
2. `allow_tools` match (exact or glob) **or** (`auto_allow_read_only` **and** the tool is not mutating) → allow once, `resolved_by = "policy:allow"`.
3. `default_mode == "reject"` → reject once, `resolved_by = "policy:default"`.
4. Otherwise `default_mode == "ask"` → queue a pending approval, set the session to `awaiting-approval`, and wait for the UI/API decision.

“Mutating” is heuristic: a normalized tool name/kind containing `write`, `edit`, `patch`, `bash`, `shell`, `run_command`, `exec`, `delete`, `rm`, `mv`, `move`, or `command`. Read-only auto-allow is therefore a convenience, not a sandbox.

Pending approvals are expired when a turn completes, times out, is cancelled, hits an ACP/worker error, or on shutdown; an expiry during cancel returns `409 expired_cancelled`. Decisions are persisted in the `permissions` table with an optional idempotency `client_action_id`.

### 7.4 Troubleshooting FAQ

**Upstream `127.0.0.1:8787` unreachable**

Symptoms: `upstream_healthy: false`, health strip shows degraded, `upstream_last_status: null` or 5xx. The probe is a raw HTTP `GET <upstream-url>` every 5 s with a 2 s timeout; a 2xx/3xx/4xx response (except 429) counts as healthy, 429 is degraded, 5xx/transport errors are unhealthy.

```bash
nc -vz 127.0.0.1 8787
curl -i --max-time 3 http://127.0.0.1:8787/v1
curl -sS http://127.0.0.1:3081/api/health
```

Fix the upstream process (or point `--upstream-url` at the right base URL), then wait up to 5 s for the next probe. The gateway does **not** proxy inference traffic, so a correct upstream is still required for `dsh` itself.

**Port 3081 already in use**

Symptom: startup fails with `Address already in use (os error 48)`.

```bash
lsof -nP -iTCP:3081 -sTCP:LISTEN
# then either stop the other process or choose a different port:
./dsh-mcp-nexus-darwin-arm64 --port 3082
# and update MCP clients to http://127.0.0.1:3082/mcp/dsh
```

**LaunchAgent cannot find `dsh`**

Symptoms: the service restarts repeatedly; `err.log` shows `failed to spawn ACP worker: ... unable to start 'dsh'`. launchd does not inherit your shell `PATH`. Add the directory containing `dsh` to the plist’s `PATH` (e.g. `~/.local/bin`, `/opt/homebrew/bin`), or set an absolute `--dsh-bin`:

```bash
command -v dsh
# edit EnvironmentVariables.PATH, then:
launchctl bootout gui/$(id -u)/com.jayvoid.dsh-mcp-nexus
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"
```

**macOS Quarantine blocks the binary**

Symptoms: “cannot be opened because the developer cannot be verified”.

```bash
xattr -l ./dsh-mcp-nexus-darwin-arm64
xattr -d com.apple.quarantine ./dsh-mcp-nexus-darwin-arm64
```

If the attribute is on the installed copy under `~/bin`, run `xattr -d` on that path too.

**Gateway starts but MCP calls fail**

```bash
curl -sS http://127.0.0.1:3081/api/health
curl -sS http://127.0.0.1:3081/api/snapshot | head -c 500
curl -sS -X POST http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
```

* `403` → Host/Origin/Sec-Fetch-Site rejected; use `127.0.0.1`/`localhost` exactly.
* `404` on `/mcp/dsh` → wrong port/path.
* `isError: true` with `unable to start 'dsh'` → fix `dsh` availability/`--dsh-bin`.
* Approval stuck → check `A`, resolve via API, or cancel the session (approvals expire on cancel).

**Logs**

```bash
tail -f "$HOME/Library/Logs/dsh-mcp-nexus/out.log" "$HOME/Library/Logs/dsh-mcp-nexus/err.log"
log show --last 10m --predicate 'process == "dsh-mcp-nexus"'
RUST_LOG=debug ./dsh-mcp-nexus-darwin-arm64   # foreground debugging
```

SQLite inspection (read-only):

```bash
sqlite3 "$HOME/.dsh/nexus/nexus.db" \
  'select status,count(*) from sessions group by status; select count(*) from events;'
```

**Worktrees accumulating**

Default cleanup is off. Set `DSH_NEXUS_WORKTREE_CLEANUP=1` in the LaunchAgent environment, or clean manually (see §4.13).

### 7.5 CI/CD without local compilation

**GitHub Actions — `.github/workflows/ci-release.yml`**

* Triggers: push to any branch, tags `v*`, pull requests, `workflow_dispatch`.
* Runner: `macos-15`, ARM64, 120-minute timeout.
* Toolchain: pnpm from `web/package.json` `packageManager` (fallback pnpm 10), Node.js 22, Rust stable + rustfmt + clippy, `Swatinem/rust-cache`.
* Steps: build web (`pnpm install` with frozen lockfile if present, `pnpm run typecheck`, `pnpm run build`) → `cargo fmt --check` → `cargo clippy --all-targets -- -D warnings` → `cargo test --all-targets` → `cargo build --release`.
* Packaging: copies `target/release/dsh-mcp-nexus` to `dsh-mcp-nexus-darwin-arm64`, `chmod +x`, `file`, `shasum -a 256 ... > SHA256SUMS`.
* Artifacts: always uploaded as `dsh-mcp-nexus-darwin-arm64` (binary + `SHA256SUMS`).
* Release: only when the ref starts with `refs/tags/v`; `softprops/action-gh-release@v2` attaches the binary and checksum and generates release notes.

**GitHub Actions — `.github/workflows/sync-to-cnb.yml`**

* Triggers: push to any branch, any tag, `workflow_dispatch`.
* Runner: `ubuntu-latest`, 30 minutes, `contents: read`.
* Mirrors branches and tags to `https://cnb.cool/sladjkhfjklashfas/dsh-mcp-nexus.git` using `CNB_TOKEN` via a temporary `GIT_ASKPASS` script, with `git push -o ci.skip`.
* If `CNB_TOKEN` is not configured, it logs a warning and exits 0 (does not block development). Releases are **not** synced.

**CNB — `.cnb.yml`**

* Only manual/API triggers are declared; there is **no automatic Git event**:
  * `api_trigger_build_devpool`
  * `api_trigger_build_cipool`
  * `web_trigger_build`
* Each runs on `cnb:arch:arm64:v8`, 16 CPUs, `rust:1-bookworm`, Node 22/pnpm 10 when needed.
* Builds a private copy under `/tmp/build` (never pollutes `/workspace`), runs fmt/clippy/tests/release, writes `/tmp/build/dsh-mcp-nexus-linux-arm64` and `/tmp/build/SHA256SUMS`, then verifies `/workspace` is clean for CNB git-backup.
* This produces a **Linux ARM64** binary. The `.cnb.yml` file does not declare an artifact-upload step, so use the CNB job logs/retention or the GitHub path above to obtain a downloadable desktop binary. For macOS ARM64 use GitHub Releases/Actions artifacts.

**Getting artifacts without a local build:** download the GitHub Release assets or the `dsh-mcp-nexus-darwin-arm64` Actions artifact, verify `SHA256SUMS`, and run. No `cargo`, `pnpm`, or Node installation is needed on the target machine.

---

## Appendix: source anchors

| Topic | File / symbol |
|---|---|
| Defaults & ranges | `src/config.rs` (`DEFAULT_*`, `MIN_*`, `MAX_*`, `HARD_MAX_*`) |
| Overlay & redaction | `src/config.rs` (`PatchOverlayGuard`, `redact_value`, `is_sensitive_key`) |
| CLI flags | `src/config.rs` (`CliArgs`) |
| MCP tools & schemas | `src/mcp.rs` (`tool_definitions`, `execute_tool_call`) |
| SSE keepalive | `src/mcp.rs` (`DEFAULT_SSE_KEEPALIVE_SECS`, `mcp_dsh_handler`) |
| Gate / FIFO / drain | `src/pool.rs` (`DynamicGate`, `GateSnapshot`) |
| Process group & shutdown | `src/acp.rs` (`spawn`, `shutdown`, `signal_process_group`) |
| Worktree | `src/pool.rs` (`create_worktree`, `cleanup_worktree`) |
| Event ring & replay | `src/events.rs` (`EventBus`, `replay_since`) |
| SQLite schema | `src/storage.rs` (`SCHEMA_SQL`, `rotate_and_prune`) |
| REST routes | `src/api.rs` (`build_router`) |
| WS replay/gap | `src/api.rs` (`handle_ws`, `send_replay`) |
| Security middleware | `src/security.rs` (`loopback_security_middleware`) |
| Console layout | `web/src/App.tsx`, `web/src/styles/tokens.css` |
| Shortcuts & IME | `web/src/App.tsx` (`onKeyDown`, `isEditableTarget`) |
| 8 worker statuses | `web/src/types.ts` (`WORKER_STATUSES`), `web/src/components/types.ts` (`WORKER_STATUS_META`) |
| Two-step cancel | `web/src/components/SessionDetailStream.tsx`, `web/src/store.ts` (`CANCEL_CONFIRM_WINDOW_MS`) |
| CI | `.github/workflows/ci-release.yml`, `.github/workflows/sync-to-cnb.yml`, `.cnb.yml` |
