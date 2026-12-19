# DSH MCP Nexus — UI/UX 设计规格书与 Design Tokens（定稿）

> **文档状态**：Final / 经 3 轮强制 UX 与交互逻辑审查定稿  
> **目标受众**：DeepSeek Harness 前端/全栈实现工程师、Rust MCP Gateway 后端接口工程师  
> **部署形态**：Rust 单二进制内嵌静态 Web 控制台（`127.0.0.1`，零外网 CDN 依赖，严禁引入华为生态字体/图标/CDN 依赖）  
> **关联产物**：`ui-ux-pro-max` 自动生成的基准设计系统已完整保留于 [`docs/design-system/design-system/dsh-mcp-nexus/`](./design-system/design-system/dsh-mcp-nexus/MASTER.md)

---

## 1. 产品定位、视觉方向与技能检索审计记录

### 1.1 业务对象与核心任务
**DSH MCP Nexus** 是强耦合于高并发 Rust MCP Gateway（`tokio` + `axum`，多进程 `dsh --profile acp` Worker 池，默认最大并发 8 路、运行时可调 1–32 路，兼容原 7 个 MCP 工具并新增非阻塞批处理工具 `dsh_spawn_batch` / `dsh_poll` / `dsh_wait_any`）的**本地实时通信观测与调度控制台**。

用户（开发者 / Agent 编排操作员）在此界面中只有 4 项核心高频任务：
1. **全局态势扫描**：一眼看清 `Antigravity 主代理` ↔ `Gateway 队列/信号量` ↔ `1..N 并发 Worker` 的实时拓扑流向、状态分布、批量分组与同目录写冲突预警。
2. **逐实例深度排障**：低延迟阅读任意 Worker 的流式 `session/update` 通信明细（Prompt、Thinking 推理块、Assistant 输出、Tool Call 入参/出参、Token/Context 水位与 `seq_id`）。
3. **实时治理与风控**：无焦点劫持地集中响应 `session/request_permission` 权限审批、安全中止单个或批量失控实例、动态调节并发上限（含优雅降容 Drain）、以及基于 SQLite WAL 检索回放历史会话。
4. **系统并发健康观测**：掌握 Worker 池水位、进程组 RSS 内存与 FD 占用、上游 LLM 代理（`http://127.0.0.1:8787/v1`）延迟/429 限流/错误率，以及 WebSocket 断线重连与 `Last-Event-ID` 补帧一致性。

### 1.2 `ui-ux-pro-max` 本地检索审计记录（如实留痕）
本规格书已严格在沙箱内执行本地设计智能库检索，并按 `frontend-design` 两阶段批判法对自动生成结果进行工程校准：

| 检索指令 / 领域 | 命中数 | 关键采用项 | 显式修订 / 降级说明 |
|---|---:|---|---|
| `--design-system --persist --tokens css` (`docs/design-system/`) | 1 完整系统 | 采用其 `App Shell (Sidebar/Nav + Filterable Table + Detail Panel)` 内部工具骨架与禁止 Emoji 图标、禁止隐形 Focus 规则 | **显式覆写**：自动匹配的 `Autonomous Drone Fleet Manager` 误配了奢侈品衬线字体 `Cinzel + Josefin Sans`（含 Google Fonts 外网依赖）及刺眼纯黑客绿 `#00FF41`。依据 `frontend-design` 反模板原则与本地离线约束，改用下文校准后的工程仪器视觉系统（保留原 `MASTER.md` 不覆盖） |
| `--domain typography` (`"developer code monospace technical dashboard"`) | 5 | 采用 Result #2 **Developer Mono** 组合思路（`JetBrains Mono` + `IBM Plex Sans`），配本地系统无外网降级字体栈 | 去除所有 `@import url('https://fonts.googleapis.com/...')`，保证 `127.0.0.1` 完全离线零网络阻塞 |
| `--domain color` (`"developer observability console dark"`) | 5 | 参考 Result #1/#2 **Developer Tool / IDE** 与 **API Developer Portal** 深蓝灰底色层次 | 进一步校准全色板并数学验证所有文本对比度 `>= 5.90:1`（超 WCAG AA 4.5:1）、交互边框 `>= 3.28:1`（超 WCAG 1.4.11 3:1） |
| `--domain style` (`"dark data dense dashboard"`) | 1 | 采用 `Data-Dense Dashboard` 低开销、紧凑网格、固定表头、低动画性能开销规范 | 结合工程仪器线条美学，采用 1px 结构细线替代大圆角阴影卡片 |
| `--domain chart` (`"real-time telemetry streaming latency dashboard"`) | 5 | 采用 Result #1（Streaming Area + Canvas 60–300s 缓冲 + Pause/Resume）、Result #2（Anomaly Spike Marker 形状+文字双编码）、Result #3（Compact Bullet Chart 用于并发水位 vs Max 目标） | 全部图表同步配备无障碍文字摘要与键盘可达详情 |
| `--domain ux` (`"live badge count screen reader keyboard focus"` & `"dialog focus escape modal confirmation"`) | 5 + 5 | 采用原子化 `role="status" aria-atomic="true"` 审批计数播报、原生 `<dialog>` 焦点陷阱与关闭返焦、WCAG 2.2 `focus-not-obscured` | 审批徽标严禁仅播报裸数字 |
| `--domain icons` (`"icon button accessible label status"`) | 5 | 采用 Result #1 `icon-context-accessibility` 规则（装饰性图标 `aria-hidden="true"`，纯图标按钮必须带 `aria-label` 与状态属性） | 采用自包含内联 SVG Sprite（1.5px 几何描边），零外网/第三方字体包依赖 |
| `--domain ux` (`"virtualize lists"`) | **0（无匹配）** | 按规范重试一次更宽泛查询 `"list scroll performance" --domain ux`（返回 5 条通用滚动/懒加载项），补充查询 `"virtualize lists" --domain web` 命中 Result #1 `Virtualize Long Lists`（>50 条必须虚拟化） | 显式声明：`ux-guidelines.csv` 中对 `"virtualize lists"` 返回 **0 结果**；本文第 6 节的 Web 端 rAF 帧批处理与动态行高虚拟滚动方案基于 `quick-reference.md §3`（`virtualize-lists`、`main-thread-budget`、`reduce-reflows`、`debounce-throttle`）与前端工程实践作为补充降级规范 |

### 1.3 视觉审美方向：**Precision Telemetry Console（精密遥测仪器控制台）**
严格规避 AI 模板味（无紫色渐变光晕、无大圆角浮动 SaaS 卡片墙、无全大写 ALL-CAPS 眉标滥用、无中点/破折号装饰性标题、无霓虹 `#00FF41` 炫光）：
- **单一视觉焦点（Spend boldness in one place）**：全屏克制、冷静，将唯一视觉张力集中在 **实时拓扑信号条 + 并发泳道状态矩阵** 的精密信号流与高优先级琥珀审批标识上；其余面板严格用 `1px` 碳灰结构线分割。
- **结构即信息**：圆角克制为 `2px / 4px / 6px` 工业倒角；表格与数据区使用等宽对齐数字（`font-variant-numeric: tabular-nums`），避免实时跳数引起文字水平抖动。
- **句首大写与主动动词文案**：标签采用自然句首大写（如 `Running tool`、`Needs approval`、`Max concurrency`），拒绝 ALL-CAPS 尖叫式眉标；按钮直述结果（如 `Cancel instance`、`Allow once`、`Drain to 4`）。

---

## 2. Design Tokens 与精确视觉规范

### 2.1 离线自包含 CSS Custom Properties（唯一实现基准）
前端必须将以下 Token 定义为全局根样式（严禁在组件内硬编码裸 Hex 值，严禁引入外部字体/图标 CDN）：

```css
:root {
  /* === 1. Surfaces (Deep Carbon-Slate — 无纯黑眩光/散光晕) === */
  --bg-canvas: #0B0F14;           /* 根画布底色 */
  --bg-surface: #111720;          /* 主面板底色（泳道、详情、顶栏） */
  --bg-surface-elevated: #17202C; /* 选中行、悬浮层、抽屉、吸顶表头 */
  --bg-surface-inset: #080C10;    /* 代码块、工具输出槽、遥测图表槽 */
  --bg-hover: #1D2836;            /* 交互行/按钮悬停层 */
  --bg-backdrop: rgba(8, 12, 16, 0.72);

  /* === 2. Structural Hairlines & Controls === */
  --border-subtle: #1F2A37;       /* 内部网格线、列表行分隔线 */
  --border-default: #2D3B4E;      /* 面板分割线、卡片外框 */
  --border-control: #5A718F;      /* 交互控件边框 (vs surface 3.59:1, vs elevated 3.28:1, 满足 WCAG 1.4.11) */
  --border-strong: #6E87A8;       /* 拖拽分割手柄激活态、强调边界 */

  /* === 3. Typography Colors (全数数学验证 >= 5.90:1，超 WCAG AA 4.5:1) === */
  --text-primary: #E6EDF5;        /* 主文本 (vs surface 15.25:1, vs elevated 13.91:1) */
  --text-secondary: #9FB0C4;      /* 次要字段、时间戳、路径 (vs surface 8.12:1, vs elevated 7.41:1) */
  --text-muted: #8A9DB2;          /* 弱化辅助信息 (vs surface 6.47:1, vs elevated 5.90:1) */
  --text-inverse: #080C10;        /* 亮色语义徽标/主按钮上的反白深字 */

  /* === 4. Semantic & 8-State Worker Signal Palette === */
  /* Focus / Active Signal / Thinking (Instrument Cyan) */
  --signal-cyan: #38BDF8;         /* vs surface 8.40:1, vs elevated 7.66:1 */
  --signal-cyan-text: #7DD3FC;    /* vs cyan-tint 9.42:1 */
  --signal-cyan-tint: #0C2538;

  /* Tool Running (Electric Teal) */
  --signal-teal: #2DD4BF;         /* vs surface 9.66:1, vs elevated 8.82:1 */
  --signal-teal-tint: #0B2A2B;

  /* Healthy / Completed / Allow (Signal Jade) */
  --signal-jade: #34D399;         /* vs surface 9.36:1, vs elevated 8.54:1 */
  --signal-jade-text: #6EE7B7;    /* vs jade-tint 9.95:1 */
  --signal-jade-tint: #0C2B22;
  --action-approve-bg: #047857;   /* vs #FFFFFF 5.48:1 */
  --action-approve-hover: #059669;

  /* Awaiting Approval / Draining / Warning (Instrument Amber) */
  --signal-amber: #FBBF24;        /* vs surface 10.78:1, vs amber-tint 9.00:1 */
  --signal-amber-tint: #33240B;

  /* Write-Conflict Caution (Signal Orange) */
  --signal-orange: #FB923C;       /* vs surface 7.95:1, vs elevated 7.25:1 */
  --signal-orange-tint: #361E0D;

  /* Error / Reject / Destructive (Alert Coral-Red) */
  --signal-red: #F87171;          /* vs surface 6.50:1, vs elevated 5.93:1 */
  --signal-red-text: #FCA5A5;     /* vs danger-tint 8.60:1 */
  --signal-red-tint: #3B1219;
  --action-danger-bg: #B91C1C;    /* vs #FFFFFF 6.47:1 */
  --action-danger-hover: #DC2626; /* vs #FFFFFF 4.83:1 */

  /* Idle / Queued / Cancelled */
  --signal-idle: #8A9DB2;         /* 空闲态 */
  --signal-queued: #9FB0C4;       /* 排队态 */
  --signal-cancelled: #B8A5B0;    /* 已取消态 (vs surface 7.75:1, vs elevated 7.07:1) */

  /* Focus Ring (WCAG 2.2 AAA 可见焦点环) */
  --focus-ring: #38BDF8;
  --focus-ring-width: 2px;
  --focus-ring-offset: 2px;

  /* === 5. Offline-First Typography Stack (零外网 / 零华为生态依赖) === */
  --font-sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI",
               "PingFang SC", "Noto Sans CJK SC", "Helvetica Neue", Arial, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco,
               Consolas, "Liberation Mono", "Courier New", monospace;

  /* Type Scale */
  --text-xs: 0.75rem;             /* 12px — 辅助元数据、seq_id、时间戳（正文下限） */
  --text-sm: 0.8125rem;           /* 13px — 紧凑表格、泳道行、工具入参 */
  --text-base: 0.875rem;          /* 14px — 主 UI 文本、Assistant 正文 */
  --text-md: 1rem;                /* 16px — 面板标题、抽屉标题 */
  --text-lg: 1.125rem;            /* 18px — 关键数值读数 */
  --leading-tight: 1.3;
  --leading-normal: 1.55;
  --leading-code: 1.48;
  --measure-prose: 72ch;          /* Assistant Markdown 正文最大阅读行宽 */

  /* === 6. Spacing & Density Dials === */
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;

  /* 默认信息密度：Comfortable（可一键切换 Compact） */
  --lane-height: 64px;
  --stream-font-size: 0.875rem;   /* 14px */
  --panel-pad: 12px;
  --header-height: 48px;
  --health-strip-height: 64px;
  --topology-bar-height: 72px;

  /* === 7. Radii, Motion & Elevation === */
  --radius-xs: 2px;               /* 徽标、进度条 */
  --radius-sm: 4px;               /* 按钮、输入框、代码槽 */
  --radius-md: 6px;               /* 弹窗、抽屉、工具卡片 */
  --shadow-popover: 0 8px 24px rgba(0, 0, 0, 0.48);
  --shadow-drawer: -8px 0 32px rgba(0, 0, 0, 0.56);

  --dur-fast: 140ms;              /* 按钮反馈、行悬停、关闭退出 */
  --dur-base: 220ms;              /* 抽屉滑入、折叠展开 */
  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);

  /* Z-Index Scale */
  --z-base: 0;
  --z-sticky: 10;
  --z-header: 20;
  --z-popover: 40;
  --z-drawer: 100;
  --z-modal: 200;
  --z-toast: 300;
}

/* 高并发紧凑模式（16~32 路并发时一键切换） */
[data-density="compact"] {
  --lane-height: 48px;
  --stream-font-size: 0.8125rem;  /* 13px */
  --panel-pad: 8px;
}

/* 专注模式（F 键切换：收起健康条与拓扑概览，流式详情最大化） */
[data-focus-mode="true"] {
  --health-strip-height: 0px;
  --topology-bar-height: 0px;
}

/* 严格遵循系统减弱动态效果 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

### 2.2 Worker 8 态视觉双编码表（绝不单靠颜色传递信息）
每个状态必须同时绑定 **色值 Token + 独立几何 SVG 图标（14×14, 1.5px stroke）+ 明确状态文本**：

| 状态枚举 (`status`) | 语义色 Token | 几何 SVG 形态 | 显示文案 | 动画约束（`reduced-motion` 时静止） |
|---|---|---|---|---|
| `idle` | `--signal-idle` | 空心圆环 `○` | `Idle` | 无动画 |
| `queued` | `--signal-queued` | 虚线环/沙漏 | `Queued` | 无动画（显示 `#Q1` 队位） |
| `thinking` | `--signal-cyan` | 双波纹弧线 | `Thinking` | 1.8s 低频呼吸透明度 `0.45↔1.0` |
| `tool-running` | `--signal-teal` | 终端指令框 `>_` | `Running tool` | 左侧 2px 细进度条缓步滑移 |
| `awaiting-approval` | `--signal-amber` | 实心菱形警示盾 | `Needs approval` | 左侧 3px 琥珀色实线常亮 + 徽标计数 |
| `completed` | `--signal-jade` | 对勾圆标 | `Completed` | 完成后 300ms 静态定格 |
| `error` | `--signal-red` | 八角叉标 | `Error` | 无闪烁（常亮高对比边框） |
| `cancelled` | `--signal-cancelled` | 斜线禁行圆 | `Cancelled` | 无动画，标题不加删除线以保可读 |

### 2.3 图标体系规范
- 全部使用**内联 SVG Sprite**（16×16 / 20×20，`stroke-width="1.5"`, `stroke-linecap="round"`, `stroke-linejoin="round"`，参考 Phosphor 几何清晰度），严禁使用 Emoji 或外部 CDN 图标字体。
- 装饰性图标（紧邻文字标签）必须标记 `aria-hidden="true"`；纯图标按钮必须提供 `aria-label` 与键盘可见焦点环（`outline: 2px solid var(--focus-ring); outline-offset: 2px;`），命中区最小 `28×28px`（紧凑工具栏内通过内边距扩展命中区，按钮间距 `>= 8px`）。

---

## 3. 信息架构与核心视图线框

### 3.1 导航层级（单一顶层模式切换，杜绝混合导航）
为避免 `avoid-mixed-patterns` 反模式（同时混用左侧栏 + 顶栏 Tab + 底栏），全局仅保留 **1 级主模式切换**（位于 48px 顶栏左侧）：
1. **Live Operations（默认主视图）**：同屏耦合「系统健康条 + 实时拓扑与并发泳道矩阵 + 单实例流式详情」，无需跨页切换即可监控 8–32 路并发并实时介入。
2. **History & Replay（历史回放视图）**：基于 SQLite WAL 持久化的会话检索、排序表与确定性事件回放器。
3. **全局常驻浮层（不打断当前导航栈）**：右侧 **Approval Queue 滑出抽屉**（快捷键 `A`，覆盖/停靠宽度 `420px`，可在任意模式下即时审批）。

### 3.2 主视图线框（Desktop `>= 1280px` — Live Operations）

```text
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ [◉ DSH MCP Nexus]  [Live Operations] [History & Replay]   ● WS Connected · seq #4821             │ 48px Top Header
│                    Pool [█████░░░│] 5/8 (Q:2) [⚙ 8 ▾]  [◆ 2 Approvals (A)] [Compact] [Focus] [?] │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Pool: Run 5 · Queue 2 · Idle 1 / Max 8   │ Upstream 127.0.0.1:8787  ▁▂▃▂▅▃▂  P95 412ms · 429: 0  │ 64px Health Strip
│ Proc: RSS 642 MB · FD 184/4096           │ ⚠ 1 Write Conflict (/repo/api) [Filter colliding]  [▾]│ (可展开至180px)
├──────────────────────────────────────────┬───────────────────────────────────────────────────────┤
│ [Topology Flow — 72px]                   │ Session #w03 · Batch #B12 · Running tool (14.2s)      │
│  Antigravity ──▶ Gateway(Q:2│5/8) ──▶ Pool│ cwd: /repo/api [git:main ⚠ Shared]  model: deepseek  │
│  Sync: 2  Batch: 3 (B12)  Conflict: 1    │ Context: 34.2k / 128k (26.7%)  [Cancel] [Tail: ON]    │
├──────────────────────────────────────────┼───────────────────────────────────────────────────────┤
│ [All 8][Active 5][Approve 2][Err 0] [/ ] │ ┌─ ◆ Needs approval (tool: run_command) ────────────┐ │
│ ☐ Select  [Batch: All ▾]  [Cancel sel.]  │ │ cmd: cargo test --workspace --no-fail-fast          │ │ Sticky Inline
├──────────────────────────────────────────┤ │ cwd: /repo/api (⚠ w05 also active in this cwd)   │ │ Approval Banner
│ ▌BATCH #B12 (3/5 done · 1 approve) [✕]   │ │ [Allow once (Y)]  [Reject once (N)]  [Policy...]  │ │ (仅当选中的实例
│ │☐ [◆] #w03 Needs approval  Batch   14s  │ └─────────────────────────────────────────────────────┘ │  待审批时置顶)
│ │  /repo/api ⚠  tool: cargo test...      │ [Prompt][Thinking ▾][Assistant][Tools][Usage] [Search]│
│ │☐ [>_] #w05 Running tool   Batch   11s  ├───────────────────────────────────────────────────────┤
│ │  /repo/api ⚠  edit_file src/main.rs    │ ▸ Prompt (4 lines)                          seq #4780 │
│ │☐ [≈]  #w06 Thinking       Batch    8s  │ ▸ Thinking (collapsed · 412 chars · 1.9s)   seq #4781 │ Virtualized
│ │  /repo/wt-auth [wt:feat-auth]          │ ┌─ Tool: edit_file · Completed (182ms) ─────────────┐ │ 60fps Stream
│ ──────────────────────────────────────── │ │ path: src/gateway/pool.rs (+24 / -6)     [Expand] │ │ Timeline
│  ☐ [≈]  #w01 Thinking       Sync    22s  │ └─────────────────────────────────────────────────────┘ │
│    /repo/docs   "Comparing token..."     │ Assistant                                   seq #4818 │
│  ☐ [✓]  #w02 Completed      Sync    18s  │ Updated the semaphore acquisition path to preserve    │
│    /repo/cli    Done · 4.1k tok          │ FIFO ordering during dynamic capacity drain...        │
│ ── Queued (2) ────────────────────────── │ ─── Usage: 34,210 ctx · +1,120 out · 26.7% ───────────│
│  #Q1 [◌] Batch #B12 · /repo/wt-ui  (3s)  │                                                       │
│  #Q2 [◌] Sync dsh_run · /repo/web  (1s)  │            [ ↓ Resume live tail (18 new) ]            │ (上滚阅读时浮现)
└──────────────────────────────────────────┴───────────────────────────────────────────────────────┘
     Left Pane (40% resizable, min 340px)              Right Pane (60% resizable, min 480px)
```

### 3.3 右侧滑出抽屉：Global Approval Queue & Policy（420px，快捷键 `A`）
- **Tab 1 — Pending Queue (`N`)**：按 FIFO 展示跨所有 Worker 的待审批队列；每张卡片含 Worker ID、所属 `batch_id`、`cwd`（含同目录写冲突醒目标签）、等待时长计时器、完整参数预览（长命令折叠可展开）、以及 `Allow once` / `Reject once` / `Inspect` 按钮。
- **Tab 2 — Policy Rules**：查看并调整 Gateway 审批策略（默认 `ask`、只读工具白名单、拒绝规则正则）。明确与单次审批隔离，修改策略需显式点击 `Apply policy` 保存，防止误触导致高危命令自动放行。
- **安全护栏**：刻意**不提供**一键 `Allow All` 按钮（防止盲批 shell/写文件操作）；仅在顶部提供 `Reject all pending`（带二次确认）及面向同类只读工具的受控批量放行预览。

### 3.4 History & Replay 视图线框
- **顶部查询栏**：关键词全文检索（Prompt / Tool 参数 / Assistant 输出）、状态多选、模式（`Sync` / `Batch`）、`cwd` 前缀过滤、时间范围选择。
- **左/上可排序虚拟表**（遵循 `aria-sort`）：`Session ID` | `Status` | `Mode / Batch` | `cwd / Worktree` | `Started` | `Duration` | `Tokens` | `Tools`。
- **右/下回放详情面板**：复用与 Live Operations 完全一致的虚拟化事件流组件，并在顶部替换控制条为 **Replay Scrubber（事件步进器）**：支持一键跳转 `Prev tool` / `Next error` / `Jump to seq_id` 与导出完整 JSONL。

### 3.5 响应式断点规范
- `>= 1280px`（标准桌面）：双栏可拖拽分割（默认 40% / 60%，支持键盘调整宽度）+ 顶栏内联健康指标。
- `1024px – 1279px`（窄桌面 / 半屏）：左栏固定紧凑密度 `340px`，健康条折叠次要字段（点击展开完整详情）。
- `768px – 1023px`（平板 / 极窄侧窗）：自动降级为单栏 Master-Detail 切换（选中泳道后进入详情，顶部带明确 `← Back to workers` 返回条，严格保留泳道滚动位置），绝不出现水平滚动条。

---

## 4. 核心交互状态机与边界流程

### 4.1 Worker 8 态生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> queued : MCP dispatch (pool saturated)
    [*] --> thinking : MCP dispatch (slot acquired)
    queued --> thinking : Semaphore permit acquired
    queued --> cancelled : User Cancel / Batch Cancel / Timeout
    thinking --> tool_running : session/update [tool_call]
    thinking --> awaiting_approval : session/request_permission
    thinking --> completed : Final response + exit 0
    thinking --> error : Process crash / Upstream 5xx/429 exhausted
    thinking --> cancelled : User Cancel (SIGTERM->SIGKILL)
    tool_running --> thinking : tool_call_update [completed/failed]
    tool_running --> awaiting_approval : Nested permission request
    tool_running --> error : Fatal tool/process error
    tool_running --> cancelled : User Cancel
    awaiting_approval --> tool_running : Approved (allow-once)
    awaiting_approval --> thinking : Rejected (reject-once, agent adapts)
    awaiting_approval --> cancelled : User Cancel (auto-expires approval)
    completed --> [*]
    error --> [*]
    cancelled --> [*]
```

### 4.2 WebSocket 断线重连与 `Last-Event-ID` 补帧状态机

```mermaid
stateDiagram-v2
    [*] --> hydrating : Page load (GET /api/snapshot)
    hydrating --> connected : WS open (?last_event_id=snapshot_seq)
    connected --> reconnecting : WS close / heartbeat timeout (>15s)
    reconnecting --> resyncing : WS re-opened (send last_seq_id)
    resyncing --> connected : Replay delta flushed in 1 rAF batch
    resyncing --> hydrating : Server emits gap_exceeded (ring buffer evicted)
    reconnecting --> offline_manual : Backoff cap reached (retry button)
    offline_manual --> reconnecting : User clicks Reconnect
```

- **补帧期防误报规则**：处于 `resyncing` 阶段时，前端静默消费历史补帧事件，**不触发**新审批 Toast 弹窗或音效；仅在 `resyncing -> connected` 完成快照合并后，根据最终存活的 `pending_approvals` 集合一次性更新计数与提示。
- **断层透明提示**：若收到 `gap_exceeded`，前端立即通过 `GET /api/snapshot` 全量对齐状态，并在当前打开的详情流中插入一条中性系统分隔线：`Reconnected · Synced from snapshot (older frames available via SQLite history)`。

### 4.3 动态并发上限调低（8 → 4）优雅降容（Graceful Drain）规范
- 顶栏并发控制器支持 `1–32` 步进或输入（默认 `8`），修改后调用 `PATCH /api/config/concurrency`。
- **绝不强杀正在运行的 Worker**：若当前 `running = 8` 且用户将 `max_concurrency` 调低至 `4`：
  - Gateway 立即更新目标上限为 `4`，停止为队列发放新许可；
  - UI 水位条显示为 `Running 8 / Target Max 4 (Draining 4)`，并在 Bullet Chart 上用琥珀色虚线标出目标刻度 `4`；
  - 随着运行中任务自然结束，水位平滑回落至 `<= 4` 后自动恢复正常派发。

### 4.4 同 `cwd` 并发写冲突预警规则
- **隔离识别**：后端通过检查 `cwd` 规范路径（`canonicalize`）及 `.git` 目录（区分主仓库与 `git worktree`）为每个 Worker 打上 `workspace_key` 与 `worktree_branch` 标签。
- **两级非侵入预警**（杜绝只读场景误报疲劳）：
  1. **共享目录提示（中性 Slate 图标 `Shared cwd`）**：当 `>= 2` 个活跃 Worker 处于同一 `workspace_key` 且均仅在 `thinking` 或执行只读工具时显示，无高亮警报。
  2. **写冲突预警（信号橙 `--signal-orange` 护盾图标 + 健康条预警胶囊）**：当同一 `workspace_key` 内 `>= 2` 个活跃 Worker 中至少有 1 个正在执行/请求审批写操作或 Shell 工具（`write_file`, `edit_file`, `run_command`, `bash`, `apply_patch` 等）时触发。点击健康条预警胶囊可直接过滤出冲突泳道，便于用户快速比对并按需 Cancel。

### 4.5 破坏性操作与审批竞态防护
- **单实例 Cancel（低摩擦两步内联确认）**：首次点击 `Cancel` 按钮原地切换为高对比红色 `Confirm cancel?`（3 秒无操作自动复原，`Esc` 立即取消），不弹遮挡视线的全屏 Modal，既防误点又保证失控进程可 1 秒内急停。
- **批量 Cancel（`>= 2` 个实例或整批 `Cancel batch`）**：弹出标准原生 `<dialog>`，列出受影响的精确 Worker ID、`cwd` 与当前状态，确认后执行并附带结果汇总 Toast。
- **Cancel 与审批竞态消除**：对某 Session 发起 Cancel 后，前端立即进入乐观 `cancelling` 态并禁用该 Session 关联的所有审批按钮；若后端返回该审批因会话中止已失效（`expired_cancelled`），UI 展示中性状态更新而非红色报错。

---

## 5. 前后端强耦合数据契约（WebSocket + REST）

### 5.1 WebSocket 统一信封协议
连接地址：`ws://127.0.0.1:<port>/api/ws?last_event_id=<uint64>`

```json
{
  "seq_id": 4821,
  "ts_ms": 1766068512450,
  "type": "session_update",
  "session_id": "dsh_01JFK8A9",
  "batch_id": "batch_01JFK89Z",
  "payload": {}
}
```

#### 核心 `type` 枚举与前端可视化映射
| `type` | 触发源（Gateway / ACP / MCP） | 关键 `payload` 字段 | 前端精确渲染落点 |
|---|---|---|---|
| `session_lifecycle` | Worker 排队/启动/结束/取消/异常 | `status`, `mode` (`sync`\|`batch`), `cwd`, `workspace_key`, `worktree_branch`, `model`, `queue_rank`, `exit_reason` | 拓扑计数 + 泳道行创建/状态迁移 + 同目录冲突重算 |
| `session_update` | ACP `session/update` 事件流 | `kind` (`user_prompt`\|`agent_thought_chunk`\|`agent_message_chunk`\|`tool_call`\|`tool_call_update`\|`usage_update`), `block_id`, `delta`/`content`, `tool_call_id`, `tool_name`, `tool_status`, `args`, `result`, `usage` | 详情流 rAF 增量追加 / 同 `tool_call_id` 卡片合并更新 / 泳道摘要刷新 |
| `permission_requested` | ACP `session/request_permission` | `request_id`, `tool_name`, `summary`, `args`, `cwd`, `is_mutating`, `created_at_ms` | 顶栏审批计数 + 全局审批抽屉入队 + 详情页吸顶横幅 + 冲突升格检测 |
| `permission_resolved` | 审批完成/超时/会话取消连带过期 | `request_id`, `decision` (`allow_once`\|`reject_once`\|`policy_allow`\|`expired_cancelled`), `resolved_by` | 抽屉移出 + 横幅消失 + 流内插入决策审计条 |
| `pool_metrics` | 1Hz 定时心跳采样 | `running`, `queued`, `idle`, `max_concurrency`, `draining`, `rss_mb`, `open_fds`, `fd_limit`, `upstream_url`, `upstream_p50_ms`, `upstream_p95_ms`, `upstream_429_1m`, `upstream_err_rate_1m` | 顶栏水位条 + 健康条 Canvas 折线追加 + RSS/FD 读数 |
| `conflict_update` | Gateway 工作目录锁/冲突追踪器 | `conflicts: [{ workspace_key, cwd, severity: "shared"\|"write_risk", session_ids: [] }]` | 健康条冲突胶囊 + 对应泳道橙色护盾 |
| `sync_control` | 重连补帧控制帧 | `phase` (`replay_start`\|`replay_end`\|`gap_exceeded`), `from_seq`, `to_seq`, `dropped_count` | 重连状态机切换与断层快照兜底 |

### 5.2 REST 控制与回放 API 契约
| Method & Path | 用途 | 关键请求 / 响应约束 |
|---|---|---|
| `GET /api/snapshot` | 首次打开 / 断层兜底全量水合 | 返回 `{ snapshot_seq, config, metrics_history_60s, sessions_active, sessions_queued, pending_approvals, conflicts, gateway_meta }` |
| `GET /api/sessions` | 历史会话检索（SQLite WAL） | Query: `q`, `status`, `mode`, `batch_id`, `cwd`, `sort_by`, `sort_dir`, `limit`, `cursor` |
| `GET /api/sessions/:id/events` | 详情回放 / 后台会话历史补拉 | Query: `after_seq`, `before_seq`, `limit`（默认 200，按 `seq_id` 升序） |
| `POST /api/sessions/:id/cancel` | 取消单个运行/排队实例 | Body: `{ reason?: string }`，幂等返回 `{ session_id, status: "cancelling" \| "cancelled" }` |
| `POST /api/sessions/batch-cancel` | 批量取消选中或整个 `batch_id` | Body: `{ session_ids?: string[], batch_id?: string }`，返回逐项结果数组 |
| `POST /api/approvals/:request_id/resolve` | 响应权限审批 | Body: `{ decision: "allow_once" \| "reject_once", client_action_id: string }`（幂等防重复提交） |
| `PATCH /api/config/concurrency` | 运行时动态调整最大并发槽位 | Body: `{ max_concurrency: 1..32 }`，返回 `{ max_concurrency, running, draining }` |
| `PATCH /api/config/approval-policy` | 更新全局审批策略 | Body: `{ default_mode: "ask" \| "reject", auto_allow_read_only: boolean, allow_tools: string[], deny_patterns: string[] }` |

### 5.3 10 个 MCP 工具的可视化语义映射
- **执行派发类**：`dsh_run` → 标记 `Sync` 独立泳道；`dsh_spawn_batch` → 创建带 `batch_id` 左侧竖向括号的并发泳道组；`dsh_poll` / `dsh_wait_any` → 在对应 Batch 分组头显示轻量 `Polling / Waiting` 脉动标签（仅作只读状态标注，不污染事件流）。
- **观测治理类**：`dsh_sessions` / `dsh_status` → 与 Gateway 内存池实时同源；`dsh_history` → 与 History & Replay 共享 SQLite WAL；`dsh_cancel` → 若由 Antigravity 侧直接调用，前端通过 `session_lifecycle` 实时同步为 `Cancelled (by Agent)`；`dsh_tools` / `dsh_models` → 展示在顶栏 Gateway Diagnostics 弹窗与详情头部模型标签中。

---

## 6. 高并发前端渲染与 60fps 性能工程规范（8–32 路并发爆发零卡顿）

当 8–32 个 `dsh --profile acp` 进程同时高频吐出 token 与 tool 输出时，常规逐帧 React/DOM 重渲染必然引发主线程卡死（>16ms/frame）。实现层必须严格遵守以下 5 条硬指标：

1. **rAF 帧批处理与增量合并（Single Flush per Frame）**：
   - WebSocket `onmessage` 严禁直接触发 UI 组件重渲染。所有入站帧仅推入内存队列 `incomingQueue[]`。
   - 启动唯一 `requestAnimationFrame` 消费者：每帧最多消费一次队列；对同一 `(session_id, block_id)` 的连续 `agent_message_chunk` 与 `agent_thought_chunk` 先在纯 JS 中完成字符串拼接合并，再执行**单次批量状态提交**，将每秒上千次 WS 帧压缩为 `<= 60` 次/秒的确定性 DOM 更新（且非当前选中 Session 仅更新泳道摘要，不触发详情区重算）。
2. **双层虚拟滚动（Virtualized Rendering）**：
   - **泳道列表**：采用固定行高（`64px` Comfortable / `48px` Compact）虚拟列表，确保 32 路活跃 + 上百条已完成/排队记录时 DOM 节点恒定 `< 30` 个。
   - **详情事件流**：采用动态行高缓存虚拟列表（`overscan = 8` 块，使用 `ResizeObserver` 仅观测视口内已挂载项），严禁全量挂载上千条事件块。
3. **高频推理与长内容默认折叠 + 按需展开**：
   - `agent_thought_chunk` 推理块：当活跃并发数 `>= 4`（或用户开启自动折叠）时，默认折叠为单行实时进度条（`Thinking · 1,420 chars · 3.2s`），点击后瞬间展开完整内容；避免推理文本瀑布刷屏挤占有效输出。
   - `tool_call` 出入参截断：超过 `20` 行或 `4 KB` 的工具输出默认渲染「前 12 行 + `[Expand 1,420 lines / 84 KB]` + 后 6 行」轻量纯文本预览；完整原始文本仅保存在 JS 内存字符串中，点击展开后再分块渲染，杜绝万行日志瞬间炸毁浏览器排版引擎。
   - Markdown 增量解析节流：流式输出中的 `agent_message_chunk` 限制每 `100ms` 重新解析一次 Markdown AST，中间帧直接以等宽/正文纯文本追加（防止未闭合代码块反复重绘）。
4. **Canvas 遥测图表与定长环形缓冲**：
   - 上游 LLM 代理延迟/429 折线图使用 `<canvas>`（按 `devicePixelRatio` 缩放），数据底层采用 `300` 槽位定长环形数组（覆盖最近 5 分钟 @ 1Hz），每 1 秒重绘一次，零 SVG DOM 增删开销；同时提供 Pause 按钮与无障碍数值摘要。
5. **浏览器内存上限与智能跟尾（Tail Lock）**：
   - 后台未选中 Session 在前端内存中仅保留最近 `5,000` 条事件或 `4 MB` 文本预算，超限淘汰最旧块并在用户切换并向上翻阅时通过 `GET /api/sessions/:id/events?before_seq=...` 透明补拉。
   - **严禁劫持用户滚动条**：详情流默认开启 `Follow tail`；一旦用户手动向上滚动超过 `24px`，立即暂停自动贴底并在底部浮现 `↓ Resume live tail (N new)` 胶囊按钮，点击或滚回底部自动恢复。

---

## 7. 强制 3 轮 UX 与交互逻辑审查记录（完整书面留痕）

> 以下完整记录从初版草案（v0.1）到本定稿（v1.0）连续 3 轮独立审查的真实问题发现、删改决策与最终落地结果。

### 第 1 轮审查：组件存在理由审查（砍除冗余与装饰）
**审查准则**：逐一审问初版 v0.1 的每个面板、图表、按钮、指示灯与弹窗——*“如果没有它，用户会失去什么不可替代的决策能力？”*

| 审查对象（v0.1 草案） | 发现问题 | 删改 / 重构决策 | 修订后结果（v1.0 定稿） |
|---|---|---|---|
| **1. 全屏力导向节点拓扑画布（Force-Directed Graph）** | 8–32 个节点加连线物理弹跳虽有“科技感”，但节点文字严重重叠、`cwd` 与当前工具不可读，且持续消耗 CPU/GPU，完全无法支撑高并发快速扫描 | **彻底砍除**力导向图；重构为「72px 确定性流向拓扑条 + 虚拟化并发泳道矩阵」 | 拓扑条清晰表达 `Antigravity → Gateway(Q/Sem) → Pool` 三级瓶颈，泳道矩阵提供可排序、可勾选、高可读的逐实例扫描体验 |
| **2. 顶栏下方 4 张大号 KPI 统计卡片（总运行数 / 成功率 / 累计 Token / 估算费用）** | 典型通用 SaaS 仪表盘模板，占据 140px 宝贵首屏垂直空间，且历史累计数字在实时排障时无决策价值，与健康仪表盘重复 | **删减并合并**：移除 4 张大卡片，将真正影响实时决策的 4 项指标压入单行 `64px` 系统健康条 | 首屏多出 `> 120px` 给泳道与流式详情；历史统计归位至 History & Replay 视图 |
| **3. 多实例浮动小窗（Mini-Terminal Popouts）** | 试图让用户同时拖出 4 个小窗口看输出，在 8 路并发下会迅速演变为窗口遮挡灾难与焦点混乱 | **砍除多浮动窗**；改用单焦点高密度详情区 + 泳道行内 1 行实时微摘要 + `J`/`K` 瞬时切换 | 用户通过泳道余光即可感知全局异动，按 `J`/`K` 0ms 切入详情排障，无窗口管理心智负担 |
| **4. 实时 Token 构成环形饼图（Donut Chart）** | 违反 `no-pie-overuse` 原则，且用户不关心 Prompt/Output 的扇形比例，真正需要决策的是“当前实例上下文快爆了没有” | **砍除饼图**；替换为实例头部的线性 Context 水位条（`34.2k / 128k · 26.7%`，超过 85% 转琥珀色） | 空间缩减 90%，直接触发“提前总结或拆分任务”的明确决策 |
| **5. 全局一键「Allow All」审批按钮** | 在多 Worker 混跑场景下，一键全放行极易把某个隐藏的破坏性 `rm` / `git reset` 命令一并误放行 | **砍除盲目 Allow All**；仅保留单条清晰确认、只读白名单策略以及安全方向的 `Reject all pending` | 兼顾高并发审批效率与本地文件系统安全底线 |
| **6. 顶栏独立「Raw JSON-RPC」导航标签页** | 95% 运维时间不需要看原始 JSON 协议帧，单独占一个一级导航分散注意力 | **降级为渐进披露**：移除顶栏标签，改为详情流每条事件块内的可选 `Raw` 展开开关 | 主导航精简至仅 2 项（Live Operations / History & Replay），调试能力不丢失 |

---

### 第 2 轮审查：用户视角逻辑矛盾检查（7 大高频高压场景压测）
**审查准则**：代入真实高并发操作流，逐项排查状态机矛盾、交互死锁、视线撕裂与不可逆误操作隐患。

| 高压压测场景 | 发现的逻辑矛盾 / 隐患 | 重构决策与状态机修复 | 修订后结果（v1.0 定稿） |
|---|---|---|---|
| **场景 A：同时派发 8 个实例，其中 2 个卡在 `awaiting-approval`** | 矛盾：若审批仅显示在选中实例详情中，用户看 #w01 时完全看不到 #w06/#w07 阻塞；若强制弹 Modal，则会打断正在阅读 #w01 的思路并劫持键盘 | 建立**三点联动、零焦点劫持**机制：顶栏常驻琥珀色审批计数胶囊（`role="status"`）+ 全局滑出审批抽屉（`A`）+ 选中该实例时的详情吸顶横幅 | 既保证 1 秒内发现任意阻塞审批，又可在不丢失当前详情阅读位置的前提下集中批复 |
| **场景 B：实例正在流式输出且挂着待审批时被 Cancel** | 竞态死锁：用户刚点 Cancel，100ms 后在审批抽屉又误点 `Allow once`，后端返回 404/409 触发红框报错，或审批卡片僵死留在队列里 | 明确 Cancel 优先级高于审批：发起 Cancel 瞬间前端进入乐观 `cancelling` 态，立即锁定该 Session 关联的审批按钮；后端下发 `permission_resolved(expired_cancelled)` | 审批卡片平滑移除并提示中性文案“审批已关闭（会话已取消）”，消除竞态报错 |
| **场景 C：页面刷新或 WebSocket 断线重连 + `Last-Event-ID` 补帧** | 矛盾 1：重放 300 条旧帧时若每条都走实时提示，会疯狂弹过期的审批通知；矛盾 2：若断线过久 Gateway 环形缓存已覆盖旧 `seq_id`，增量补帧会造成静默丢帧 | 引入 `resyncing` 状态：补帧期静默抑制 Toast 并合并为单次 rAF 提交；新增 `gap_exceeded` 控制帧，触发 `GET /api/snapshot` 全量重水合并插入透明断层分隔线 | 断线重连 100% 状态一致、不误报、不静默丢数据 |
| **场景 D：8 路全速运行中，将并发上限临时从 `8` 调低至 `4`** | 矛盾：若调低瞬间强杀 4 个运行中 Worker 会直接毁掉正在写代码的任务；若禁止在运行时调低，用户又无法给电脑降载 | 明确定义 **Graceful Drain（优雅降容）** 语义：运行中 8 路继续执行至结束，信号量停止放行新任务，水位条显式标注 `Running 8 / Target Max 4 (Draining 4)` 与目标虚线刻度 | 既支持随时安全降载限流，又零任务损毁 |
| **场景 E：多个实例共享同一 `cwd`（未做 Git Worktree 隔离）** | 矛盾：若只要同目录就标红报警，两个只读调研 Agent 会引发持续误报（狼来了效应）；若不提醒，两个写代码 Agent 互相覆写文件会造成灾难 | 设计**两级冲突分层**：同 `workspace_key` 均只读时仅标中性 `Shared cwd` 图标；一旦任一实例发起/请求写文件或 Shell 工具，立即升格为信号橙 `Write Conflict` 预警并支持一键筛选冲突组 | 精准告警、零狼来了噪音、一步定位冲突双方 |
| **场景 F：`dsh_spawn_batch` 批处理任务与同步 `dsh_run` 混跑** | 视线撕裂：平铺列表无法分辨哪 5 个 Worker 属于同一次批处理、哪 1 个是紧急同步调用，也无法精准只取消某一批任务 | 泳道列表支持按 `batch_id` 自动折叠/聚合视觉左边框，展示批进度（`3/5 done`）与专属 `Cancel batch` 按钮；同步任务清晰标注 `Sync` 独立展示 | 批量与同步互不干扰，归属一目了然 |
| **场景 G：Cancel 单个失控进程 vs 批量 Cancel 的操作安全平衡** | 矛盾：单点直接杀进程容易手滑毁掉 10 分钟推理；但每次点单个 Cancel 都弹居中大确认框又太慢、妨碍应急止损 | **分级防误触**：单实例 Cancel 采用原地 2 步内联确认（`Cancel` → `Confirm cancel?`，3s 自动复原，`Esc` 取消）；批量 Cancel（`>= 2` 实例）强制弹出列出精确 ID 与 `cwd` 的 `<dialog>` 确认框 | 既杜绝误触，又保留 1 秒级应急急停手感 |

---

### 第 3 轮审查：长时间盯屏舒适度、无障碍与新手引导检查
**审查准则**：审查连续盯屏 4–8 小时的视觉疲劳、WCAG 2.2 AA 合规性、键盘流效率及首次启动空态引导。

| 审查维度 | 发现问题（v0.2） | 修订决策 | 修订后结果（v1.0 定稿） |
|---|---|---|---|
| **1. 暗色眼部疲劳与对比度合规** | 自动生成的 `#00FF41` 荧光绿与纯黑 `#000` 对比过于刺眼，易诱发深色散光光晕；次要灰字与控件边框在深底上易低于 WCAG 基准 | 改用柔和碳蓝底色 `#0B0F14` / `#111720` + 降饱和信号色；用脚本逐项核算全部 Token 对比度 | 所有文本对比度均 `>= 5.90:1`（主文本 `15.25:1`，超 WCAG AA 4.5:1），控件边框 `>= 3.28:1`（超 WCAG 1.4.11 3:1），焦点环 `8.40:1`（达 WCAG 2.2 AAA） |
| **2. 信息密度调节与阅读专注度** | 8 路并发时用户想看清代码细节，32 路并发时又嫌行太高扫不全；长段 Assistant 输出铺满 1600px 宽屏导致扫行疲劳 | 新增顶栏一键密度切换（`Comfortable 64px/14px` ↔ `Compact 48px/13px`）+ `F` 键专注模式（隐藏健康条与拓扑条）；Assistant 正文强制 `max-width: 72ch`，代码块与工具 Diff 保留全宽 | 兼顾 32 路全局俯瞰与单实例深度阅读舒适度 |
| **3. 键盘快捷键与 IME 输入法防冲突** | 缺少统一快捷键导致高频审批与切换全靠鼠标；自定义快捷键若未拦截中文输入法 `isComposing` 会在打字时误触发审批或跳转 | 制定无冲突单键导航（`J`/`K` 切泳道、`A` 开审批抽屉、`F` 专注、`T` 跟尾、`/` 搜索、`?` 速查、`Esc` 关闭），所有快捷键在焦点位于输入框或 `event.isComposing === true` 时自动让步 | 全键盘流畅操作，零输入法/浏览器原生快捷键冲突 |
| **4. 首次打开空态与降级故障引导** | 初版空态仅显示空白表格 + `No active workers`，新手不知 Gateway 是否已就绪、上游代理通不通、如何验证触发 | 设计**无侵入自检空态（非弹窗式强制 Tour）**：展示实时自检条（`Gateway 127.0.0.1:<port> Ready`、`8 Slots Idle`、`Upstream 127.0.0.1:8787 Healthy (42ms)`、`SQLite WAL OK`）+ 一行可复制的 MCP 联调提示；首条 Worker 事件到达时自动无感退场 | 首次打开 3 秒建立确定性掌控感；上游宕机或 429 时直接给出准确地址、错误码与排查动作 |
| **5. 屏幕阅读器与动效减敏** | 高频流式输出若误用 `aria-live="assertive"` 会轰炸读屏器；呼吸动画未适配系统动效偏好 | 严格限定仅审批队列汇总与断线恢复使用单一 `role="status" aria-atomic="true"` 播报完整语义短语（如 `2 permission requests awaiting approval`）；全局 CSS 强制接入 `@media (prefers-reduced-motion: reduce)` | 完整达标 WCAG 2.2 AA 及现代工程无障碍标准 |

---

## 8. 交付给实现侧的验收核对清单（Definition of Done）

DeepSeek Harness 在实现前端与 Rust Gateway 接口时，须逐条核验以下硬性指标：
- [ ] **零外网依赖**：页面在断网纯 `127.0.0.1` 环境下 `0` 个外部 HTTP 请求（无 Google Fonts、无外部图标 CDN、无任何华为生态依赖）。
- [ ] **零 Emoji 图标**：全站所有状态与按钮均采用统一内联 SVG Sprite，且满足颜色 + 形状 + 文字三重可辨识性。
- [ ] **Tokens 唯一来源**：所有颜色/字号/间距/圆角均引用第 2.1 节 `:root` CSS Variables，支持 `[data-density="compact"]` 与 `[data-focus-mode="true"]`。
- [ ] **60fps 高并发抗压**：模拟 16 路并发持续流式输出（每路 40 chunks/s）时，主线程帧率稳定 `>= 55fps`，滚动详情无掉帧，向上翻阅绝不强制回弹底部。
- [ ] **全状态机闭环**：验证 8 态迁移、审批/Cancel 竞态、并发上限 `8 → 4` 优雅 Drain、同 `cwd` 写冲突两级升格、断线重连 `Last-Event-ID` 补帧与 `gap_exceeded` 快照兜底均严格符合第 4–5 节契约。
- [ ] **可访问性底线**：全流程可纯键盘操作（`Tab` / `J` / `K` / `A` / `F` / `Esc`），焦点环清晰无遮挡，`<dialog>` 正确捕获与归还焦点，`prefers-reduced-motion` 生效。
