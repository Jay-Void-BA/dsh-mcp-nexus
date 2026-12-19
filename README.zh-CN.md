# dsh-mcp-nexus

[English](./README.md) | 简体中文

> **角色边界（请先读这一段）**
>
> **`dsh-mcp-nexus` 本身是高并发 Rust MCP 桥接网关与实时遥测可视化控制面，它不执行推理。** 真正执行推理、编码与工具调用干活的是底层并发隔离的多进程 **DeepSeek Harness Worker（`dsh --profile acp`）**。
>
> * **网关**（`dsh-mcp-nexus`，单个 Rust 二进制）负责：并发编排、MCP/JSON-RPC 协议桥接、独立 OS 进程组隔离与回收、SQLite WAL 状态持久化、事件补帧，以及内嵌的实时可视化控制台。
> * **Worker**（`dsh --profile acp`，每个会话一个独立进程组）负责：真正的 LLM 推理、代码读写、Shell/工具执行，以及 ACP 权限请求。
>
> 一句话：网关负责“调度与观测”，DSH Worker 负责“真正干活”。

---

## 目录

1. [项目简介、架构定位与核心特性](#1-项目简介架构定位与核心特性)
2. [安装与常驻部署指南](#2-安装与常驻部署指南)
3. [MCP 客户端接入配置](#3-mcp-客户端接入配置)
4. [全部 10 个 MCP 工具详细手册](#4-全部-10-个-mcp-工具详细手册)
5. [实时通信可视化控制台使用指南](#5-实时通信可视化控制台使用指南http1270013081)
6. [REST API 与 WebSocket 实时事件协议](#6-rest-api-与-websocket-实时事件协议)
7. [安全机制、故障排查与 CI/CD](#7-安全机制故障排查与-cicd)

---

## 1. 项目简介、架构定位与核心特性

### 1.1 这个项目是什么

`dsh-mcp-nexus` 只暴露一个 loopback MCP 端点：`POST /mcp/dsh`，使用 JSON-RPC 2.0（MCP 协议版本 `2024-11-05`）。一次调用会变成某个 DSH ACP Worker 上的一轮 turn。网关负责保存会话状态、执行有界 FIFO 并发闸门、通过按 `seq_id` 排序的 WebSocket 向浏览器推送事件，并把会话、批次、事件与审批决定持久化到 SQLite WAL。

它明确**不是**：

* 不是 LLM 服务或模型代理（`http://127.0.0.1:8787/v1` 只用于健康探测，网关不转发模型流量）；
* 不是公网服务（除 loopback 外拒绝绑定）；
* 不是 `dsh` CLI 的替代品（它负责监管 `dsh --profile acp`）。

### 1.2 架构 9A

**Rust `tokio`/`axum` 单二进制 + 独立 OS 进程组 `dsh --profile acp` Worker 池 + SQLite WAL + 内嵌 Web 控制台。**

```text
┌──────────────────────────────┐
│ Antigravity / MCP 客户端      │
│ (Streamable HTTP, JSON-RPC)  │
└──────────────┬───────────────┘
               │ POST /mcp/dsh            GET /  ·  GET /api/*  ·  WS /api/ws
               ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ dsh-mcp-nexus（单个 Rust 二进制，tokio + axum，仅 loopback）                  │
│                                                                             │
│  ┌──────────────────┐  ┌────────────────────┐  ┌─────────────────────────┐  │
│  │ MCP Router       │  │ WorkerPool         │  │ EventBus                │  │
│  │ 10 个工具         │─▶│ DynamicGate 1..32  │─▶│ seq_id 环形缓冲(10,000) │  │
│  │ JSON-RPC 批处理   │  │ FIFO + Graceful    │  │ broadcast (2,048)       │  │
│  │ SSE + keepalive  │  │ Drain、会话串行锁    │  │ WS 补帧 / gap 控制       │  │
│  └──────────────────┘  └─────────┬──────────┘  └───────────┬─────────────┘  │
│                                  │                         │                │
│  ┌──────────────────┐  ┌─────────▼──────────┐  ┌───────────▼─────────────┐  │
│  │ 安全层            │  │ SQLite WAL         │  │ Metrics + 进程 RSS/FD   │  │
│  │ Host/Origin/     │  │ sessions / batches │  │ 上游 p50/p95/429        │  │
│  │ Sec-Fetch-Site   │  │ events/permissions │  │ 1 Hz 采样环（300）       │  │
│  └──────────────────┘  └────────────────────┘  └─────────────────────────┘  │
│                                                                             │
│  Embedded Web Console（rust-embed 嵌入 web/dist）：无 CDN、无外部服务         │
└──────────────┬──────────────────────────────────────────────────────────────┘
               │ 每个会话一个独立进程组
               │ stdin/stdout JSON-RPC 行协议，stderr 内容不落日志
               ▼
   ┌───────────────────────┐   ┌───────────────────────┐        ┌───────────────────────┐
   │ dsh --profile acp    │   │ dsh --profile acp    │  ...   │ dsh --profile acp    │
   │ pgid = worker pid     │   │ pgid = worker pid     │        │ pgid = worker pid     │
   │ cwd = 会话工作目录      │   │ cwd = 会话工作目录      │        │ cwd = 会话工作目录      │
   │ 真正执行 LLM + 工具     │   │ 真正执行 LLM + 工具     │        │ 真正执行 LLM + 工具     │
   └───────────────────────┘   └───────────────────────┘        └───────────────────────┘
```

### 1.3 模块职责表

| 模块 | 职责 | 源码 |
|---|---|---|
| `src/main.rs` | CLI 解析、loopback 校验、overlay 准备、SQLite 打开、监听、优雅关闭 | `src/main.rs` |
| `src/config.rs` | 默认值与范围、`RuntimeConfig`、`cordis.patch.yml` 提取脱敏、`acp` profile overlay | `src/config.rs` |
| `src/mcp.rs` | JSON-RPC 2.0 路由、10 个 MCP 工具、JSON/SSE 响应、15s SSE keepalive | `src/mcp.rs` |
| `src/pool.rs` | Worker 池、`DynamicGate`、会话锁、批处理、审批、worktree、冲突检测、指标 | `src/pool.rs` |
| `src/acp.rs` | `dsh --profile acp` 拉起、进程组、JSON-RPC 握手/turn/取消、关闭升级信号 | `src/acp.rs` |
| `src/api.rs` | REST + WebSocket 路由、静态资源、补帧/gap 控制 | `src/api.rs` |
| `src/security.rs` | loopback 绑定校验与 Host/Origin/Sec-Fetch-Site 中间件 | `src/security.rs` |
| `src/events.rs` | 单调递增 `seq_id`、10,000 条环形缓冲、广播、replay API | `src/events.rs` |
| `src/storage.rs` | SQLite WAL 表结构、会话/批次写入、事件查询、审批记录、保留策略 | `src/storage.rs` |
| `src/metrics.rs` | 上游探测（5s）、p50/p95/429/错误率、RSS/FD 采集 | `src/metrics.rs` |
| `src/models.rs` | REST、WS、存储共享的线协议模型 | `src/models.rs` |
| `web/src/` | 内嵌 React 控制台（健康条、拓扑、详情流、审批、历史回放） | `web/src/` |

### 1.4 为什么重写并替代旧 `dsh-mcp-expose`

旧 `dsh-mcp-expose` 的入口在 overlay 中会被明确过滤掉（`src/config.rs` 中，`name` 含 `dsh-mcp-expose` / `mcp-expose` 的条目被排除）。本次重写针对七项高并发工程缺陷；下表每一行都在本仓库有真实实现，“证据”列即核验锚点。

| # | 高并发失效模式 | 本仓库的根治方式 | 源码证据 |
|---|---|---|---|
| 1 | Worker 僵尸/孤儿进程；turn 崩溃后孙进程继续存活 | 每个 Worker 以 `process_group(0)` + `kill_on_drop(true)` 拉起。关闭时先发 ACP `session/close`、关闭 stdin，等待 250ms；再向**整个进程组**发 `SIGTERM`（`kill(-pid)`），等 5.5s；最后 `SIGKILL` 整个进程组；直接子进程退出后还会再扫一次组。 | `src/acp.rs:353-355`、`709-803`、`1324-1330` |
| 2 | 同一会话两轮并发；冷恢复风暴重复拉起 Worker | 每个会话一把 `tokio::sync::Mutex` 串行化；`spawn_inflight` 以会话为单位做 single-flight（watch 通道），并发恢复者等待同一次拉起；排队 ticket 在等待 future 被丢弃时自动释放。持久化会话可用 `session/load` 冷恢复，失败回退 `session/new`。 | `src/pool.rs:784-802`、`2404-2410`、`3030-3241`；`src/acp.rs:436-494` |
| 3 | 并发无上限，或批处理被串行化 | `DynamicGate` 强制 `1..=32`，FIFO ticket 队列，链式唤醒、可取消、运行时可改目标。拉起带 `0..=100ms` 抖动，避免惊群；空闲 Worker 按 TTL（600s）和 live 上限（16）回收。 | `src/pool.rs:276-414`、`3187-3202`、`2885-2943` |
| 4 | 单轮 turn 永久挂起并占住槽位 | 默认单轮超时 `2,400,000ms`（40 分钟），默认 `max_timeout_ms` 为 `3,600,000ms`（60 分钟），硬上限 `7,200,000ms`（120 分钟）；每次调用的 `timeout_ms` 会被夹到 `1..=max_timeout_ms`。对 SSE 客户端，同步 MCP 调用运行期间每 15s 发 keepalive；WebSocket 也是 15s ping。 | `src/config.rs:16-20`、`src/pool.rs:1477-1481`、`src/mcp.rs:794-798`、`src/api.rs:399-409` |
| 5 | 重启即丢状态，客户端无法续传 | SQLite WAL 持久化 sessions、batches、events、permissions。启动时用 `MAX(seq_id)` 恢复事件序号；内存环形缓冲 10,000 条；客户端用 `last_event_id` 补帧，超出范围返回 `gap_exceeded` 而不是静默丢失。 | `src/storage.rs:20-75`、`179-191`；`src/events.rs:56-76`、`134-184` |
| 6 | 缺少非阻塞批量编排 | `dsh_spawn_batch` 在入队前校验整批、分配全新 session id、持久化 `BatchSummary` 后立即返回；`dsh_poll` 做增量收集，`dsh_wait_any` 阻塞到任一目标“终态**或**等待审批”。 | `src/mcp.rs:196-232`、`583-633`；`src/pool.rs:835-1111` |
| 7 | 可视化依赖独立服务/CDN，或泄露凭据 | 控制台用 `rust-embed` 嵌入 `web/dist`，由 `/` 直接提供；运行期不需要 CDN、外部数据库或独立 Web 服务。`cordis.patch.yml` overlay 会脱敏（去秘密、保留环境变量引用），临时文件在所有 Worker 退出后删除；错误消息会清洗 token 前缀、Bearer、URL 凭据和 `key=value` 秘密。 | `src/api.rs:29-31`、`576-599`；`src/config.rs:222-329`、`536-761`；`src/pool.rs:3632-3674` |

### 1.5 超时与心跳（精确值）

| 常量 | 值 | 含义 |
|---|---:|---|
| `DEFAULT_TIMEOUT_MS` | `2_400_000` ms | 默认单轮超时 = **40 分钟** |
| `MAX_TIMEOUT_MS` | `3_600_000` ms | `--max-timeout-ms` 的默认值 = **60 分钟** |
| `HARD_MAX_TIMEOUT_MS` | `7_200_000` ms | `--max-timeout-ms` 可接受的绝对上限 = **120 分钟** |
| `MIN_TIMEOUT_MS` | `1_000` ms | 仅作为 `--max-timeout-ms` 的下限；单轮 `timeout_ms` 夹到 `1..=max_timeout_ms` |
| `DEFAULT_SSE_KEEPALIVE_SECS` | `15` s | `POST /mcp/dsh` 的 SSE `keepalive` 间隔 |
| WebSocket ping | `15` s | `/api/ws` 服务端 `Message::Ping` 间隔 |
| `ACP_INITIALIZE_TIMEOUT` | `30` s | ACP `initialize` / `session/load` / `session/new` 超时 |
| `GRACEFUL_SIGTERM_WAIT_MS` | `5_500` ms | SIGTERM 后等待 SIGKILL 的宽限 |
| 自然关闭等待 | `250` ms | `session/close` + 关 stdin 后等待协作退出 |

单轮超时按 `request.timeout_ms.unwrap_or(default_timeout_ms).clamp(1, max_timeout_ms)` 解析。`--max-timeout-ms` 可以上调到 7,200,000；超出范围会先被夹取再校验。

### 1.6 并发模型

* 默认最大并发：**8**（`DEFAULT_MAX_CONCURRENCY`）。
* 运行时可在 **1–32** 之间调节：`PATCH /api/config/concurrency`、控制台步进器，或 `PATCH /api/config`。
* 队列：FIFO ticket 顺序（`VecDeque<u64>`）；排队中的请求可取消，ticket 会被移除。
* 调低上限**不会杀正在运行的 Worker**，而是进入 **Graceful Drain**：`running > max_concurrency`、`draining = true`、`draining_excess = running - max_concurrency`；在 `running < max_concurrency` 之前不再发放新许可。
* `max_live_workers` 默认 16，并会被规范化为不小于 `max_concurrency`。空闲 Worker 超过 `idle_ttl_secs`（默认 600s）或 live 数量超限时，按最久空闲优先回收。
* 拉起抖动默认 100ms（`0..=100`）。

### 1.7 零外部依赖的实时可视化控制面

`rust-embed` 把 `web/dist` 嵌入二进制。浏览器从同源加载 React 与全部资源；没有 CDN、没有外部图表库、没有独立 Web 服务器。运行期只需要：二进制、`PATH` 上的 `dsh`、一个可写的 SQLite 路径。Node/pnpm 只是 CI 构建期依赖。

### 1.8 源码默认值总表

| 配置 | 默认值 | 来源 |
|---|---|---|
| 端口 | `3081` | `DEFAULT_PORT` |
| 绑定地址 | `127.0.0.1` | `CliArgs::host` |
| 最大并发 | `8` | `DEFAULT_MAX_CONCURRENCY` |
| 默认单轮超时 | `2,400,000 ms` | `DEFAULT_TIMEOUT_MS` |
| 最大超时 | `3,600,000 ms` | `MAX_TIMEOUT_MS` |
| 拉起抖动 | `100 ms` | `DEFAULT_SPAWN_JITTER_MS` |
| 空闲 TTL | `600 s` | `DEFAULT_IDLE_TTL_SECS` |
| 最大 live Worker | `16` | `DEFAULT_MAX_LIVE_WORKERS` |
| SQLite 路径 | `$HOME/.dsh/nexus/nexus.db` | `default_db_path()` |
| Cordis patch | `$HOME/.dsh/profiles/web/cordis.patch.yml` | `default_cordis_patch_path()` |
| 上游 URL | `http://127.0.0.1:8787/v1` | `DEFAULT_UPSTREAM_URL` |
| DSH 二进制 | `dsh` | `DEFAULT_DSH_BIN` |
| SQLite 最大体积 | `256 MB` | `DEFAULT_SQLITE_MAX_MB` |
| SQLite 保留天数 | `14 days` | `DEFAULT_SQLITE_RETENTION_DAYS` |
| 事件环容量 | `10,000` | `DEFAULT_RING_CAPACITY` |
| 广播缓冲 | `2,048` | `BROADCAST_CAPACITY` |

---

## 2. 安装与常驻部署指南

### 2.1 前置依赖

* macOS Apple Silicon（CI 目标为 `macos-15` ARM64）。
* 已安装 `dsh` CLI，且能够运行 `dsh --profile acp`。
* 本地 loopback 上有一个 OpenAI 兼容上游 `http://127.0.0.1:8787/v1`（仅用于健康探测；网关不代理模型流量）。
* 运行发布二进制不需要 Rust 工具链；运行期不需要 Node.js。

```bash
command -v dsh
dsh --help          # 确认同一环境下 CLI 可调用
```

### 2.2 下载并校验 macOS ARM64 二进制

首选来源：仓库的 **GitHub Releases** 页面。每个 `v*` tag 会发布两个资产：

* `dsh-mcp-nexus-darwin-arm64`
* `SHA256SUMS`

GitHub Actions 也会把同样两个文件作为名为 `dsh-mcp-nexus-darwin-arm64` 的 artifact 上传（Actions → `Build and release (macOS 15 / ARM64)` job → Artifacts），因此无需本地编译也能拿到构建产物。

```bash
# 把 YOUR_GITHUB_OWNER 替换为仓库所属的 GitHub 账号/组织。
curl -fL -O https://github.com/YOUR_GITHUB_OWNER/dsh-mcp-nexus/releases/latest/download/dsh-mcp-nexus-darwin-arm64
curl -fL -O https://github.com/YOUR_GITHUB_OWNER/dsh-mcp-nexus/releases/latest/download/SHA256SUMS

shasum -a 256 -c SHA256SUMS
# 期望：dsh-mcp-nexus-darwin-arm64: OK

chmod +x dsh-mcp-nexus-darwin-arm64
xattr -d com.apple.quarantine dsh-mcp-nexus-darwin-arm64 2>/dev/null || true

file dsh-mcp-nexus-darwin-arm64
# 期望：Mach-O 64-bit executable arm64

./dsh-mcp-nexus-darwin-arm64 --version
```

如果 `shasum` 报 `FAILED`，删除文件重新下载，不要绕过校验。

### 2.3 `cordis.patch.yml` 自动提取、脱敏与 `acp` profile overlay

启动时，除非 `--patch-file` 指向别处，网关会查找：

```text
$HOME/.dsh/profiles/web/cordis.patch.yml
```

行为严格按 `src/config.rs` 实现：

1. **文件不存在 / 不可读 / YAML 非法** → overlay 静默禁用（不可读/非法会打 warning），启动继续。
2. **顶层 sequence**（`- id: ...` 形式）：
   * 只保留 `id` 为 `acp`、`agent-default-model`、`llm` 或以 `llm-` 开头的条目。
   * 丢弃 `name` 含 `dsh-mcp-expose`、`mcp-expose`、`client-ui` 的条目，以及 `id` 以 `ui-`、`web-` 开头的条目。
   * 递归脱敏敏感字段（见下）。
   * 从 `agent-default-model` 条目的 `config` 中提取 `provider` / `model`。
   * 把这些值注入 `acp` 条目的 `config`（条目或 config 不存在则创建），因为 ACP profile 会独立锁定自己的 provider/model 路由，不 patch 它就仍走内置路由。
   * 如果过滤后没有任何条目且也没提取到 provider/model，overlay 禁用。
3. **扁平 mapping**（旧格式）：提取 `default_provider` / `default_model`（以及嵌套 provider/model 形式），其余全部脱敏，只写这两个净化后的键。
4. **脱敏**：删除所有小写键名包含以下片段的字段：
   `key`、`token`、`secret`、`password`、`auth`、`credential`、`cookie`、`private`。
   **例外**：`apiKeyEnv` 与 `api_key_env` 会保留（归一化为 `apikeyenv`），因为它们是环境变量**名字**，不是秘密。
   `baseURL`、`models`、`provider`、`model` 等非敏感字段保留。
5. 净化后的 overlay 以原子写方式写到同目录：

   ```text
   <profile-dir>/.dsh-nexus-overlay-<uuid>.yml
   ```

   并在每次拉起 Worker 时作为参数传入：

   ```text
   dsh --profile acp --patch <overlay-path>
   ```

6. 进程退出时，在 `pool.shutdown_all()` 排空所有 Worker **之后**删除该 overlay 文件。

也可以显式指定 patch 文件：

```bash
./dsh-mcp-nexus-darwin-arm64 --patch-file /absolute/path/to/cordis.patch.yml
# 或：DSH_NEXUS_PATCH_FILE=/absolute/path/to/cordis.patch.yml
```

overlay 本身不需要包含明文凭据；`apiKeyEnv` 引用会在脱敏后保留。

以下 Worker 拉起控制项**不是** CLI flag：

| 环境变量 | 作用 | 源码 |
|---|---|---|
| `DSH_EXTRA_ARGS` | 按空白切分后追加到每次 `dsh --profile acp` 调用 | `src/acp.rs:343-347` |
| `DSH_NEXUS_WORKTREE_CLEANUP` | `1` / `true` / `yes` / `cleanup` / `remove` 时，在 turn 结束后自动执行 `git worktree remove --force`；其他值或未设置则保留 worktree | `src/pool.rs:3405-3423`、`3900-3908` |
| `RUST_LOG` | `tracing` 过滤级别，默认 `info` | `src/main.rs:54-58` |

### 2.4 直接运行

```bash
./dsh-mcp-nexus-darwin-arm64 \
  --host 127.0.0.1 \
  --port 3081 \
  --max-concurrency 8 \
  --default-timeout-ms 2400000 \
  --max-timeout-ms 3600000
```

预期日志：

```text
INFO dsh_mcp_nexus: sanitized cordis overlay prepared ...
INFO dsh_mcp_nexus: dsh-mcp-nexus gateway listening bind_addr=127.0.0.1:3081 db_path=/Users/you/.dsh/nexus/nexus.db max_concurrency=8 default_provider=... default_model=...
```

打开 <http://127.0.0.1:3081/>。`Ctrl-C` / `SIGTERM` 会触发优雅排空：取消运行中的会话，按进程组关闭 Worker，然后退出。

### 2.5 完整 CLI 参数与环境变量对照表

下表逐项对应 `src/config.rs` 的 `CliArgs`。flag 为 kebab-case；只有列出的环境变量会被读取。

| CLI 参数 | 环境变量 | 默认值 | 范围/说明 |
|---|---|---|---|
| `--host <HOST>` | `DSH_NEXUS_HOST` | `127.0.0.1` | 仅允许 `127.0.0.1`、`::1`、`localhost`（大小写不敏感）。`localhost` 绑定 IPv4 loopback。其他值启动即报错。 |
| `--port <PORT>` | `DSH_NEXUS_PORT` | `3081` | `u16`；类型上允许 `0`，建议使用明确端口。 |
| `--max-concurrency <N>` | `DSH_MAX_CONCURRENCY` | `8` | 先规范化到 `1..=32`，再校验。 |
| `--default-timeout-ms <MS>` | `DSH_DEFAULT_TIMEOUT_MS` | `2400000` | 规范化后必须位于 `1..=max_timeout_ms`；`0` 或过大值会变成 `max_timeout_ms`。 |
| `--max-timeout-ms <MS>` | `DSH_MAX_TIMEOUT_MS` | `3600000` | `1000..=7200000`；超出会被夹取。 |
| `--spawn-jitter-ms <MS>` | `DSH_SPAWN_JITTER_MS` | `100` | 每次拉起 Worker 前随机延迟 `0..=value`。 |
| `--idle-ttl-secs <SECS>` | `DSH_IDLE_TTL_SECS` | `600` | 规范化后最小 1。 |
| `--max-live-workers <N>` | `DSH_MAX_LIVE_WORKERS` | `16` | 规范化为不小于 `max_concurrency`；最小 1。 |
| `--db-path <PATH>` | `DSH_NEXUS_DB` | `$HOME/.dsh/nexus/nexus.db` | 自动创建父目录。 |
| `--patch-file <PATH>` | `DSH_NEXUS_PATCH_FILE` | `$HOME/.dsh/profiles/web/cordis.patch.yml` | 文件不存在则禁用 overlay。 |
| `--upstream-url <URL>` | `DSH_UPSTREAM_URL` | `http://127.0.0.1:8787/v1` | 每 5s 探测；运行时 patch 时不能为空。 |
| `--dsh-bin <PATH>` | `DSH_BIN` | `dsh` | 非绝对路径时通过 `PATH` 解析。 |
| `--sqlite-max-mb <MB>` | — | `256` | 最小 1；数据库体积触发阈值。 |
| `--sqlite-retention-days <DAYS>` | — | `14` | 最小 1；每 300s 清理超过保留期的事件与终态会话。 |

需要留意的规范化/校验行为：

* `max_concurrency`、`max_timeout_ms` 在 `validate()` 之前就会**夹取**，所以越界值是“被修正”而不是“被拒绝”。
* `max_live_workers` 会被抬到至少 `max_concurrency`。
* `--sqlite-max-mb`、`--sqlite-retention-days` **没有**环境变量，不要臆造。
* 除 cordis overlay 外没有配置文件；运行时 `PATCH /api/config` 的修改**只在内存中**，重启即丢失。
* 如果 `HOME` 未设置或为空，默认 DB 路径回退为相对路径 `.dsh/nexus/nexus.db`，默认 cordis patch 路径会被禁用（没有可拼接的家目录）。

### 2.6 macOS LaunchAgent 常驻配置

创建日志目录，把二进制安装到稳定位置（示例用 `~/bin`）：

```bash
mkdir -p "$HOME/bin" "$HOME/Library/Logs/dsh-mcp-nexus"
install -m 0755 dsh-mcp-nexus-darwin-arm64 "$HOME/bin/dsh-mcp-nexus"
```

创建 `~/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist`（把 `/Users/YOU` 换成真实家目录；launchd **不会**展开 `~` 或 `$HOME`）：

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
        <!-- launchd 的 PATH 很精简，必须包含 dsh 所在目录。 -->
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

校验、加载与日常操作：

```bash
plutil -lint "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"

# 加载（现代 launchctl，使用当前登录用户的 GUI domain）
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"

# 立即启动 / 重启
launchctl kickstart -k gui/$(id -u)/com.jayvoid.dsh-mcp-nexus

# 查看状态
launchctl print gui/$(id -u)/com.jayvoid.dsh-mcp-nexus | head -40

# 查看日志
tail -f "$HOME/Library/Logs/dsh-mcp-nexus/out.log" "$HOME/Library/Logs/dsh-mcp-nexus/err.log"

# 停止并卸载
launchctl bootout gui/$(id -u)/com.jayvoid.dsh-mcp-nexus

# 之前被 disable 过时重新启用
launchctl enable gui/$(id -u)/com.jayvoid.dsh-mcp-nexus
```

注意：

* `KeepAlive=true` 会在网关退出后自动重启。如果 `PATH` 里找不到 `dsh`，服务会反复重启，先查 `err.log`。
* 改 plist 参数后必须 `bootout` + `bootstrap`；只执行 `kickstart -k` 不会重新读取 plist。
* 默认 SQLite 目录 `$HOME/.dsh/nexus/` 会自动创建。

---

## 3. MCP 客户端接入配置

### 3.1 Antigravity 全局配置

全局文件：`~/.gemini/config/mcp_config.json`（不存在则创建）。项目级替代：工作区根目录的 `.agents/mcp_config.json`。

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

`timeoutSeconds: 2700`（45 分钟）为 40 分钟默认单轮加上排队与连接开销留出余量。它是客户端预算；服务端仍会执行自己的 `timeout_ms`。

或用 CLI 注册：

```bash
agy mcp add --type http dsh-mcp-nexus http://127.0.0.1:3081/mcp/dsh
```

如果客户端支持自定义 header，普通 JSON 响应发 `Accept: application/json`，SSE 发 `Accept: text/event-stream`（两者都列时 SSE 优先），并带 `Content-Type: application/json`。不需要 API key 或 Bearer token；服务端只信任通过 Host/Origin 校验的 loopback 对端。

### 3.2 其他支持 Streamable HTTP 的 MCP 客户端

* 端点：`POST http://127.0.0.1:3081/mcp/dsh`
* 协议：JSON-RPC 2.0；MCP `2024-11-05`。
* 支持单个请求对象**或** JSON-RPC 批处理数组。**SSE 只适用于单个请求对象**；批处理数组始终返回 JSON（若全部是通知则 `202`），即使 `Accept` 包含 `text/event-stream`。
* 单个请求：`Accept: application/json` → 一条 JSON 响应；`Accept: text/event-stream` → SSE 响应：一条 `event: message` 携带 JSON-RPC 响应，turn 运行期间每 15s 一条 `: keepalive` 注释。若 header 同时列出两种媒体类型，**SSE 优先**，因为服务端检查 `text/event-stream` 子串。
* `DELETE /mcp/dsh` → `204 No Content`（无状态传输拆除）。
* 通知（无 `id`）→ 未请求 SSE 时 `202 Accepted` 且无 body；若带 `Accept: text/event-stream`，当前服务端会发出一条 `data` 为 `null` 的 SSE `event: message` 帧。
* 空批处理数组 → JSON-RPC `-32600 Invalid Request` 数组。
* 非法 JSON → `-32700 Parse error` 数组（HTTP 200）。

### 3.3 用 `curl` 做连通性验证

初始化：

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

预期结构：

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

列出工具：

```bash
curl -sS http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

调用 `dsh_status`：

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

MCP 工具结果把一段 JSON **字符串**放在 `content[0].text`：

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

SSE 流式示例（注意 `-N` 与 `Accept` 头）：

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
      "arguments": { "prompt": "用 5 条要点总结仓库结构。" }
    }
  }'
```

预期：

```text
event: message
data: {"jsonrpc":"2.0","id":4,"result":{"content":[{"type":"text","text":"{...}"}],"isError":false}}

: keepalive
```

当 SSE 流被断开时，`SseStream::drop` 会中止任务，`src/mcp.rs` 的 `CancelOnDropGuard` 随即向正在运行的 ACP prompt 发出取消信号。普通 JSON 请求的 guard 会持有到响应完成。

---

## 4. 全部 10 个 MCP 工具详细手册

### 4.1 约定

* 所有工具都通过 `tools/call` 调用，参数放在 `params.name` 与 `params.arguments`。
* 成功结果：`{ "content": [{ "type": "text", "text": "<JSON 字符串>" }], "isError": false }`。
* 工具级失败：`{ "content": [{ "type": "text", "text": "<消息>" }], "isError": true, "tool": "<name>" }`。这**不是** JSON-RPC 错误；外层调用本身成功。
* 缺少/非法必填参数会得到 `isError: true`，例如 `missing or invalid required argument: prompt`。
* `integer` 参数按 JSON 数字解析；服务端用 `as_u64` 读取，负数或小数会被当作“未提供”。
* 10 个工具都登记在 `ALL_TOOL_NAMES`；`dsh_status.tool_count` 为 `10`。

### 4.2 `dsh_run` — 同步单轮执行

描述：*Run a synchronous DSH worker turn against the ACP pool and return its output.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `prompt` | string | **是** | — | trim 后不能为空。 |
| `session_id` | string | 否 | 新 `dsh_<uuid>` | 已存在则恢复会话，否则新建。 |
| `cwd` | string | 否 | 网关进程当前目录 | 会 canonicalize；必须存在且是目录。 |
| `provider` | string | 否 | 配置的默认值 | 本轮覆盖默认 provider。 |
| `model` | string | 否 | 配置的默认值 | 本轮覆盖默认 model。 |
| `timeout_ms` | integer | 否 | `2400000` | 使用运行时 `default_timeout_ms`，再夹到 `1..=max_timeout_ms`（默认 max `3600000`）。 |
| `worktree` | boolean | 否 | `false` | 当 `cwd` 位于 git 仓库内时，在隔离 worktree 中运行。 |

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "tools/call",
  "params": {
    "name": "dsh_run",
    "arguments": {
      "prompt": "读取 src/mcp.rs，列出 10 个工具名。",
      "cwd": "/Users/you/project",
      "model": "baoma",
      "timeout_ms": 600000,
      "worktree": false
    }
  }
}
```

响应 `text`（解析后）结构：

```json
{
  "session_id": "dsh_...",
  "turn_id": "uuid",
  "batch_id": null,
  "status": "completed",
  "output": "最终助手文本",
  "stop_reason": "end_turn",
  "exit_reason": "end_turn",
  "error": null,
  "duration_ms": 12345,
  "usage": { "context_tokens": 1234, "context_limit": 128000, "output_tokens": 456 },
  "worktree_path": null,
  "worktree_branch": null
}
```

`status` 是八种 Worker 状态之一；一轮 turn 最终为 `completed`、`error` 或 `cancelled`。`exit_reason` 通常是 ACP stop reason，或 `completed`、`timeout`、`acp_error`、`worker_error`、`cancelled`、`cancelled_while_queued`、`cancelled_before_start`。

### 4.3 `dsh_sessions` — 列出最近会话

描述：*List recent sessions from the SQLite store with optional filtering.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `limit` | integer | 否 | `50` | 存储层夹到 `1..=200`。 |
| `status` | string | 否 | — | 单状态过滤；逗号分隔时取第一个可识别 token。 |
| `q` | string | 否 | — | 搜索 session id、prompt preview、last summary、cwd 与事件搜索文本。 |
| `cwd` | string | 否 | — | 对存储的 cwd 做前缀匹配。 |

可识别状态 token：`idle`、`queued`、`thinking`、`tool_running`、`awaiting_approval`、`completed`、`error`、`cancelled`。

请求：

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

响应：

```json
{
  "items": [ { "session_id": "dsh_...", "status": "completed", "cwd": "/Users/you/project", "...": "..." } ],
  "next_cursor": null
}
```

`items` 是完整的 `SessionSummary` 对象；`next_cursor` 仅在还有更多行时非空。

### 4.4 `dsh_history` — 持久化事件历史

描述：*Fetch persisted event history for a session.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `session_id` | string | **是** | — | 要读取的会话。 |
| `limit` | integer | 否 | `200` | 直接透传；`0` 返回空。 |
| `max_text_chars` | integer | 否 | — | 按 Unicode 字符截断 `payload.text`。 |

请求：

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

响应：

```json
{ "session_id": "dsh_...", "events": [ { "seq_id": 42, "ts_ms": 1730000000000, "type": "session_update", "payload": { "kind": "agent_message_chunk", "...": "..." } } ] }
```

没有 `after_seq` 游标时，存储层返回**最新**窗口，并按 `seq_id` 升序返回。

### 4.5 `dsh_tools` — 工具元数据

描述：*Return metadata for every tool exposed by this MCP server.*

参数：无（`{}`）。

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 13,
  "method": "tools/call",
  "params": { "name": "dsh_tools", "arguments": {} }
}
```

响应：

```json
{ "tools": [ { "name": "dsh_run", "description": "...", "inputSchema": { "type": "object", "properties": {}, "required": [] } } ], "count": 10 }
```

### 4.6 `dsh_models` — 配置默认值

描述：*Return the configured default provider, model and runtime configuration.*

参数：无。

响应：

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

### 4.7 `dsh_cancel` — 取消运行中或排队中的会话

描述：*Cancel a running or queued session.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `session_id` | string | **是** | — | 目标会话。 |
| `reason` | string | 否 | `cancelled` | trim 后保存，并在可用时作为取消/退出原因。 |

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 14,
  "method": "tools/call",
  "params": { "name": "dsh_cancel", "arguments": { "session_id": "dsh_...", "reason": "user_abort" } }
}
```

响应：

```json
{ "session_id": "dsh_...", "status": "cancelling" }
```

如果会话不存在或已是终态，响应为 `{"session_id":"...","status":"cancelled"}`。取消是协作式的：池发送 `session/cancel`，让待审批项过期，并在 ACP 确认后把会话标为 `cancelled`。

### 4.8 `dsh_status` — 网关状态

描述：*Return gateway status, capabilities and concurrency configuration.*

参数：无。

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 15,
  "method": "tools/call",
  "params": { "name": "dsh_status", "arguments": {} }
}
```

响应（解析后的 `text`）：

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

### 4.9 `dsh_spawn_batch` — 非阻塞批量拉起

描述：*Spawn a non-blocking batch of worker tasks and return immediately.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `tasks` | array<object> | **是** | — | 至少一个任务；每项镜像 `dsh_run` 参数。 |
| `batch_id` | string | 否 | `batch_<uuid>` | 不能与当前进程内存中的批次重复；重启后不会回查 SQLite 中的历史批次。 |

每个任务接受 `prompt`（必填）、`session_id`（会被覆盖：批处理总是分配新的 `dsh_<uuid>`）、`cwd`、`provider`、`model`、`timeout_ms`、`worktree`。整批会在创建任何排队 ticket **之前**完成校验；一个任务非法则整批拒绝。

请求：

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
        { "prompt": "审计 src/api.rs 是否缺少端点。", "cwd": "/Users/you/project", "worktree": true },
        { "prompt": "审计 src/security.rs 是否有 header 绕过。", "cwd": "/Users/you/project", "worktree": true },
        { "prompt": "审计 src/storage.rs 是否有保留策略缺陷。", "cwd": "/Users/you/project", "worktree": true }
      ]
    }
  }
}
```

响应：

```json
{ "batch_id": "triage-2026-01", "session_ids": ["dsh_a...", "dsh_b...", "dsh_c..."], "total": 3 }
```

调用立即返回；Worker 按 FIFO 排在闸门后。

### 4.10 `dsh_poll` — 非阻塞增量收集

描述：*Poll batch or session state without blocking.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `batch_id` | string | 否 | — | 未显式给 session ids 时，展开为该批次全部会话。 |
| `session_ids` | array<string> | 否 | — | 显式目标；优先级高于 `batch_id`。 |

两者都不给时，服务端返回**全部**内存会话（按 `updated_at_ms` 从新到旧），以及相关批次与待审批项。

请求：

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

响应：

```json
{
  "sessions": [ { "session_id": "dsh_a...", "status": "completed", "last_summary": "...", "...": "..." } ],
  "batches": [ { "batch_id": "triage-2026-01", "total": 3, "completed": 1, "running": 2, "queued": 0, "awaiting_approval": 0, "failed": 0, "cancelled": 0, "...": "..." } ],
  "pending_approvals": []
}
```

匹配的 `BatchSummary` 上的 `polling: true` 只在 poll 调用期间为 true。

### 4.11 `dsh_wait_any` — 阻塞到任一目标就绪

描述：*Wait until at least one target session reaches a terminal state.*

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `batch_id` | string | 否* | — | 若提供则必须存在，否则 `NotFound`。 |
| `session_ids` | array<string> | 否* | — | 显式目标优先。 |
| `timeout_ms` | integer | 否 | `2400000` | MCP 层默认使用 `DEFAULT_TIMEOUT_MS` 常量（不是运行时 `default_timeout_ms`），再夹到 `1..=max_timeout_ms`。 |

\* 运行时至少需要 `batch_id` 或 `session_ids` 之一；否则返回 `isError`，消息为 `wait_any requires batch_id or session_ids`。

“就绪”指会话为 `completed`、`error`、`cancelled`，**或** `awaiting-approval`（方便调用方去处理审批）。`timed_out: true` 表示到期且 `ready` 为空。

请求：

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

响应：

```json
{
  "batch_id": "triage-2026-01",
  "timed_out": false,
  "ready": [ { "session_id": "dsh_a...", "status": "completed", "exit_reason": "end_turn", "...": "..." } ],
  "sessions": [ "..." ],
  "batches": [ "..." ]
}
```

`ready` 是子集；`sessions` 是全部目标当前快照。

### 4.12 端到端并发编排实战

目标：并发拉起 N 路任务，增量收集结果，处理审批，汇总。

**第 1 步 — 拉起。** 给每个任务划分不重叠的范围以减少合并冲突；当 cwd 是 git 仓库时，`worktree: true` 为每个任务隔离写入。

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
        { "prompt": "审计 src/mcp.rs 的工具 Schema；报告不一致。", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "审计 src/api.rs 的 REST 路由；报告缺失校验。", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "审计 src/config.rs 的脱敏；报告泄露字段。", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true },
        { "prompt": "审计 CI 工作流；报告非 hermetic 步骤。", "cwd": "/Users/you/dsh-mcp-nexus", "worktree": true }
      ]
    }
  }
}
```

**第 2 步 — 等第一个就绪目标。**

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

如果 `ready[0].status` 是 `awaiting-approval`，先用 `dsh_poll` 查看 `pending_approvals`，再通过 §6 的 REST 端点处理（MCP 没有审批工具）：

```bash
curl -sS -X POST http://127.0.0.1:3081/api/approvals/perm_abc/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"allow_once","client_action_id":"release-audit-42-allow-1"}'
```

**第 3 步 — 增量轮询。**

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

重复 `dsh_wait_any` → `dsh_poll`，直到 `batches[0].completed + failed + cancelled === total`。每个完成会话的 `last_summary` 是最终答案尾部预览，并带 token 用量；用 `dsh_history` 按 `session_id` 取完整事件。

**第 4 步 — 取消剩余任务**（可选，预算到期时）：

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

或通过 `POST /api/batches/release-audit-42/cancel` 取消整批。

**第 5 步 — 汇总。** 合并四份 `last_summary` / `dsh_history` 输出，去重后发现，输出报告。

### 4.13 Git Worktree 隔离与同一 `cwd` 并发写冲突防护

`worktree: true` 的真实工作方式（`src/pool.rs:3287-3363`）：

1. 在请求的 cwd 执行 `git rev-parse --show-toplevel`。
   * 不是 git 仓库 / git 不可用 → `Ok(None)`：本轮仍在原 cwd 运行，**没有**隔离。
2. 生成分支 `dsh-nexus/<uuid 前 8 位 hex>`。
3. 基目录 `std::env::temp_dir()/dsh-nexus-worktrees`，worktree 路径 `.../<8hex>`。
4. 在仓库根执行 `git worktree add -b <branch> <path> HEAD`。
5. Worker 的 cwd 切到该 worktree；`worktree_path` 与 `worktree_branch` 写入会话，并随 `RunTaskResult` 返回。
6. `worktree: true` 时**每轮 turn 都新建** worktree，不跨轮复用。

清理是**选择性开启**：

* 默认：turn 结束后 worktree 保留在磁盘上（便于检查），因为 `worktree_cleanup_enabled()` 默认返回 `false`。
* 设置 `DSH_NEXUS_WORKTREE_CLEANUP=1`（或 `true`/`yes`/`cleanup`/`remove`）后，网关会在完成、取消、超时或出错后执行 `git worktree remove --force <path>`。
* 手动清理：

  ```bash
  git -C /Users/you/project worktree list
  git -C /Users/you/project worktree remove --force /var/folders/.../dsh-nexus-worktrees/<8hex>
  git -C /Users/you/project branch -D dsh-nexus/<8hex>
  ```

同一 `cwd` 的警告：两个 Worker 在**没有** `worktree: true` 的同一目录里可能互相覆盖文件。网关会把它们识别为 `workspace_conflict`（`shared` 或 `write_risk`），并在 UI/`GET /api/snapshot` 中显示，但**不会阻断写入**。推荐：

* 每个任务一个独立 cwd；或
* 所有写入型任务都开 `worktree: true`；或
* 必须共享 cwd 的任务使用只读 prompt。

---

## 5. 实时通信可视化控制台使用指南（`http://127.0.0.1:3081/`）

控制台嵌入在二进制中，由 `/` 提供。默认进入 **Live Operations**。

> **中/英双语界面状态：** 目标中的 `zh-CN` / `en` 切换器（`EN | 中`）已在 `docs/UI_UX_I18N_SPEC.md` 中定义，但**本版本的 `web/src` 尚未实现**；当前交付界面以英文为主并带中文标注。两份 README 本身完全中英双语。

> **内嵌资源说明：** 发布二进制和 CI 构建会先执行 `pnpm run build` 再 `cargo build`，因此 `web/dist` 中是真正的控制台。当前源码树里签入的 `web/dist/index.html` 是**占位页**，会显示 “Waiting for frontend build”；如果从源码构建但跳过了 Web 构建，看到的就是占位页而不是控制台。完整 UI 请使用 Release/CI 产物。

**语言说明（已对照 `web/src` 核验）：** 当前版本的控制台界面以**英文标签为主，并在拓扑条中硬编码了少量中文标注**（`Antigravity 主代理`、`信号量 / 等待队列`、`并发 DSH Workers`）。`web/src` 中**没有 i18n 文案目录，也没有运行时语言切换开关**（无 `i18n`/`locale` 模块；`<html lang="en">`）。目标中的双语设计——`Locale = "zh-CN" | "en"`、`dsh_nexus_locale` localStorage 键、`EN | 中` 分段切换器、关系树主视图——已在 `docs/UI_UX_I18N_SPEC.md` 中定义，但该规格**尚未在交付的 `web/src` 中实现**（其检查清单仍未勾选，当前代码仍有 72px 拓扑条）。今天的中英双语体验由这一对文档提供；要实现完全本地化的控制台，需要按该规格改造 `web/`，本文不宣称它已经存在。

### 5.1 整体布局

四大核心视图是：**（1）** 64px 系统健康条；**（2）** 72px 流向拓扑条 + 虚拟化并发泳道矩阵；**（3）** 带两步内联 Cancel 的流式通信详情流；**（4）** 集中审批队列抽屉 + History & Replay。

| 区域 | 尺寸/位置 | 内容 |
|---|---|---|
| 顶栏 | 48px，通栏 | 品牌、Live/History 模式、审批数量、最大并发步进器、密度、专注模式、连接阶段 + `seq_id` 时效 |
| 系统健康条 | 64px 折叠 / 180px 展开 | 池运行/排队/空闲/上限、Drain 徽标、RSS + FD、上游 URL/健康/p50/p95/429、最多 300 个 1Hz 采样画布图、冲突列表 |
| 流向拓扑条 | 72px | `Antigravity 主代理 → MCP Gateway（信号量 / 等待队列）→ 并发 DSH Workers`、吞吐、活跃批次/同步、槽位、队列 |
| 并发泳道矩阵 | 占满左侧剩余空间；comfortable 64px/泳道，compact 48px | 虚拟化 Worker 泳道、全部 8 种状态、批次分组头、冲突徽标、勾选列 |
| 流式详情 | 右栏，默认 60%（左侧 40%）；专注模式 70/30 | 选中会话头、token/上下文、2 步内联 Cancel、审批卡、约 60fps 事件流（每帧一次 rAF 刷新）、tail lock |
| 集中审批队列抽屉 | 右侧覆盖层 | 全局待审批 + 已过期、Allow/Reject once、Reject all、Inspect |
| History & Replay | 整宽模式 | 会话表（快照 + 实时 store）+ 只读回放流（事件从 SQLite WAL 加载）、筛选、jump-to-seq、JSONL 导出 |

分栏来自 CSS `grid-template-columns: minmax(0, 40%) minmax(0, 60%)`；专注模式改为 `minmax(260px, 30%) minmax(0, 70%)`，并隐藏健康条与 72px 流向条（`.dsn-topology__flow`）。宽度低于 1024px 时改为上下堆叠：泳道 44vh、详情 1fr。

### 5.2 系统健康条（64px → 180px）

* **Pool**：`Run N · Queue N · Idle N / Max N`、带琥珀色 drain 目标的 bullet chart；`running > max_concurrency` 时显示 `Draining N`。
* **Process**：网关 + Worker PID 的 RSS（MB）、打开 FD / FD 上限。
* **Upstream**：配置的 URL、健康状态、p50/p95、最近一分钟 429 数、错误率、最后状态；画布展示最多 300 个 1 秒采样（由快照中最近 60 个播种）。Pause/Resume 只冻结图表。
* **Conflicts**：2 个及以上活跃会话共享的 workspace 分组；当活跃工具名看起来有写风险（`write`/`edit`/`patch`/`bash`/`shell`/`exec`/`delete`/`rm`/`mv`/`move`/`command`）或有变更型审批待处理时，标为 `write_risk`。点击冲突过滤会收窄泳道。

展开/折叠按钮在条上；折叠高度是 CSS token（`--health-strip-height: 64px`），展开为 `180px`。

### 5.3 流向拓扑条 + 虚拟化并发泳道矩阵（8 种状态）

72px 拓扑条是三节点确定性流向：客户端/主代理 → 网关 → Worker。每个节点有健康色；网关节点显示 `running/max slots` 与 `Q queued`，Worker 节点显示 active/queued 与上游健康。

下方泳道矩阵是**虚拟化**的：只挂载与视口相交的行，另加 6 行（及 4 个泳道高度的像素）overscan。批次成员归组在 30px 头部下并带括号。选中泳道会加载其事件流。

8 种 Worker 状态及 UI 文案/颜色：

| 状态 | UI 文案 | 含义 |
|---|---|---|
| `idle` | Idle | 已知 Worker 当前没有运行 turn（超过 TTL 会被回收）。 |
| `queued` | Queued | 等待 DynamicGate 许可；带 `queue_rank`。 |
| `thinking` | Thinking | ACP turn 正在产生推理/消息增量。 |
| `tool-running` | Running tool | 工具调用正在执行。 |
| `awaiting-approval` | Needs approval | ACP 权限请求待处理；对 `dsh_wait_any` 而言属于“就绪”。 |
| `completed` | Completed | 终态成功。 |
| `error` | Error | 终态失败（超时、ACP 错误、Worker 错误、worktree 错误）。 |
| `cancelled` | Cancelled | 终态取消。 |

`idle`、`completed`、`error`、`cancelled` 不参与调度；`thinking`、`tool-running`、`awaiting-approval` 计为活跃。

### 5.4 流式通信详情流与 2 步内联 Cancel

详情面板渲染合并后的流：`requestAnimationFrame` 每帧最多刷新一次（约 60fps），提交前合并同一消息的连续文本块；每会话缓存上限为 5,000 条事件 / 4MiB。只有 **tail lock** 开启时才自动跟随；向上滚动会释放跟随并显示“跳到尾部”胶囊按钮。

Cancel 是刻意设计的**两步**内联操作：

1. 点击 **Cancel** → 按钮变红并显示 **“Confirm cancel? (3s)”**。
2. 3 秒内再次点击 → 调用 `POST /api/sessions/:id/cancel`；按钮变为 **“Cancelling...”**，该会话的审批操作被锁定。
   焦点**不在**可编辑控件时按 `Esc`，或等待 3 秒，才会取消这次确认。当前版本中切换选中的泳道**不会**重置已触发的确认，因此请先取消确认（否则新选中会话的按钮可能在剩余 3 秒窗口内仍处于确认态）。

批次取消使用同样的两步思路加对话框：勾选同一批次中 ≥2 个会话（勾选列），点击 **Cancel selected (N)**，核对对话框后确认。对话框以 `batch_id` + `session_ids` 调用 `POST /api/sessions/batch-cancel`。会话级确认窗口是 `web/src/store.ts` 中的 `CANCEL_CONFIRM_WINDOW_MS = 3000`。

### 5.5 集中审批队列抽屉

按 `A` 或点击顶栏 **Approvals**。抽屉会：

* 待审批按创建时间从旧到新排序；过期项放在末尾单独的 `Closed` 区；已解决项会从队列移除且不渲染；
* 展示 Worker id、批次或 `Sync`、工具名、等待时间、cwd、参数预览（可展开/折叠）、风险色调与策略提示；
* 提供 **Allow once**、**Reject once**、**Inspect**，以及全局 **Reject all**（带确认对话框）；
* 对正在取消的会话锁定审批按钮；
* 把 `expired_cancelled` 渲染为 **Closed/Expired** 并解释原因，而不是报错。

决定映射到 `POST /api/approvals/:request_id/resolve`，body 为 `{"decision":"allow_once"|"reject_once","client_action_id":"..."}`。客户端把 `409 expired_cancelled` 当作中性状态更新处理。

### 5.6 History & Replay（SQLite WAL 检索与回放）

在顶栏切换到 **History & Replay**。表格由会话快照 + 实时更新驱动；选中行会通过 `GET /api/sessions/:id/events` 从 SQLite 加载持久化事件。控件：

* 搜索（250ms 防抖）、状态、模式、时间范围、排序；
* **Event filter**：All / Prompts / Thinking / Assistant / Tools / Usage；
* **Prev tool** 与 **Next error** 跳转；
* **Jump to seq**（数字输入 + Go）；
* **Export JSONL** 导出已加载事件窗口；
* 只读回放流（没有取消/审批控件）。

表格本身是虚拟化的；回放流只读并按 `seq_id` 定位。它是对**已持久化/实时事件的重放**，不是对 turn 的重执行。表格只对已加载的快照/实时会话做本地过滤；服务端 SQLite 检索由 `GET /api/sessions` 提供，但当前 UI 尚未把该表格接到这个端点上。

### 5.7 动态调节并发上限与 `8 → 4` Graceful Drain

用顶栏步进器（1–32，`clampConcurrency` 强制夹取）、输入数字后回车，或调用：

```bash
curl -sS -X PATCH http://127.0.0.1:3081/api/config/concurrency \
  -H 'Content-Type: application/json' \
  -d '{"max_concurrency":4}'
```

示例：当前 8 个 Worker 在跑，你把目标降到 4。

* 响应为 `{"max_concurrency":4,"running":8,"draining":true}`。
* **不会杀任何 Worker。** 在 `running >= 4` 期间不再发放新许可。
* 顶栏显示 `Draining · 8 running / 4 target`；健康条显示 `Draining 4` 与琥珀色目标线。
* 随着 turn 完成，`running` 下降；低于 4 后，闸门重新按 FIFO 放行排队 ticket，`draining` 变为 `false`。
* 如果再把目标调回 8，而当前有 6 个在跑，UI 会立即清除 drain 徽标，并允许最多 2 个排队 ticket 启动。

UI 精确文案是顶栏的 `Draining · {running} running / {max_concurrency} target` 与健康条的 `Draining {draining_excess}`。当前源码里没有字面量 “8 → 4”；数字都是实时值。紧凑的 `Draining 8→4` 文案属于 `docs/UI_UX_I18N_SPEC.md` 中**规划中的**关系树/i18n 升级，不在已交付的 `TopBar.tsx` 中。

### 5.8 完整快捷键速查表

单键快捷键在输入框/textarea/select/contentEditable 获得焦点时、按住修饰键（`Ctrl`/`Meta`/`Alt`）时、或 IME 组合态中会被忽略。`?` 在 Shift 判断之前处理，所以在需要 Shift 的键盘布局上也能用。`Esc` 是通用逃生出口，弹窗还会在 window 捕获阶段处理。

| 按键 | 动作 | 精确行为 |
|---|---|---|
| `J` | 下一个会话 | 选中下一个**可见**（过滤后）会话，到末尾回绕。 |
| `K` | 上一个会话 | 选中上一个可见会话，到开头回绕。 |
| `A` | 开关审批队列 | 打开/关闭全局抽屉。抽屉已打开时仍然有效（`if (approvalOpen && key !== "a") return`）。 |
| `F` | 开关专注模式 | 隐藏健康条与 72px 拓扑条；分栏改为 30/70。 |
| `T` | 跳到尾部 / 重新锁定尾部 | 有流尾部胶囊则点击它；该胶囊只在尾部未锁定时出现，点击会调用 `resumeTail()` / `setTailLocked(true)`。否则把流滚到底部（`maxScroll - 48`）。帮助面板写作“Toggle tail lock”，但处理器没有解锁路径。 |
| `/` | 聚焦搜索 | History 模式聚焦历史搜索框；否则聚焦泳道过滤器。会选中已有文本。 |
| `?` | 开关快捷键面板 | 打开帮助对话框；再按关闭。 |
| `Esc` | 关闭最上层 | 依次：帮助/批次取消对话框 → 流内联确认 → 全局取消确认 → 退出专注模式 → 让可编辑元素失焦。它**不会**关闭审批抽屉（抽屉自己处理 `Esc`，但其 Reject-all 对话框打开时除外）。 |

**IME 防护：** 全局快捷键处理器、审批抽屉处理器和数字输入处理器开头都是 `if (event.isComposing || event.keyCode === 229) return;`。这保证中文/日文/韩文输入法组合期间，`J`/`K`/`A`/`F`/`T`/`/`/`?` 不会误触发。组合态中的 `Esc` 交给 IME（处理器提前返回），用于确认/取消候选，而不是关闭 UI。数字输入（并发、jump-to-seq）在处理 Enter/Escape 前也做同样防护。拓扑树的局部 Enter/Space 处理器（`TopologySwimlanes.tsx`）没有这个 guard（它只激活当前聚焦的泳道）。

---

## 6. REST API 与 WebSocket 实时事件协议

所有路由都经过 loopback 安全中间件。JSON 错误通常是 `{"error":"..."}`；审批过期冲突为 `{"error":"expired_cancelled","status":"expired_cancelled",...}`。

### 6.1 端点总表

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| `POST` | `/mcp/dsh` | JSON-RPC 对象或批处理数组；可选 `Accept: text/event-stream`（仅单对象） | JSON-RPC 响应；通知 `202`；或 SSE（仅单对象） |
| `DELETE` | `/mcp/dsh` | — | `204 No Content` |
| `GET` | `/api/ws` | `?last_event_id=<u64>` | WebSocket upgrade |
| `GET` | `/ws/events` | 同上 | `/api/ws` 的别名 |
| `GET` | `/api/snapshot` | — | `SystemSnapshot` |
| `GET` | `/api/sessions` | 下方查询参数 | `{items,next_cursor,total_returned}` |
| `GET` | `/api/history` | 同 `/api/sessions` | 同一 handler/响应 |
| `GET` | `/api/sessions/:id/events` | `?after_seq&before_seq&limit` | `{session_id,events,has_more}` |
| `POST` | `/api/sessions/:id/cancel` | `{reason?}` 或空 body | `{session_id,status}` |
| `POST` | `/api/sessions/batch-cancel` | `{session_ids?,batch_id?}` | `{items:[{session_id,status,error?}]}` |
| `POST` | `/api/batches/:id/cancel` | — | 同上 |
| `POST` | `/api/approvals/:request_id/resolve` | `{decision,client_action_id?}` | `{request_id,decision,resolved_by}` |
| `POST` | `/api/permissions/:id/resolve` | 同上 | 别名 |
| `PATCH` | `/api/config/concurrency` | `{max_concurrency}` | `{max_concurrency,running,draining}` |
| `PATCH` | `/api/config` | `ConfigPatchRequest` | 完整 `RuntimeConfig` |
| `PATCH` | `/api/config/approval-policy` | 完整 `ApprovalPolicy` | 已应用的 `ApprovalPolicy` |
| `GET` | `/api/health` | — | `HealthResponse` |
| `GET` | 其他路径 | — | 内嵌资源；未知非 API 路径回退 `index.html` |

Sessions 查询参数：

| 参数 | 类型 | 说明 |
|---|---|---|
| `q` | string | 对 id、prompt preview、summary、cwd、事件搜索文本做自由文本搜索（LIKE，转义 `%`/`_`）。 |
| `status` | CSV string | 大小写不敏感；接受 `tool-running`/`tool_running`、`awaiting-approval`/`awaiting_approval`、`cancelled`/`canceled`；去重；非法 token → `400`。 |
| `mode` | `sync` \| `batch` | 其他值 → `400`。 |
| `batch_id` | string | 精确匹配。 |
| `cwd` | string | 前缀匹配。 |
| `sort_by` | string | `started_at(_ms)`、`duration(_ms)`、`tool_call_count`/`tool_calls`、`context_tokens`、`context_limit`、`output_tokens`、`session_id`/`id`、`status`、`mode`、`provider`、`model`、`cwd`、`updated_at(_ms)`；未知值按 `updated_at_ms`。 |
| `sort_dir` | `asc` \| `desc` | 默认 `desc`。 |
| `limit` | integer | 默认 50，夹到 `1..=200`。 |
| `cursor` | string | 不透明 `next_cursor`；必须与相同 `sort_by`/`sort_dir` 匹配，否则 `400 invalid cursor`。 |

Events 查询参数：`after_seq`（u64）、`before_seq`（u64）、`limit`（默认 200，最大 1000）。带 `after_seq` 时从游标升序；不带时返回**最新**窗口并按升序排列。`has_more` 表示是否被截断。

### 6.2 示例

健康检查：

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

快照（截断）：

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

取消会话：

```bash
curl -sS -X POST http://127.0.0.1:3081/api/sessions/dsh_abc/cancel \
  -H 'Content-Type: application/json' \
  -d '{"reason":"manual"}'
# {"session_id":"dsh_abc","status":"cancelling"}
```

批量取消：

```bash
curl -sS -X POST http://127.0.0.1:3081/api/sessions/batch-cancel \
  -H 'Content-Type: application/json' \
  -d '{"batch_id":"release-audit-42"}'
```

处理审批：

```bash
curl -sS -X POST http://127.0.0.1:3081/api/approvals/perm_abc/resolve \
  -H 'Content-Type: application/json' \
  -d '{"decision":"reject_once","client_action_id":"ui-7f3a"}'
```

`decision` 必须恰好是 `allow_once` 或 `reject_once`，否则 `400`。请求不存在 → `404`。会话取消导致审批已过期 → `409 expired_cancelled`。同一 `client_action_id` 对同一请求重复提交是幂等的；绑定到另一个请求 → `400`。

调整并发：

```bash
curl -sS -X PATCH http://127.0.0.1:3081/api/config/concurrency \
  -H 'Content-Type: application/json' \
  -d '{"max_concurrency":16}'
```

通用配置 patch（所有字段可选）：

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

审批策略：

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

`default_mode` 必须是 `ask` 或 `reject`（会被校验）。该策略只在内存中。

### 6.3 WebSocket 协议

连接：

```text
ws://127.0.0.1:3081/api/ws?last_event_id=1234
```

* **只**支持查询参数 `last_event_id`；没有 `Last-Event-ID` header 处理，也没有其他续传参数。
* Upgrade 请求与普通 HTTP 一样经过 loopback 中间件。
* 服务端每 15s 发送 `Message::Ping`，收到客户端 ping 回 pong。
* 每个事件是一个文本帧：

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

`seq_id` 在进程生命周期内单调递增；启动时从 SQLite 的 `MAX(seq_id)` 恢复，所以重启后不会回到 1。

事件类型：

| `type` | payload |
|---|---|
| `session_lifecycle` | 完整会话快照：`session_id`、`batch_id`、`label`、`status`、`mode`、`cwd`、`workspace_key`、`worktree_path`、`worktree_branch`、`provider`、`model`、`queue_rank`、`active_turn_id`、`active_tool`、`exit_reason`、`cancelling`、`pending_approval_count`、`duration_ms`、`pid`、`error`/`error_message`。 |
| `session_update` | ACP 更新：`kind` = `user_prompt` \| `agent_thought_chunk` \| `agent_message_chunk` \| `tool_call` \| `tool_call_update` \| `usage_update` \| `unknown`，并带 `turn_id` 与对应字段（`block_id`、`delta`、`content`、`tool_call_id`、`tool_name`、`tool_status`、`args`、`result`、`usage`、`params`、`context_tokens`、`context_limit`、`output_tokens`）。 |
| `permission_requested` | `PendingApproval`：`request_id`、`session_id`、`turn_id`、`batch_id`、`tool_name`、`summary`、`args`、`cwd`、`workspace_key`、`is_mutating`、`created_at_ms`。 |
| `permission_resolved` | `request_id`、`session_id`、`turn_id`、`batch_id`、`tool_name`、`decision`、`resolved_by`、`client_action_id`。 |
| `conflict_update` | `{ "conflicts": [WorkspaceConflict...], "count": N }`；共享 `workspace_key` 的会话分组，严重度为 `shared`/`write_risk`。 |
| `pool_metrics` | 一条 `PoolMetrics` 采样（1Hz）：running/queued/idle、active_workers、max_concurrency、draining、draining_excess、rss_mb、open_fds、fd_limit、上游统计。不持久化到 SQLite。 |
| `sync_control` | `seq_id: 0`；payload 的 `phase` = `replay_start` \| `replay_end` \| `gap_exceeded`，带 `from_seq`/`to_seq` 或 `requested_seq`/`oldest_available_seq`/`latest_seq`/`dropped_count`。 |

**补帧：**

* `last_event_id >= latest_seq` → 只发 `replay_start` + `replay_end`。
* 请求范围仍在 10,000 条环内 → `replay_start`、重放事件、`replay_end`。
* 请求范围早于环中最旧条目（或重启后环为空）→ `gap_exceeded`，字段：
  `requested_seq`、`oldest_available_seq`（环中最旧条目的 seq；环为空时为 `latest+1`）、`latest_seq`、`dropped_count`。
* 在线订阅者落后于 2,048 帧广播缓冲（`RecvError::Lagged`）时，服务端发送同样的 `gap_exceeded` 控制帧，`dropped_count = skipped`，并把 `sent_max_seq` 推进到 `latest_seq`。

**客户端恢复流程：** 收到 `gap_exceeded` 后调用 `GET /api/snapshot`，用快照替换本地状态（`snapshot_seq` 是新水位），以 `last_event_id=<snapshot_seq>` 关闭并重连 socket，然后继续。内嵌 store 正是这样做的，并额外有 3s resync 保险。

---

## 7. 安全机制、故障排查与 CI/CD

### 7.1 仅绑定 loopback 与请求防护

* **绑定校验**（`src/security.rs:11-26`）：只接受 `127.0.0.1`、`::1` 或 `localhost`；`localhost` 绑定 IPv4 loopback。其他 host 在创建监听前就退出。
* 中间件作用于**所有**路由，包括静态资源。
* `Host`：最多一个；值必须是 `127.0.0.1`、`localhost`（大小写不敏感）或 `[::1]`，可带 `1..=65535` 端口。其他字符/host 或重复 header → `403`。
* `Origin`：最多一个；scheme 必须是 `http` 或 `https`；authority 必须满足同样的 loopback host/port 规则；重复 → `403`。
* `Sec-Fetch-Site`：最多一个；值为 `cross-site` → `403`；其他值（`same-origin`、`same-site`、`none`）放行；重复 → `403`。
* header 缺失是允许的。这样 `curl` 与 MCP 客户端可用，同时阻断浏览器跨站请求与 DNS rebinding 式 Host。
* **没有认证 token**。loopback 就是安全边界。不要把本服务放在公网反向代理、隧道或 `0.0.0.0` 绑定之后。

### 7.2 敏感字段自动脱敏

两层独立机制：

1. **overlay 脱敏**（`src/config.rs`）：递归删除键名包含 `key`、`token`、`secret`、`password`、`auth`、`credential`、`cookie`、`private` 的字段；保留 `apiKeyEnv`/`api_key_env`。交给 `dsh` 的只有净化后的 overlay。
2. **错误清洗**（`src/pool.rs:3632-3674`）：错误摘要会去掉以 `sk-`、`ghp_`、`github_pat_`、`xoxb-`、`akia` 开头的 token；清空 `Bearer` 后的 token；清空同时含 `://` 与 `@` 的 URL；当 `name` 敏感时清空 `name=value`；截断到 500 字符并追加 `...`（最终最多约 503 个字符）。Worker stderr 内容**不落日志**——debug 级别只记录行数/字节数，最多前 64 行。

### 7.3 审批策略默认边界

默认值（`ApprovalPolicy::default`）：

```json
{ "default_mode": "ask", "auto_allow_read_only": true, "allow_tools": [], "deny_patterns": [] }
```

每个 ACP 权限请求的判定顺序（`src/pool.rs:2211-2258`）：

1. `deny_patterns` 匹配（大小写不敏感子串，或 `*`/`?` glob）工具名**或**序列化参数 → reject once，`resolved_by = "policy:deny"`。
2. `allow_tools` 匹配（精确或 glob）**或**（`auto_allow_read_only` **且**工具不是变更型）→ allow once，`resolved_by = "policy:allow"`。
3. `default_mode == "reject"` → reject once，`resolved_by = "policy:default"`。
4. 否则 `default_mode == "ask"` → 进入待审批队列，会话置为 `awaiting-approval`，等待 UI/API 决定。

“变更型”是启发式判断：归一化后的工具名/kind 包含 `write`、`edit`、`patch`、`bash`、`shell`、`run_command`、`exec`、`delete`、`rm`、`mv`、`move`、`command` 之一。只读自动放行是便利措施，不是沙箱。

待审批会在 turn 完成、超时、取消、ACP/Worker 错误或关闭时过期；取消过程中的过期返回 `409 expired_cancelled`。决定会写入 `permissions` 表，并可用可选 `client_action_id` 做幂等。

### 7.4 故障排查 FAQ

**上游 `127.0.0.1:8787` 不可达**

症状：`upstream_healthy: false`，健康条降级，`upstream_last_status: null` 或 5xx。探测是每 5s 一次原始 HTTP `GET <upstream-url>`，2s 超时；2xx/3xx/4xx（429 除外）算健康，429 为降级，5xx/传输错误为不健康。

```bash
nc -vz 127.0.0.1 8787
curl -i --max-time 3 http://127.0.0.1:8787/v1
curl -sS http://127.0.0.1:3081/api/health
```

修复上游进程，或用 `--upstream-url` 指向正确的 base URL，然后最多等 5s 让下一次探测生效。网关**不代理**推理流量，所以 `dsh` 本身仍需要正确上游。

**3081 端口被占用**

症状：启动失败，报 `Address already in use (os error 48)`。

```bash
lsof -nP -iTCP:3081 -sTCP:LISTEN
# 然后停掉另一个进程，或换端口：
./dsh-mcp-nexus-darwin-arm64 --port 3082
# 并把 MCP 客户端改为 http://127.0.0.1:3082/mcp/dsh
```

**LaunchAgent 找不到 `dsh`**

症状：服务反复重启；`err.log` 出现 `failed to spawn ACP worker: ... unable to start 'dsh'`。launchd 不继承 shell 的 `PATH`。把 `dsh` 所在目录加入 plist 的 `PATH`（如 `~/.local/bin`、`/opt/homebrew/bin`），或设置绝对路径 `--dsh-bin`：

```bash
command -v dsh
# 编辑 EnvironmentVariables.PATH，然后：
launchctl bootout gui/$(id -u)/com.jayvoid.dsh-mcp-nexus
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.jayvoid.dsh-mcp-nexus.plist"
```

**macOS Quarantine 拦截**

症状：“cannot be opened because the developer cannot be verified”。

```bash
xattr -l ./dsh-mcp-nexus-darwin-arm64
xattr -d com.apple.quarantine ./dsh-mcp-nexus-darwin-arm64
```

如果属性在 `~/bin` 下的安装副本上，也要对那个路径执行 `xattr -d`。

**网关启动了但 MCP 调用失败**

```bash
curl -sS http://127.0.0.1:3081/api/health
curl -sS http://127.0.0.1:3081/api/snapshot | head -c 500
curl -sS -X POST http://127.0.0.1:3081/mcp/dsh \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'
```

* `403` → Host/Origin/Sec-Fetch-Site 被拒；严格使用 `127.0.0.1`/`localhost`。
* `/mcp/dsh` 返回 `404` → 端口/路径不对。
* `isError: true` 且 `unable to start 'dsh'` → 修复 `dsh` 可用性或 `--dsh-bin`。
* 审批卡住 → 按 `A`，通过 API 处理，或取消会话（取消时审批会过期）。

**日志**

```bash
tail -f "$HOME/Library/Logs/dsh-mcp-nexus/out.log" "$HOME/Library/Logs/dsh-mcp-nexus/err.log"
log show --last 10m --predicate 'process == "dsh-mcp-nexus"'
RUST_LOG=debug ./dsh-mcp-nexus-darwin-arm64   # 前台调试
```

SQLite 只读检查：

```bash
sqlite3 "$HOME/.dsh/nexus/nexus.db" \
  'select status,count(*) from sessions group by status; select count(*) from events;'
```

**Worktree 越积越多**

默认不自动清理。在 LaunchAgent 环境里设置 `DSH_NEXUS_WORKTREE_CLEANUP=1`，或按 §4.13 手动清理。

### 7.5 CI/CD 构建说明（无需本地编译）

**GitHub Actions — `.github/workflows/ci-release.yml`**

* 触发：推送到任意分支、`v*` tag、Pull Request、`workflow_dispatch`。
* Runner：`macos-15`，ARM64，120 分钟超时。
* 工具链：pnpm（优先读取 `web/package.json` 的 `packageManager`，否则 pnpm 10）、Node.js 22、Rust stable + rustfmt + clippy、`Swatinem/rust-cache`。
* 步骤：构建 Web（有锁文件则 `pnpm install --frozen-lockfile`，然后 `pnpm run typecheck`、`pnpm run build`）→ `cargo fmt --check` → `cargo clippy --all-targets -- -D warnings` → `cargo test --all-targets` → `cargo build --release`。
* 打包：把 `target/release/dsh-mcp-nexus` 复制为 `dsh-mcp-nexus-darwin-arm64`，`chmod +x`，`file` 检查，`shasum -a 256 ... > SHA256SUMS`。
* Artifact：始终上传名为 `dsh-mcp-nexus-darwin-arm64` 的二进制 + `SHA256SUMS`。
* Release：只有当 ref 以 `refs/tags/v` 开头时，`softprops/action-gh-release@v2` 才发布资产并自动生成 release notes。

**GitHub Actions — `.github/workflows/sync-to-cnb.yml`**

* 触发：推送任意分支、任意 tag、`workflow_dispatch`。
* Runner：`ubuntu-latest`，30 分钟，`contents: read`。
* 用 `CNB_TOKEN` 通过临时 `GIT_ASKPASS` 脚本把分支与 tag 镜像到 `https://cnb.cool/sladjkhfjklashfas/dsh-mcp-nexus.git`，并带 `git push -o ci.skip`。
* 未配置 `CNB_TOKEN` 时只打 warning 并 exit 0（不阻塞日常开发）。Release **不会**被同步。

**CNB — `.cnb.yml`**

* 只声明手动/API 触发，**没有自动 Git 事件**：
  * `api_trigger_build_devpool`
  * `api_trigger_build_cipool`
  * `web_trigger_build`
* 每个任务运行在 `cnb:arch:arm64:v8`、16 CPU、`rust:1-bookworm`，按需安装 Node 22/pnpm 10。
* 在 `/tmp/build` 的私有副本中构建（不污染 `/workspace`），执行 fmt/clippy/test/release，写出 `/tmp/build/dsh-mcp-nexus-linux-arm64` 与 `/tmp/build/SHA256SUMS`，最后校验 `/workspace` 干净以适配 CNB git-backup。
* 它产出的是 **Linux ARM64** 二进制。`.cnb.yml` 没有声明 artifact 上传步骤，因此可下载产物以 CNB 任务日志/保留策略或上面的 GitHub 路径为准；macOS ARM64 请使用 GitHub Releases/Actions artifact。

**无需本地编译即可获取产物：** 下载 GitHub Release 资产或 `dsh-mcp-nexus-darwin-arm64` Actions artifact，校验 `SHA256SUMS` 后直接运行。目标机器不需要安装 `cargo`、`pnpm` 或 Node。

---

## 附录：源码锚点

| 主题 | 文件/符号 |
|---|---|
| 默认值与范围 | `src/config.rs`（`DEFAULT_*`、`MIN_*`、`MAX_*`、`HARD_MAX_*`） |
| Overlay 与脱敏 | `src/config.rs`（`PatchOverlayGuard`、`redact_value`、`is_sensitive_key`） |
| CLI 参数 | `src/config.rs`（`CliArgs`） |
| MCP 工具与 Schema | `src/mcp.rs`（`tool_definitions`、`execute_tool_call`） |
| SSE keepalive | `src/mcp.rs`（`DEFAULT_SSE_KEEPALIVE_SECS`、`mcp_dsh_handler`） |
| 闸门/FIFO/Drain | `src/pool.rs`（`DynamicGate`、`GateSnapshot`） |
| 进程组与关闭 | `src/acp.rs`（`spawn`、`shutdown`、`signal_process_group`） |
| Worktree | `src/pool.rs`（`create_worktree`、`cleanup_worktree`） |
| 事件环与补帧 | `src/events.rs`（`EventBus`、`replay_since`） |
| SQLite 表结构 | `src/storage.rs`（`SCHEMA_SQL`、`rotate_and_prune`） |
| REST 路由 | `src/api.rs`（`build_router`） |
| WS 补帧/gap | `src/api.rs`（`handle_ws`、`send_replay`） |
| 安全中间件 | `src/security.rs`（`loopback_security_middleware`） |
| 控制台布局 | `web/src/App.tsx`、`web/src/styles/tokens.css` |
| 快捷键与 IME | `web/src/App.tsx`（`onKeyDown`、`isEditableTarget`） |
| 8 种 Worker 状态 | `web/src/types.ts`（`WORKER_STATUSES`）、`web/src/components/types.ts`（`WORKER_STATUS_META`） |
| 两步取消 | `web/src/components/SessionDetailStream.tsx`、`web/src/store.ts`（`CANCEL_CONFIRM_WINDOW_MS`） |
| CI | `.github/workflows/ci-release.yml`、`.github/workflows/sync-to-cnb.yml`、`.cnb.yml` |
