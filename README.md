# DSH MCP Nexus

DSH MCP Nexus 是面向 DeepSeek Harness（DSH）的本地 MCP 网关与并发 Worker 控制面。它把 `dsh --profile acp` 作为独立 OS 进程组的 Worker 统一调度，通过 `POST /mcp/dsh` 暴露 MCP JSON-RPC 2.0 接口，并在同一个 Rust 单二进制中内嵌 Web 可视化控制台。

- 单二进制 Rust MCP Server，默认只监听 loopback。
- 内嵌 Web 控制面，无外网 CDN 依赖。
- SQLite WAL 持久化会话、事件与审批状态。
- 多路 ACP Worker 进程池，默认 8 路动态可调并发（运行时可调 1–32 路）。
- 默认单轮超时 40 分钟（`2,400,000 ms`，源码常量 `DEFAULT_TIMEOUT_MS = 2_400_000`）。

## 架构 9A

架构 9A 的核心形态是：**单二进制 Rust MCP Server + 内嵌 Web 控制面 + SQLite WAL 状态机 + 多路 `dsh --profile acp` 进程池**。

```text
Antigravity / MCP client
        │  JSON-RPC 2.0  POST /mcp/dsh
        │  （可选 Accept: text/event-stream）
        ▼
┌──────────────────────────────────────────────────────────────┐
│ dsh-mcp-nexus（单个 Rust 二进制）                            │
│                                                              │
│  MCP Router（10 个工具）                                      │
│  WorkerPool + DynamicGate（默认 8，1–32 可调，FIFO 排队）      │
│  EventBus（seq_id 环形缓冲 + WebSocket 补帧）                  │
│  Metrics（上游 127.0.0.1:8787 的 p50/p95/429 采样）            │
│  Security（Host/Origin/Sec-Fetch-Site 校验）                  │
│  SQLite WAL（sessions / batches / events / permissions）      │
│  Embedded Web Console（rust-embed 嵌入 web/dist）             │
└───────────────────────────────┬──────────────────────────────┘
                                │ 每个 Worker 独立进程组
                                ▼
        dsh --profile acp  ×  N（默认最大并发 8）
```

### 核心模块

| 模块 | 职责 |
|---|---|
| `src/main.rs` + `src/config.rs` | 启动、CLI 参数、运行时配置、SQLite 默认路径与 loopback 绑定。 |
| `src/acp.rs` | `dsh --profile acp` Worker 客户端；JSON-RPC 2.0 NDJSON 通信；`process_group(0)` 独立进程组；SIGTERM 5.5 秒后 SIGKILL 的优雅关闭。 |
| `src/pool.rs` | 多路 Worker 池、`DynamicGate` 动态并发、Graceful Drain、per-session 串行锁、冷会话恢复 singleflight、活跃 Worker LRU 与空闲 TTL。 |
| `src/storage.rs` | SQLite WAL 状态机；`sessions`、`batches`、`events`、`permissions` 表；按容量/TTL 轮转清理。 |
| `src/events.rs` | 单调递增 `seq_id`、环形事件缓冲、WebSocket `Last-Event-ID` 补帧。 |
| `src/metrics.rs` | 上游 `127.0.0.1:8787/v1` 探活；p50/p95 延迟、429 与错误率窗口统计。 |
| `src/mcp.rs` | `POST /mcp/dsh` JSON-RPC 2.0 / SSE 端点；10 个 MCP 工具的定义与派发。 |
| `src/security.rs` | 拒绝非 loopback 绑定；校验 `Host`、`Origin` 与 `Sec-Fetch-Site`。 |
| `web/dist` + `docs/UI_UX_SPEC.md` | 内嵌 Web 控制面的静态资源目录与 UI/UX 契约；前端构建后由后端嵌入。 |

### Worker 生命周期

1. 请求进入 MCP Router 后，按 `session_id` 获取 per-session 串行锁，避免同一会话并发串流。
2. `DynamicGate` 按 FIFO 分配槽位；默认上限 8，可通过运行时 API 调整到 1–32。
3. 每个 Worker 以 `dsh --profile acp` 启动，使用独立 OS 进程组；stdout 逐行读取 JSON-RPC 2.0 事件，支持 `session/update`、`session/request_permission` 等通知。
4. 单轮完成、取消或超时后，Worker 走优雅关闭状态机：`session/close` → 关闭 stdin → SIGTERM 进程组 → 5.5 秒后 SIGKILL。
5. 会话、事件与审批状态写入 SQLite WAL；Web 控制台通过快照 + WebSocket 增量事件恢复视图。

## 核心能力与默认配置

| 配置 | 默认值 | 说明 |
|---|---:|---|
| 默认单轮超时 | `2,400,000 ms`（40 分钟） | `dsh_run`、`dsh_wait_any` 与 ACP prompt 的默认值；可通过 CLI / 环境变量 / 运行时配置调整。 |
| 最大超时上限 | `3,600,000 ms`（60 分钟） | 默认上限；硬上限为 `7,200,000 ms`。 |
| 默认最大并发 | **8 路** | 启动默认值；运行时可通过 Web 控制面或 `PATCH /api/config/concurrency` 动态调整到 1–32。 |
| 最大常驻活跃 Worker | 16 | 配合空闲 TTL 做 LRU 回收。 |
| 空闲 TTL | 600 秒 | 空闲 Worker 超时回收。 |
| 启动 jitter | 100 ms | 错峰拉起 Worker，保护上游。 |
| 监听地址 | `127.0.0.1:3081` | 仅接受 loopback；默认 `http://127.0.0.1:3081`。 |
| 上游 LLM 代理 | `http://127.0.0.1:8787/v1` | 用于健康探活与指标采样。 |
| SQLite 路径 | `~/.dsh/nexus/nexus.db` | WAL 模式；默认容量 256 MB、保留 14 天。 |

### 动态并发与 Graceful Drain

- 默认并发上限是 **8** 路。
- 运行时调用 `PATCH /api/config/concurrency`（或 Web 控制面顶栏）可把上限调整到 1–32。
- 调低上限时不会强杀正在运行的 Worker：Gateway 进入 `draining` 状态，停止发放新槽位，待运行任务自然结束后平滑回落。例如 8 → 4 时会显示 `Running 8 / Target Max 4 (Draining 4)`，不会中断已有会话。

### 超时配置

```bash
# CLI 示例
dsh-mcp-nexus \
  --default-timeout-ms 2400000 \
  --max-timeout-ms 3600000

# 环境变量示例
export DSH_DEFAULT_TIMEOUT_MS=2400000
export DSH_MAX_TIMEOUT_MS=3600000
```

## MCP 工具清单

端点：`POST http://127.0.0.1:3081/mcp/dsh`（JSON-RPC 2.0；支持 JSON 响应与 SSE 流式响应，SSE keepalive 为 15 秒）。

### 兼容原有 7 个工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `dsh_run` | 同步执行一轮 DSH Worker，并返回输出。 | `prompt`（必填）、`session_id`、`cwd`、`provider`、`model`、`timeout_ms`、`worktree` |
| `dsh_sessions` | 从 SQLite 列出最近会话，支持过滤。 | `limit`、`status`、`q`、`cwd` |
| `dsh_history` | 读取指定会话的持久化事件历史。 | `session_id`（必填）、`limit`、`max_text_chars` |
| `dsh_tools` | 返回本 MCP Server 暴露的全部工具元数据。 | 无 |
| `dsh_models` | 返回默认 provider、model 与运行时配置。 | 无 |
| `dsh_cancel` | 取消运行中或排队中的会话。 | `session_id`（必填）、`reason` |
| `dsh_status` | 返回 Gateway 状态、能力与并发配置。 | 无 |

### 新增 3 个并发编排工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `dsh_spawn_batch` | 非阻塞地批量派发 Worker 任务并立即返回。每个 task 镜像 `dsh_run` 的参数。 | `tasks`（必填数组）、`batch_id` |
| `dsh_poll` | 非阻塞查询批次或会话当前状态。 | `batch_id`、`session_ids` |
| `dsh_wait_any` | 阻塞等待直到至少一个目标会话进入终态。 | `batch_id`、`session_ids`、`timeout_ms`（默认 2,400,000） |

### 典型调用模式

```jsonc
// 1) 批量派发：立即返回 batch_id / session_ids
{
  "name": "dsh_spawn_batch",
  "arguments": {
    "batch_id": "batch_demo_001",
    "tasks": [
      { "prompt": "跑通后端测试并总结失败项", "cwd": "/path/to/repo-a" },
      { "prompt": "检查前端类型错误并给出修复清单", "cwd": "/path/to/repo-b" }
    ]
  }
}

// 2) 轮询：查看每个会话的 status / queue_rank / 摘要
{
  "name": "dsh_poll",
  "arguments": { "batch_id": "batch_demo_001" }
}

// 3) 等待任意一个完成：返回首个进入终态的会话
{
  "name": "dsh_wait_any",
  "arguments": { "batch_id": "batch_demo_001", "timeout_ms": 2400000 }
}
```

## Web 可视化控制面

启动 Gateway 后，浏览器打开：

**http://127.0.0.1:3081**

控制台默认只监听 loopback（`127.0.0.1` / `::1` / `localhost`），不会暴露到外网。主要能力：

- **Live Operations**：Worker 8 态（`idle` / `queued` / `thinking` / `tool-running` / `awaiting-approval` / `completed` / `error` / `cancelled`）实时泳道与拓扑。
- **流式会话详情**：Prompt、Thinking、Assistant 输出、Tool Call 入参/出参与 token/context 水位。
- **审批队列**：集中处理 `session/request_permission`，支持单次允许/拒绝与策略管理。
- **动态并发控制**：运行时调整最大并发，含 Graceful Drain。
- **History & Replay**：基于 SQLite WAL 的会话检索与事件回放。
- **健康指标**：上游 p50/p95、429、错误率、Worker RSS/FD 采样。
- **断线补帧**：WebSocket 按 `Last-Event-ID` 补发，超出环形缓冲时回退到快照。

### 启动与构建

```bash
# 1) 构建前端（如果仓库存在 web/package.json）
cd web
pnpm install
pnpm run typecheck
pnpm run build
cd ..

# 2) 构建并启动 Rust Gateway
cargo build --release
./target/release/dsh-mcp-nexus --host 127.0.0.1 --port 3081
```

`web/package.json` 已提供 `typecheck` 与 `build` 脚本。CI 会检测其 `packageManager` 字段：若存在则采用其中固定的 pnpm 版本，否则使用 pnpm 10。若 `web/dist` 尚未生成，后端会先使用占位页，前端构建完成后重启 Gateway 即可加载新控制台。

### 常用 CLI 参数

| 参数 | 默认值 | 环境变量 |
|---|---|---|
| `--host` | `127.0.0.1` | `DSH_NEXUS_HOST` |
| `--port` | `3081` | `DSH_NEXUS_PORT` |
| `--max-concurrency` | `8` | `DSH_MAX_CONCURRENCY` |
| `--default-timeout-ms` | `2400000` | `DSH_DEFAULT_TIMEOUT_MS` |
| `--max-timeout-ms` | `3600000` | `DSH_MAX_TIMEOUT_MS` |
| `--db-path` | `~/.dsh/nexus/nexus.db` | `DSH_NEXUS_DB` |
| `--upstream-url` | `http://127.0.0.1:8787/v1` | `DSH_UPSTREAM_URL` |
| `--dsh-bin` | `dsh` | `DSH_BIN` |

## Antigravity `mcp_config.json` 接入

Antigravity 支持远程 Streamable HTTP MCP Server。将以下配置写入全局 `~/.gemini/config/mcp_config.json`，或写入工作区的 `.agents/mcp_config.json`：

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

说明：

- 远程 MCP Server 必须使用 Streamable HTTP；`serverUrl` 也可写作 `url`。
- 默认工具超时为 40 分钟（2,400 秒），因此这里把 `timeoutSeconds` 设为 2700 秒（45 分钟），给网络与收尾留出余量。
- 示例不包含任何 Token 或私钥；如果将来启用认证，请通过环境变量或本机凭据管理，不要把密钥写入仓库。
- 也可以使用 Antigravity CLI：

```bash
agy mcp add --type http dsh-mcp-nexus http://127.0.0.1:3081/mcp/dsh
```

## CI/CD 与 CNB 门控

### GitHub Actions：`.github/workflows/ci-release.yml`

- 触发：分支 push、`v*` tag push、`pull_request`、`workflow_dispatch`。
- Runner：`macos-15`（ARM64）。
- 流程：Node 22 + pnpm → 前端 `pnpm install` / `pnpm run typecheck` / `pnpm run build` → `cargo fmt --check` → `cargo clippy --all-targets -- -D warnings` → `cargo test --all-targets` → `cargo build --release`。
- 产物：`dsh-mcp-nexus-darwin-arm64` 与 `SHA256SUMS`，上传为 GitHub Artifact。
- 当 ref 为 `refs/tags/v*` 时，使用 `softprops/action-gh-release@v2` 自动创建 GitHub Release 并附带上述两个资产。

### GitHub Actions：`.github/workflows/sync-to-cnb.yml`

- 触发：每次 push（全部分支与 tags）及 `workflow_dispatch`。
- 使用完整历史 `fetch-depth: 0` 检出。
- 若仓库未配置 `CNB_TOKEN` Secret：打印清晰提示并退出 0，不影响正常开发。
- 若已配置：通过临时 `GIT_ASKPASS` 认证（不写入 URL、不回显 Token），使用 `-o ci.skip` 将全部分支与 Tags 推送到 `https://cnb.cool/sladjkhfjklashfas/dsh-mcp-nexus.git`；**不包含 Release**。

### CNB：`.cnb.yml`

`.cnb.yml` 只声明手动/API 事件，不包含任何自动 Git 触发：

| 事件 | 用途 | Runner |
|---|---|---|
| `api_trigger_build_devpool` | 云原生开发池构建验证（1600h 池） | `cnb:arch:arm64:v8` / 16 CPU / `services: [vscode]` |
| `api_trigger_build_cipool` | CI 构建池验证（160h 池，无 vscode service） | `cnb:arch:arm64:v8` / 16 CPU |
| `web_trigger_build` | CNB Web 界面手动触发构建验证 | `cnb:arch:arm64:v8` / 16 CPU |

所有 CNB 构建使用官方 `docker.io/library/rust:1-bookworm` Linux ARM64 镜像。编译缓存、前端依赖、`CARGO_TARGET_DIR` 与最终产物全部位于 `/tmp/build`，构建前后都会校验 `/workspace` 的 `git status --porcelain`，避免污染 `git-backup`。

## 安全边界

- 只允许绑定 loopback 地址：`127.0.0.1`、`::1`、`localhost`。
- HTTP 中间件校验 `Host`、`Origin` 与跨站 `Sec-Fetch-Site`，降低 DNS rebinding / CSRF 风险。
- 审批策略默认 `ask`，支持 `reject`、只读工具白名单与拒绝规则；Web 控制面不提供一键全部放行。
- 不在源码、日志或产物中写入 Token、私钥或环境凭据。

## 目录结构

```text
.
├── .github/workflows/
│   ├── ci-release.yml       # macOS ARM64 构建、测试、Artifact 与 tag Release
│   └── sync-to-cnb.yml      # 分支与 Tags 镜像到 CNB（不含 Release）
├── .cnb.yml                 # 仅 api_trigger_* / web_trigger_* 的 CNB 手动流水线
├── Cargo.toml
├── docs/
│   └── UI_UX_SPEC.md        # Web 控制面 UI/UX 与 REST/WS 契约
├── src/
│   ├── acp.rs               # ACP Worker 进程组客户端
│   ├── config.rs            # 默认配置与 CLI
│   ├── events.rs            # 事件环形缓冲与补帧
│   ├── mcp.rs               # 10 个 MCP 工具与 JSON-RPC 端点
│   ├── metrics.rs           # 上游健康指标
│   ├── models.rs            # 数据模型
│   ├── pool.rs              # 动态并发 Worker 池
│   ├── security.rs          # loopback 与请求头安全校验
│   └── storage.rs           # SQLite WAL 持久化
└── web/
    ├── package.json         # 前端依赖与 typecheck/build 脚本
    ├── src/                 # Vite + React 控制台源码
    └── dist/                # 前端构建产物（rust-embed 嵌入）
```
