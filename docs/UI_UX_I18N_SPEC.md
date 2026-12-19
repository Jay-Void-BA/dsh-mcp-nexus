# DSH MCP Nexus — 关系树主视图升级、中/英双语 i18n 规格书与 Safari 真机 7 项 UI Bug 修复规范（定稿）

> **文档状态**：Final / 经 3 轮强制 UX 与交互逻辑审查定稿  
> **基准文档**：增量升级自 [`docs/UI_UX_SPEC.md`](./UI_UX_SPEC.md)（v1.0）  
> **核心升级范围**：
> 1. **主关系视图升级**：Live Operations 默认采用 **`Antigravity → DSH` 关系树图（点击子分支查看详情）**，一次性根治横向拓扑条腰斩与泳道拥挤重叠；
> 2. **全量中/英双语 i18n**：零外部依赖纯 TypeScript 强类型 `zh-CN` / `en` 双语体系与暗色 CJK 排版校准；
> 3. **Safari 真机 7 项 UI Bug 全根治**：逐行溯源至 Rust (`src/acp.rs`) 与前端源码的精确修复契约。  
> **部署与离线红线**：Rust 单二进制内嵌静态 Web 控制台（`http://127.0.0.1:3081/`），**严格零外网 CDN 请求、严禁引入外网字体/图标包、严禁引入华为生态字体/图标/CDN 依赖**。

---

## 1. 产品定位澄清、设计原则与技能检索审计

### 1.1 明确产品定位（中/英双语统一口径）
所有树图根节点标识、空态自检页、页面 `<title>` 与帮助说明必须清晰传达系统真实架构——**MCP 是高并发桥接层，实际执行任务的是树下各个 DSH 子分支**：

- **简体中文 (`zh-CN`)**：`dsh-mcp-nexus` 是**高并发 MCP 桥接网关与本地实时观测控制台**，用于调度、观测与治理底层多进程 **DeepSeek Harness (`dsh`)** Worker 池。
- **English (`en`)**：`dsh-mcp-nexus` is a **high-concurrency MCP bridge gateway and local observability console** orchestrating multi-process **DeepSeek Harness (`dsh`)** workers.

### 1.2 本地技能检索审计记录（如实留痕，零编造）
在撰写本规格书前，已在沙箱内执行 `ui-ux-pro-max` 本地检索脚本并结合 `frontend-design` 反模板原则校准：

| 检索指令 | 命中数 | 关键采用项 | 工程化落地校准 |
|---|---:|---|---|
| `search.py "internationalization bilingual typography language switcher console" --domain ux` | 3 | Result #1 `Line Length`（正文 65–75 字符行宽）、Result #2 `Line Height`（正文 1.5–1.75 行高）、Result #3 `Contrast Readability`（文本高对比度） | 未命中专门的“语言切换器组件”条目（如实标注）；语言切换器形态、IME 防误触与暗色 CJK 排版依据 `ui-ux-pro-max` 优先级表 §1/§4/§5/§6 与 `frontend-design` 克制原则给出工程降级规范 |
| `search.py "badge chip label wraps" --domain ux` | 3 | Result #1 `Compact Label Overflow`（徽章/胶囊保持单行，仅裁剪不可预测值并向键盘/鼠标/触控暴露完整值）、Result #2 `Contextual Live Badge Updates`（单一原子 `role="status"` 播报上下文短语而非裸数字）、Result #3 `Input Labels`（输入框必须有可见标签） | 直接用于约束 8 态 Worker 徽章、Draining 胶囊、顶栏 `EN \| 中` 切换器以及关系树 2 行分支节点的防折行/防裁切规则 |

### 1.3 视觉克制红线（`Precision Telemetry Console`）
- **正交直角工程树枝，拒绝花哨力导向图**：树图采用清晰的正交直角（90°）SVG/CSS 结构枝干线与固定高度虚拟列表，确保 8–32 路高并发下零重叠、零 CPU 抖动、60fps 稳定渲染。
- **零国旗 Emoji**：语言切换绝不使用 🇨🇳/🇺🇸 国旗 Emoji。
- **零外部字体/图标 CDN / 零华为生态依赖**：中文字体完全采用本机离线系统黑体优雅降级；所有图标采用内联 SVG Sprite。

---

## 2. 核心交互升级：`Antigravity → DSH` 关系树主视图（Click-to-Inspect）

### 2.1 全局主视口布局结构（Live Operations）
彻底移除被腰斩的 72px 横向 3 格拓扑条，保留全宽刚性 **64px `HealthStrip`**，将左侧 40% 面板升级为 **`Antigravity → DSH` 关系树**，右侧 60% 面板保持 **所选 DSH 子分支完整实时通信流**：

```text
┌───────────────────────────────────────────────────────────────────────────────────────────────────┐
│ [◉ DSH MCP Nexus]  [实时运行][历史回放]  [◆ 2 待审批 A]  最大并发 [- 8 +]  [紧凑|舒适] [专注 F] [EN|中] │ 48px 顶栏
│                                                                                   ● 已连接 #1,647 │
├───────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Worker 池 运行 5 · 排队 2 · 空闲 1 / 上限 8 [█████░░░│]  RSS 642 MB · FD 184/4096                 │ 64px 全宽健康条
│ 上游代理 127.0.0.1:8787 ● 正常  ▁▂▃▂▅▃▂  P95 412ms · 429: 0      [🛡 写冲突 1] [▾]                 │ (flex: 0 0 64px)
├───────────────────────────────────────────┬───────────────────────────────────────────────────────┤
│ [筛选 ID/目录/模型/提示词 (/)] [重置] [取消已选] │ dsh_8a0ce2a7 [📋]  ≈ 推理中  [批量 #B12]  [取消整批][取消] │
│ 全部状态 · 仅看写冲突       5 运行 · 2 排队    │ /repo/api · baoma/deepseek-chat        34.2k/128k 27% │
├───────────────────────────────────────────┼───────────────────────────────────────────────────────┤
│ ┌─ [◉] Antigravity 主代理                  │ ┌─ ◆ 等待审批 · run_command ────────────────────────┐ │
│ │   MCP Bridge · dsh-mcp-nexus            │ │ cargo test --workspace  · /repo/api · 写冲突风险     │ │
│ │   ● 正常 · 5/8 槽位 · 排队 2 · 1.2 次/分  │ │ [单次允许]  [单次拒绝]  [打开队列]                  │ │
│ └─┬───────────────────────────────────────│ └─────────────────────────────────────────────────────┘ │
│   ├─ [▾] Batch #B12   已完成 1/3 · ◆1 · [取消]│ ▸ 提示词                               seq #4780      │
│   │  ├─┃ [☐][◆] dsh_8a0ce2a7   等待审批  14s│ ▸ 推理过程 · 412 字符 · 1.9s            seq #4781      │
│   │  │ ┃   …/repo/api · cargo test  🛡 27%│ ┌─ 工具调用 · read · 已完成 (42ms) ──────────────────┐ │
│   │  ├─  [☐][>_] dsh_3f91b0c2  执行工具  11s│ │ args: { "file_path": "web/src/App.tsx" }          │ │
│   │  │     …/repo/api · edit_file   🛡 18%│ │ result: "1: import { useCallback... (已解析完整输出)"│ │
│   │  │     ↳ subagent: reviewer (可选预览) │ └───────────────────────────────────────────────────┘ │
│   │  └─  [☐][✓] dsh_c4129e01   已完成   8.2s│ 助手输出                                seq #4818      │
│   │        …/wt-auth · Done          41%  │ 已更新信号量获取路径与 ACP 输出字段解析...               │
│   ├─ [☐][≈] dsh_9b01fa44 [同步] 推理中   22s│ ─── 用量统计: 34,210 / 128,000 (26.7%) · +1,120 out ── │
│   │        …/repo/docs · "对比 token..."  │                                                       │
│   └─ [☐][◌] dsh_55e2d019 [同步] 排队中   #Q1│              [ ↓ 恢复实时跟尾 (+18 新) ]                │
│            …/repo/web · 等待并发槽位        │                                                       │
└───────────────────────────────────────────┴───────────────────────────────────────────────────────┘
     左栏：Antigravity → DSH 关系树 (40%, min 340px)       右栏：选中 DSH 子分支详情流 (60%, min 480px)
```

### 2.2 树节点 4 层级规范与可视化语义

| 层级 | 节点类型 | 结构内容与视觉规范 | 交互行为 |
|---|---|---|---|
| **L0 根节点** | `Antigravity 主代理` (`Antigravity Coordinator`) | 固定置顶于树顶（高度 `54px`）：左侧 Agent 几何图标 + 标题 `Antigravity 主代理` + 副标签 `MCP Bridge · dsh-mcp-nexus`；第 2 行展示紧凑汇总读数：`[● 状态] · {running}/{max} 槽位 · 排队 {queued} · {rate} 次/分` + 右侧一键 `全部展开/折叠` 切换按钮（仅当存在 Batch 时显示） | 点击节点行切换“全部展开/折叠 Batch”；**不清空**右侧当前正在查看的 DSH 详情流，避免操作员查看日志时误触丢上下文 |
| **L1 分组节点** | `Batch` 并发批次（`dsh_spawn_batch`） | 高度 `36px`，从 L0 垂直主干引出直角枝干（`├─` / `└─`）；左侧折叠箭头 `[▾/▸]` + Batch 图标 + 短批次号 `Batch #B12`；右侧紧凑显示：`已完成 {done}/{total}` + **向上透传的待审批琥珀徽章**（`◆ {n}`，折叠态下依然高对比常亮！）+ **向上透传的写冲突橙色小盾**（若组内任一子节点存在 `write_risk`）+ `取消整批` 按钮 | 点击折叠箭头或整行展开/收起子分支；点击 `取消整批` 弹出原生 `<dialog>` 确认框；键盘 `←` 折叠、`→` 展开 |
| **L1 / L2 叶子分支** | 单个 DSH Worker 实例（`Sync` 挂在 L0 下；`Batch` 子任务挂在 L1 Batch 下） | 虚拟化定高卡片（Comfortable `64px` / Compact `48px`），**严格 2 行结构化布局**（彻底消灭横向 7 列硬挤与重叠！）：<br>• **树枝连线区**：正交直角枝干（L1 缩进 `18px`，L2 缩进 `38px`）；**当前选中分支的整条激活路径（从 L0 → 父 Batch → 当前叶子）枝干线高亮为 `--signal-cyan`（`2px` 实线），若该分支正处于 `awaiting-approval` 则高亮 `--signal-amber`**；<br>• **勾选框（`16px`）**：用于批量选择同批次会话；<br>• **卡片第 1 行（身份 + 状态 + 唯一耗时）**：`[8态几何图标]` `[短 session_id 或任务标题，flex:1; min-width:0; ellipsis，hover 显示完整 ID]` `[同步 标签(仅 Sync)]` `[#Q1 队位(仅 Queued)]` — 右对齐：`[8态状态文案(不换行)]` `[唯一耗时如 49.5s (tabular-nums)]`；<br>• **卡片第 2 行（工作区/活动 + 风险/上下文）**：`[cwd 末段路径（如 …/dsh-mcp-nexus）· 当前工具名或 1 行摘要，flex:1; min-width:0; ellipsis]` — 右对齐：`[待审批徽章]` `[写冲突盾/共享目录]` `[上下文百分比，仅 context_limit > 0 时显示]` | **点击即查看（Click-to-Inspect）**：立即高亮从根节点到该子分支的树枝路径，右侧详情区 0ms 切换展示该 DSH 实例完整实时流；支持键盘 `J / K` 上下巡检 |
| **L3 可选子分支预览** | DSH 内部 `subagent` 嵌套调用（可选轻量增强） | 当某 DSH 会话的 `active_tool` 或最近 `tool_call` 名匹配 `subagent` / `subagent_fork` / `invoke_subagent` 时，在叶子卡片底部（或选中态树枝下方）挂出 1 行只读二级微分支 `↳ subagent · <role/name>`（无需改动 Rust 后端协议） | 点击自动定位到详情流中对应 `tool_call` 块 |

### 2.3 树图高并发稳定性与联动规则
1. **确定性零抖动排序（8–32 路高频吐字绝不乱跳）**：
   - Batch 分组按 `created_at_ms` 降序排列（最新批次在顶部），`batch_id` 字典序兜底；
   - Batch 内部子节点与直接挂载的 Sync 节点按 `started_at_ms` 升序排列（排队态按 `queue_rank` 升序），`session_id` 兜底；
   - **严禁**按 `updated_at_ms` 实时重排，确保多路高速吐 token 时鼠标点击子分支绝不发生“刚要点击行就飞走”的灾难。
2. **筛选/搜索/审批跳转自动展开父分支**：
   - 当用户通过搜索框筛选、点击健康条“写冲突”胶囊、或从审批抽屉点击 `定位会话 (Inspect)` 时，若命中的 DSH 子节点位于已折叠的 Batch 下，树图**自动展开**其父 Batch 并滚动定位该子分支到视口内。
3. **无障碍树形语义（ARIA Tree Pattern）**：
   - 树容器采用 `role="tree"`，Root/Batch 节点带 `role="treeitem" aria-expanded={...}`，叶子分支带 `role="treeitem" aria-selected={isSelected}`；
   - 保留固定行高虚拟化投影（将展开的树平铺为 `TreeRow[]` 计算 `offset` 与 `height`），32 路活跃 + 100 条历史记录下 DOM 节点恒定 `< 35` 个。
4. **空态连续性**：
   - 当 `sessions.length === 0` 时，右侧与主区展示 `EmptyReadiness` 自检页，顶部标题栏直观呈现 `Antigravity 主代理 → MCP Bridge (dsh-mcp-nexus) → 等待首个 DSH 子分支` 架构图式，与有任务时的树图形成无缝心智衔接。
5. **键盘流完整对齐**：
   - `J / K`：在当前可见的 DSH 叶子分支间顺滑上下切换（跳过折叠隐藏的子节点）；
   - `←`：焦点在已展开的 Batch 节点时将其折叠；焦点在 Batch 下叶子分支时折叠其父 Batch 并将焦点移至父 Batch；
   - `→`：焦点在已折叠的 Batch 节点时将其展开；
   - `Enter / Space`：激活选中叶子分支或切换 Batch 展开。

---

## 3. 语言策略、自动检测与零中断切换契约

### 3.1 支持语言与默认检测顺序
仅支持两种强校验语言枚举：
```ts
export type Locale = "zh-CN" | "en";
export const LOCALE_STORAGE_KEY = "dsh_nexus_locale";
```

首次打开控制台时的确定性检测顺序（不得偏离）：
1. 读取 `localStorage.getItem("dsh_nexus_locale")`（包裹在 `try/catch` 中防隐私模式抛错）：
   - `"zh-CN"` → `"zh-CN"`；
   - `"en"` → `"en"`；
   - 其他任何非法值/空值 → 忽略并进入步骤 2。
2. 读取 `navigator.languages?.[0] ?? navigator.language ?? ""`：
   - 匹配 `/^zh\b/i`（如 `zh`、`zh-CN`、`zh-Hans`、`zh-SG`、`zh-TW`、`zh-HK`）→ 默认 `"zh-CN"`；
   - 其余全部 → 默认 `"en"`。
3. 无浏览器环境或异常 → 兜底 `"en"`。

### 3.2 首屏防闪烁同步引导脚本（`web/index.html`）
在 [`web/index.html`](file:///Users/dressshark36117/dsh-mcp-nexus/web/index.html) 现有的 `density` 同步脚本中追加语言预检测（在 React 挂载前设置 `<html lang>`，杜绝首帧字体度量跳动）：
```js
var savedLocale = localStorage.getItem("dsh_nexus_locale");
var detectedLocale =
  savedLocale === "zh-CN" || savedLocale === "en"
    ? savedLocale
    : /^zh\b/i.test((navigator.languages && navigator.languages[0]) || navigator.language || "")
      ? "zh-CN"
      : "en";
document.documentElement.lang = detectedLocale;
```

### 3.3 运行时切换零中断不变量（Zero-Disruption Invariants）
点击顶栏 `EN | 中` 切换器时，必须严格同时满足 6 条不变量：
1. **零页面刷新**：纯 React Context 切换 + 写入 `localStorage.setItem("dsh_nexus_locale", next)`。
2. **零 WebSocket 中断**：`I18nProvider` 包裹在 `ConsoleProvider` 外层，**严禁**对 `ConsoleProvider` 或 `<App />` 使用 `key={locale}`，绝不触发重连。
3. **零交互状态丢失**：当前 `mode`、`selectedSessionId`、树的 Batch 折叠/展开状态 `collapsedBatches`、多选 `selectedSessionIds`、树与详情流滚动位置 `scrollTop`、`tailLocked`、搜索框与并发步进器草稿、审批抽屉开关/展开状态、**以及正在倒计时的 2 步 Cancel 确认状态**全部 100% 保持。
4. **同步文档元信息**：即时更新 `document.documentElement.lang = locale` 与 `document.title`（`DSH MCP Nexus — 本地遥测与调度控制台` / `DSH MCP Nexus — Local Telemetry Console`）。
5. **动态视图即时重绘**：屏幕上已弹出的 Toast、系统横幅、`gap_exceeded` 系统分隔线、`<canvas>` 空态占位文案与 `aria-live` 区域立即刷新为新语言。
6. **无障碍播报与焦点稳定**：通过单一 `aria-live="polite"` 播报一次（`已切换为简体中文` / `Switched language to English`），焦点留在切换按钮本身。

---

## 4. 中英混排排版、字体栈与高密防溢出纪律

### 4.1 离线本机字体栈（零外网 / 零华为生态依赖）
统一更新 [`web/src/styles/tokens.css`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/styles/tokens.css)、[`web/src/components/types.ts`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/components/types.ts) 并清除组件内联 CSS 中缺失中文回退的硬编码 `font-family`（如 `ApprovalDrawer.tsx:298`、`HistoryReplay.tsx:432`、`SessionDetailStream.tsx:864,1205`）：

```css
:root {
  --font-sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI",
               "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC",
               "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco,
               Consolas, "Liberation Mono", "Courier New", monospace;
}
```

### 4.2 暗色模式 CJK 可读性护眼准则（`html[lang="zh-CN"]`）
针对现有组件多处 `9px`/`10px` 极小字号在深色底上易糊字的问题，制定硬性护眼规范：
- **字号底线**：所有含自然语言的微标签/徽章/小按钮统一 **`>= 11px`**；所有说明文案/副标题/页脚（`.dsn-app__help-note`、`.dsn-empty__note`、`.dsn-approval-footer`、`.dsn-approval-policy`）统一 **`>= 12px` (`var(--text-xs)`)**；正文保持 `14px`（Comfortable）/ `13px`（Compact）。
- **行高与字重**：`html[lang="zh-CN"]` 下覆盖 `--leading-normal: 1.62`、`--leading-tight: 1.38`；标题字重 `600`（避开暗色下 `700` 小号粗黑体笔画粘连），微标签 `500`，正文 `400`；中文下清除 `text-transform: uppercase` 与多余 `letter-spacing`。
- **中英混排呼吸感**：中文与英文标识符/数字相邻时统一保留 1 个半角空格（如 `并发 DSH Worker 池`、`确认取消？(3s)`）；所有数字读数、计时器、序号强制 `font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1;`。

### 4.3 翻译边界铁律（必须翻译 vs 严禁翻译）

| 类别 | 处置原则 | 精确清单 |
|---|---|---|
| **UI 壳层文案** | **100% 翻译** | 顶栏导航与控制项、健康条标签与状态、关系树节点标题/指标/操作、8 态 Worker 徽章、2 步 Cancel 与弹窗、审批抽屉标题/风险提示/按钮、历史表头与下拉文本、空态自检与联调说明、Toast/横幅、快捷键帮助、全站 `aria-label`/`title`、Canvas 空态提示、`document.title` |
| **技术标识符与原始数据** | **严禁翻译（原样保留）** | `session_id`（含短 ID `dsh_8a0ce2a7`）、`batch_id`、`cwd`、`workspace_key`、`worktree_branch`、`seq_id`（`#1647`）、10 个 MCP 工具名（`dsh_run` / `dsh_spawn_batch` / `dsh_poll` / `dsh_wait_any` / `dsh_sessions` / `dsh_status` / `dsh_history` / `dsh_cancel` / `dsh_tools` / `dsh_models`）、底层工具名（`read`/`edit_file`/`run_command`）、`provider`/`model` 名、`Raw` JSON 与键名、DSH 原始 Prompt/Thinking/Assistant/Tool 输出文本、HTTP 状态码（`403`/`409`/`429`）、`SIGTERM`/`SIGKILL`、`SQLite WAL`、`WebSocket`、`JSONL`、`RSS`、`FD`、`P50`/`P95`、`curl` 命令 |

### 4.4 关键高密组件宽度预算与防溢出规范
1. **48px 顶栏（`TopBar.tsx`）— 1280px 严格像素预算**：
   - 语言切换器采用紧凑 2 段分段控件 **`EN | 中`**（复用 `.dsn-topbar__group` 工业凹槽，每段 `26px–28px`，总宽仅 **`58px`**），位于 `Focus` 按钮右侧，**在所有响应式断点下始终可见**。
   - 降容胶囊文案从原 `Draining · 8 running / 4 target`（`~210px`）精简为 **`Draining 8→4` / `降容 8→4`**（`~92px`，完整说明放 `title` 与 `aria-label`）。
   - 在 `@media (max-width: 1380px)` 下自动隐藏 `.dsn-topbar__label`（`Max concurrency` 文字，保留步进器 `aria-label` 与 `title`），确保 1280px 英文模式下即便同时激活 `Draining 8→4` 总宽仍 `<= 1252px`，绝不挤占审批胶囊、并发控制器或连接状态！
2. **64px 健康条（`HealthStrip.tsx`）**：刚性锁定 `flex: 0 0 var(--health-strip-height, 64px); height: var(--health-strip-height, 64px); min-height: var(--health-strip-height, 64px);`，展开态 `flex: 0 0 180px; height: 180px; min-height: 180px;`；行内标签 `white-space: nowrap`，仅上游 URL 与冲突 `cwd` 允许省略号截断。
3. **8 态 Worker 徽章**：`white-space: nowrap; flex: 0 0 auto;`，取消死板的 `max-width: 105px`，由同行 ID / 路径列承担弹性裁剪。
4. **2 步内联 Cancel 确认按钮（3s 实时倒计时）**：`white-space: nowrap; font-variant-numeric: tabular-nums;`，确认态显示实时跳秒 `Confirm cancel? (3s)` → `(2s)` → `(1s)` / `确认取消？(3s)` → `(2s)` → `(1s)`，锁定最小宽度（EN `138px` / ZH `118px`）防止跳秒或切语言时按钮位移误触。
5. **审批抽屉（420px）与快捷键浮层（520px）**：操作按钮全部 `white-space: nowrap; flex-shrink: 0`；快捷键 `<dt>` 固定 `min-width: 72px; white-space: nowrap`，中英文均整齐对齐。

---

## 5. 零依赖轻量 i18n 模块工程契约（`web/src/i18n/`）

严禁引入 `i18next`、`react-intl` 等外部重型库，采用纯 TypeScript 强类型自包含实现：

### 5.1 文件结构与编译期校验契约
```text
web/src/i18n/
├── en.ts        # 基准英文字典（as const），唯一定义 TranslationKey
├── zh-CN.ts     # Record<TranslationKey, string>（缺词或多词直接 tsc 编译报错）
├── format.ts    # formatShortSessionId / formatDuration / normalizeToolStatus / 数字与相对时间格式化
└── index.ts     # detectInitialLocale / translate(locale, key, params) / I18nProvider / useI18n()
```
- **插值规则**：支持 `{count}`、`{n}`、`{running}`、`{max}`、`{sec}` 等具名占位符替换；英文单复数使用明确双键（`*.one` / `*.other`）保持 100% 静态类型安全。
- **Store 结构化消息解耦（[`web/src/types.ts`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/types.ts) + [`web/src/store.ts`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/store.ts)）**：
  - 定义 `export interface I18nRef { key: TranslationKey; params?: Record<string, string | number>; }`；
  - `Toast` / `ToastInput`、`SystemNotice`、`liveAnnouncement`、`system_divider`（携带 `code: "gap_exceeded"`）均保存结构化 `I18nRef`（保留原有 `title`/`message` 作向后兼容回退），由 React 视图层按当前 `locale` 实时渲染，彻底杜绝切换语言后残留旧语言 Toast/Banner。

### 5.2 完整核心术语中英对照表（唯一编码字典基准）

#### A. 顶栏、导航与并发治理
| 场景 | Key | English (`en`) | 简体中文 (`zh-CN`) |
|---|---|---|---|
| 页面标题 | `app.title` | `DSH MCP Nexus — Local Telemetry Console` | `DSH MCP Nexus — 本地遥测与调度控制台` |
| 主视图：实时 | `nav.live` | `Live Operations` | `实时运行` |
| 主视图：历史 | `nav.history` | `History & Replay` | `历史回放` |
| 顶栏审批胶囊 | `topbar.approvals` | `Approvals` | `待审批` |
| 最大并发标签 | `topbar.maxConcurrency` | `Max concurrency` | `最大并发` |
| 紧凑降容胶囊 | `topbar.drainingShort` | `Draining {running}→{max}` | `降容 {running}→{max}` |
| 降容详情提示 | `topbar.drainingTooltip` | `Target max {max}; {running} workers are draining naturally` | `目标上限 {max}；当前 {running} 个运行中 Worker 正在自然排空` |
| 密度：紧凑/舒适 | `topbar.density.{compact\|comfortable}` | `Compact` / `Comfortable` | `紧凑` / `舒适` |
| 专注模式 | `topbar.focus` | `Focus` | `专注` |
| 语言切换组 ARIA | `topbar.locale.aria` | `Interface language` | `界面语言` |

#### B. 8 态 Worker 状态与会话模式
| 枚举值 | Key | English (`en`) | 简体中文 (`zh-CN`) |
|---|---|---|---|
| `idle` | `status.idle` | `Idle` | `空闲` |
| `queued` | `status.queued` | `Queued` | `排队中` |
| `thinking` | `status.thinking` | `Thinking` | `推理中` |
| `tool-running` | `status.tool-running` | `Running tool` | `执行工具` |
| `awaiting-approval` | `status.awaiting-approval` | `Needs approval` | `等待审批` |
| `completed` | `status.completed` | `Completed` | `已完成` |
| `error` | `status.error` | `Error` | `异常` |
| `cancelled` | `status.cancelled` | `Cancelled` | `已取消` |
| `sync` / `batch` | `mode.{sync\|batch}` | `Sync` / `Batch` | `同步` / `批量` |

#### C. 关系树节点（`Antigravity → DSH`）、健康条与冲突
| 场景 | Key | English (`en`) | 简体中文 (`zh-CN`) |
|---|---|---|---|
| 树根节点名 | `tree.root.title` | `Antigravity Coordinator` | `Antigravity 主代理` |
| 树根节点桥接标识 | `tree.root.bridge` | `MCP Bridge · dsh-mcp-nexus` | `MCP 桥接 · dsh-mcp-nexus` |
| 树全部展开/折叠 | `tree.{expandAll\|collapseAll}` | `Expand all` / `Collapse all` | `全部展开` / `全部折叠` |
| 树根节点指标 | `tree.root.metrics` | `{running}/{max} slots · Q:{queued} · {rate}/min` | `{running}/{max} 槽位 · 排队 {queued} · {rate} 次/分` |
| 批次节点进度 | `tree.batch.progress` | `{done}/{total} done` | `已完成 {done}/{total}` |
| 批次待审批透传 | `tree.batch.approvals` | `{count} pending` | `{count} 待审批` |
| 取消整批 | `action.cancelBatch` | `Cancel batch` | `取消整批` |
| 筛选输入框占位 | `lanes.searchPlaceholder` | `Filter by id, cwd, model or prompt (/)` | `按 ID、目录、模型或提示词筛选 (/)` |
| 全部状态 / 仅看写冲突 / 重置 | `lanes.{allStatuses\|conflictsOnly}` / `action.reset` | `All statuses` / `Conflicts only` / `Reset` | `全部状态` / `仅看写冲突` / `重置` |
| 取消已选 | `lanes.cancelSelected` | `Cancel selected ({count})` | `取消已选 ({count})` |
| 健康条 Worker 池读数 | `health.poolLine` | `Run {running} · Queue {queued} · Idle {idle} / Max {max}` | `运行 {running} · 排队 {queued} · 空闲 {idle} / 上限 {max}` |
| 健康条上游状态 | `health.upstream.{healthy\|rateLimited\|unreachable\|checking}` | `Healthy` / `Rate limited` / `Unreachable` / `Checking` | `正常` / `限流 429` / `不可达` / `检测中` |
| Canvas 空态 | `health.chart.waiting` | `Waiting for upstream samples` | `等待上游延迟采样` |
| 写冲突 / 共享目录 / 只读 | `conflict.{writeRisk\|sharedCwd\|readOnly}` | `Write conflict` / `Shared cwd` / `Read-only` | `写冲突风险` / `共享目录` / `只读` |

#### D. 连接状态、详情流、审批抽屉、历史回放、空态与快捷键
| 场景 | Key | English (`en`) | 简体中文 (`zh-CN`) |
|---|---|---|---|
| WS 连接 4 阶段 | `conn.{connected\|reconnecting\|catchingUp\|disconnected}` | `Connected` / `Reconnecting` / `Catching up` / `Disconnected` | `已连接` / `重连中` / `补帧同步` / `已断开` |
| 断层分隔线 | `stream.divider.gapExceeded` | `Reconnected · Synced from snapshot (older frames available via SQLite history)` | `已重连 · 已从最新快照对齐（更早事件可在历史回放中查询）` |
| 单实例 2 步 Cancel | `action.{cancel\|confirmCancelCountdown\|cancelling}` | `Cancel` / `Confirm cancel? ({sec}s)` / `Cancelling...` | `取消` / `确认取消？({sec}s)` / `取消中...` |
| 恢复跟尾胶囊 | `stream.resumeTailCount` | `Resume live tail ({count} new)` | `恢复实时跟尾 (+{count} 新)` |
| 8 类流事件标签 | `event.kind.*` | `Prompt` / `Thinking` / `Assistant` / `Tool call` / `Tool update` / `Usage` / `Permission` / `Lifecycle` / `System` | `提示词` / `推理过程` / `助手输出` / `工具调用` / `工具更新` / `用量统计` / `权限审计` / `生命周期` / `系统事件` |
| 工具状态（枚举归一） | `tool.status.{completed\|failed\|running\|pending}` | `Completed` / `Failed` / `Running` / `Pending` | `已完成` / `失败` / `执行中` / `等待中` |
| 工具无输出说明 | `tool.noOutput` | `No output returned` | `无输出返回` |
| 审批抽屉标题与按钮 | `approval.{title\|allowOnce\|rejectOnce\|inspect\|rejectAll}` | `Approval queue` / `Allow once` / `Reject once` / `Inspect` / `Reject all pending` | `全局审批队列` / `单次允许` / `单次拒绝` / `定位会话` / `全部拒绝` |
| 审批最小权限护栏 | `approval.policyGuard` | `Least privilege · each decision applies to one request in one session. Bulk allow is intentionally unavailable.` | `最小权限原则：每次操作仅作用于单个会话的单条请求，刻意不提供一键全部放行。` |
| 审批取消锁定 | `approval.locked` | `Session is cancelling; approvals are locked` | `会话正在取消，审批操作已锁定` |
| 历史表头 7 列 | `history.col.*` | `Status` / `Session ID` / `Mode / Batch` / `cwd / Worktree` / `Started` / `Duration` / `Tokens` | `状态` / `会话 ID` / `模式 / 批次` / `目录 / Worktree` / `开始时间` / `耗时` / `Token` |
| 历史步进器 | `history.replay.{prevTool\|nextError\|jumpSeq\|go\|exportJsonl}` | `Prev tool` / `Next error` / `Jump to seq` / `Go` / `Export JSONL` | `上一工具` / `下一异常` / `跳转序号` / `跳转` / `导出 JSONL` |
| 空态标题（就绪） | `empty.headline.ready` | `Gateway ready — awaiting DeepSeek Harness workers` | `MCP 桥接网关已就绪，等待 DeepSeek Harness 子分支任务` |
| 空态副标题（就绪） | `empty.subtitle.ready` | `dsh-mcp-nexus is a high-concurrency MCP bridge gateway orchestrating multi-process DeepSeek Harness (dsh) workers. The Antigravity → DSH tree appears automatically on the first worker event.` | `dsh-mcp-nexus 是高并发 MCP 桥接网关与本地观测控制台，底层由多进程 DeepSeek Harness (dsh) 执行任务。首个 Worker 事件到达后将自动展示 Antigravity → DSH 关系树。` |
| 空态 4 项自检卡片 | `empty.check.{gateway\|slots\|upstream\|wal}` | `Gateway` / `Worker Slots` / `Upstream` / `SQLite WAL` | `MCP 网关` / `并发槽位` / `上游代理` / `SQLite WAL` |
| 快捷键浮层说明（含树导航与 IME） | `shortcuts.*` | 新增 `← / →`：`Collapse / expand batch branch`；底部注明 IME 自动让步与英文半角模式建议 | 新增 `← / →`：`折叠 / 展开批次分支`；底部注明“中文输入法组词时自动让步防误触，使用 J/K/A/F/T 建议切至英文半角输入法” |

---

## 6. 真机 Safari UI Bug 诊断与精确修复规范（7 项全根治）

> 以下 7 项问题全部对照 macOS Safari 真机运行截图与实际 Rust/TS 源码逐行定位，须一次性全部根治：

### Bug 1（严重）：72px 横向流向拓扑条被塞入 40% 左栏导致横向溢出腰斩
- **真机截图现象**：`Antigravity 主代理 ---> MCP Gateway 信号量 / ... ---> 并发 D...` 被塞进左栏 40%（`~512px–604px`），但 `.dsn-topology__flow`（`TopologySwimlanes.tsx:390`）最小固有宽度达 `728px` + `overflow: hidden`，第 3 节点与第 1 节点指标被直接腰斩。
- **精确修复规范**：**直接用第 2 节纵向 `Antigravity → DSH` 关系树取代该横向 3 格拓扑条**！`Antigravity 主代理`（带 `MCP Bridge · dsh-mcp-nexus` 与实时吞吐/槽位读数）作为关系树顶层根节点 L0，下挂 `Batch` 与 `Sync` DSH 子分支，彻底消除横向挤占与腰斩，同时在左栏释放 `72px` 宝贵垂直空间给树分支。

### Bug 2（严重）：泳道行内文字重叠 + 右侧 `con...` 裁断 + 耗时 `49.5s` 重复显示两次
- **真机截图现象**：长 ID `dsh_8a0ce2a7984c47b498f3879ff2fd5710` 压线覆盖右侧状态；右侧 `con` 被截断；左下角复选框下孤立悬浮一个 `49.5s`，与 `Sync 49.5s` 重复。
- **源码级精确根因**：
  1. `TopologySwimlanes.tsx:484` 的 `.dsn-lane` 定义了 **7 列 Grid**（最小总宽 `693px`），但 JSX（lines 734–848）实际渲染了 **8 个直接子元素**，第 8 个元素 `.dsn-lane__duration` 被迫折行掉到第 2 行第 1 列（复选框正下方），同时 line 778 `.dsn-lane__meta` 内又打印了一次耗时！
  2. `TopologySwimlanes.tsx:505` 的 `.dsn-lane__id` 缺少 `min-width: 0; overflow: hidden; text-overflow: ellipsis`。
- **精确修复规范**：重构为第 2.2 节的 **2 行结构化树分支节点卡片**（`flex` 纵向 2 行 + 所有可变长元素严格 `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap`），耗时仅在第 1 行最右侧显示 **1 次**，短 ID 使用 `formatShortSessionId`，无数据时隐藏 `context n/a`。

### Bug 3（严重）：64px 系统健康条在 Safari 顶部完全塌陷未显示
- **真机截图现象**：`TopBar` 下方直接紧贴 `FILTER`，64px `HealthStrip` 完全消失。
- **源码级精确根因**：
  - `App.tsx:1005` 中 `.dsn-app` 是 `display: flex; flex-direction: column; height: 100dvh; overflow: hidden;`。
  - `HealthStrip.tsx:292-296` 中 `.dsh-health` 写了 `height: var(--health-strip-height); min-height: 0;` 却**遗漏了 `flex: 0 0 auto`（默认 `flex-shrink: 1`）**！在 Safari/WebKit Flexbox 布局下，下方 `.dsn-app__workspace` 内的虚拟滚动高容器将 `flex-shrink: 1; min-height: 0` 的 `.dsh-health` 直接压扁至 **`0px`**！
- **精确修复规范**：
  - `HealthStrip.tsx` 显式锁定刚性高度与零收缩：
    ```css
    .dsh-health {
      flex: 0 0 var(--health-strip-height, 64px);
      height: var(--health-strip-height, 64px);
      min-height: var(--health-strip-height, 64px);
    }
    .dsh-health[data-expanded="true"] {
      flex: 0 0 180px;
      height: 180px;
      min-height: 180px;
    }
    ```
  - 同步为 `.dsn-topbar` 补齐 `flex: 0 0 var(--header-height, 48px);`。

### Bug 4（明显）：`Tool call` 卡片内 `result:` 全部为空白占位
- **真机截图现象**：所有 `Tool call read Completed` 卡片下方均出现空白的 `result:` 占位。
- **双端源码根因**：
  1. **Rust 后端**（[`src/acp.rs:939`](file:///Users/dressshark36117/dsh-mcp-nexus/src/acp.rs#L939)）：`parse_tool_call` 对入参检查了 `rawInput`/`raw_input`，但对输出**仅查了 `&["result", "output"]`**，漏掉了 ACP 标准字段 **`rawOutput`、`raw_output`、`content`（内容块数组）、`response`**，导致 `result` 恒为 `None`（序列化为 `null`）。
  2. **前端**（[`web/src/App.tsx:81`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/App.tsx#L81) & [`web/src/components/SessionDetailStream.tsx:218`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/components/SessionDetailStream.tsx#L218)）：`toStreamEvent` 透传 `result: null`，而 `toolText()` 用 `if (event.result !== undefined)` 判断（`null !== undefined` 为 `true`），进而拼出空壳 `"result:\n"`！
- **精确修复规范**：
  1. **后端 `src/acp.rs`**：扩展 `parse_tool_call` 结果查找为 `&["result", "output", "rawOutput", "raw_output", "content", "response"]`（跳过空数组 `[]` / 空字符串；若为 ACP `content` 块数组则提取可读文本或保留结构化 diff），补充单测覆盖。
  2. **前端 `App.tsx` + `SessionDetailStream.tsx`**：`toStreamEvent` 统一归一化 `payload.result ?? undefined`；`toolText()` 仅在非空有效内容时拼接 `args:` / `result:`；终态无输出时展示弱化单行 `t("tool.noOutput")`（`无输出返回` / `No output returned`），绝不打印空 `result:`。

### Bug 5（明显）：`Usage` 块显示 `0 ctx · +0 out · usage` 与头部 `context n/a`
- **真机截图现象**：时间线插入无意义 `0 ctx · +0 out · usage` 块，Header 右上角显示 `context n/a`。
- **双端源码根因**：
  1. **Rust 后端**（[`src/acp.rs:993-1068`](file:///Users/dressshark36117/dsh-mcp-nexus/src/acp.rs#L993-L1068)）：ACP 标准 `usage_update` 使用 **`used`** 与 **`size`**（及可选 `tokenUsage`/`tokens`/`promptTokens`/`contextSize`），但 `extract_usage_counts` 完全未包含这些键名，导致三项全返回 `0`；且无嵌套 `"usage"` 键时将原始 `usage` 置为 `Value::Null`。
  2. **前端**（[`web/src/store.ts:328-332`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/store.ts#L328-L332) & [`web/src/components/SessionDetailStream.tsx:1098-1116`](file:///Users/dressshark36117/dsh-mcp-nexus/web/src/components/SessionDetailStream.tsx#L1098-L1116)）：`store.ts` 会用 `0` 覆写已有正值；`SessionDetailStream.tsx` 硬渲染全零块并在无 limit 时输出字面词 `"usage"`。
- **精确修复规范**：
  1. **后端 `src/acp.rs`**：`extract_usage_counts` 检查 `usage`/`tokenUsage`/`token_usage`/`tokens` 及顶层 `scope`，扩展：
     - `context_tokens`：`&["used", "usedTokens", "used_tokens", "contextTokens", "context_tokens", "inputTokens", "input_tokens", "promptTokens", "prompt_tokens", "totalTokens", "total_tokens"]`
     - `context_limit`：`&["size", "contextSize", "context_size", "contextLimit", "context_limit", "maxTokens", "max_tokens", "contextWindow", "context_window", "windowSize", "window_size", "limit"]`
     - `output_tokens`：`&["outputTokens", "output_tokens", "completionTokens", "completion_tokens", "generatedTokens", "generated_tokens"]`
     - 无嵌套 `usage` 对象时保留 `scope.clone()` 供 `Raw` 调试。
  2. **前端 `store.ts` + `SessionDetailStream.tsx`**：`store.ts` 仅当 incoming `> 0` 时更新对应计数；详情流跳过全零 `usage_update` 噪音块；仅 `output_tokens > 0` 时展示 `+{n} out`；Header 与树分支在 `context_limit === 0 && context_tokens === 0` 时隐藏空轨道，不显示 `context n/a`。

### Bug 6（明显）：中英混杂缝合
- **真机截图现象**：TopBar/状态英文，拓扑条中文 `Antigravity 主代理` / `信号量` 混着 `Healthy` / `slots`。
- **精确修复规范**：全量接入第 5 节 `web/src/i18n/`，清零全部组件与 `App.tsx`/`store.ts` 的硬编码自然语言文案。

### Bug 7（细节）：右侧详情 Header 副标题重复冗长 `session_id` 且缺少分隔符
- **真机截图现象**：主标题与正下方副标题连续两次打印 36 位 `dsh_8a0ce2a7984c47b498f3879ff2fd5710`，且 `/Users/.../dsh-mcp-nexus baoma dsh_...` 之间缺少分隔符。
- **精确修复规范**：
  - 主标题显示 `session.label ?? formatShortSessionId(session.session_id)`（如 `dsh_8a0ce2a7`，完整 ID 见 `title`）+ 轻量一键复制 ID 图标按钮；
  - 副标题 `.dsn-stream__head-meta` 各段之间使用显式 `·` 分隔：`cwd · provider/model`（相同不重复）；**仅当**主标题是自定义 `session.label` 且不同于 `session_id` 时才追加短 ID，彻底杜绝重复打印。

---

## 7. 强制 3 轮 UX 与交互逻辑审查记录（完整书面留痕）

### 第 1 轮审查：组件存在理由审查（关系树替代腰斩拓扑条 + 精简顶栏与噪音）
| 审查对象 | 发现问题 | 删改 / 重构决策 | 定稿结果 |
|---|---|---|---|
| **1. 72px 横向 3 格拓扑条 + 7 列横向泳道 vs `Antigravity → DSH` 关系树** | 3 格拓扑条在左栏被腰斩且与下方泳道信息重复；7 列泳道在 40% 栏宽必然折行重叠 | **彻底砍除横向 3 格拓扑条与 7 列泳道**，升级为单一清晰的 **`Antigravity → DSH` 正交关系树**（点击子分支直看详情），保留顶部全宽刚性 64px `HealthStrip` | 零重复组件、零腰斩、左栏多出 `72px` 给并发子分支，心智模型直观呈现 `Antigravity → MCP 桥接 → 多路 DSH` |
| **2. 顶栏语言切换器形态（下拉 + 国旗 vs `EN \| 中`）** | 下拉+国旗 Emoji 需 2 次点击且占 `>125px`，1280px 下挤压审批胶囊与并发步进器 | 采用 **`EN \| 中`** 2 段紧凑切换器（仅 `58px`），无国旗 Emoji，并将 `Draining` 胶囊精简为 `Draining 8→4` / `降容 8→4` | 1280px 含降容态下顶栏零溢出、不挤压关键风控控件 |
| **3. 截图中的无信息噪音元素** | 全零 `Usage` 行、空壳 `result:`、重复耗时 `49.5s`、重复 36 位 `session_id`、无数据 `context n/a` 轨道均占空间无价值 | 全部清除/收敛：无数据优雅隐藏，耗时与短 ID 各只出现 1 次并配一键复制 | 画面信噪比大幅跃升 |

---

### 第 2 轮审查：用户视角逻辑矛盾检查（树状态机 + 切语言竞态 + 源码隐患排雷）
| 压测场景 | 发现的逻辑矛盾 / 隐患 | 精确修复方案 | 审查结论 |
|---|---|---|---|
| **场景 A：8–32 路分支展开/折叠 + 待审批子节点隐藏盲区** | 若用户折叠了 `Batch #B12`，而其内部某 DSH 子分支刚触发 `awaiting-approval` 或 `write_risk`，折叠后用户会完全漏看阻塞！ | 父 Batch 节点强制**向上透传汇总徽章**：即使折叠态也在 Batch 行右侧常亮琥珀色 `◆ {n} 待审批` 与橙色写冲突小盾，点击即可展开定位 | 通过（零审批盲区） |
| **场景 B：筛选/搜索/审批抽屉 `Inspect` 命中折叠子节点** | 若用户搜索某个 `cwd` 或从审批抽屉点击 `定位会话`，而目标 DSH 在已折叠 Batch 中，页面看似“无响应/找不到” | 筛选关键词、冲突过滤或 `selectSession` 触发外部定位时，自动展开目标节点的父 Batch 并将其滚动至树视口内 | 通过（联动 100% 自洽） |
| **场景 C：切换中/英文中途的树状态与 2 步 Cancel 3s 倒计时** | 若切换语言导致组件重挂载或按钮剧烈位移，会重置树折叠态、丢失选中分支，甚至导致 3 秒 Cancel 确认误点 | `I18nProvider` 严禁触发 `App`/`ConsoleProvider` 重挂载；树 `collapsedBatches` 与 `selectedSessionId` 原地保持；Cancel 确认按钮锁定 `min-width` + 实时跳秒 `(3s)→(2s)→(1s)` + `tabular-nums` | 通过（零丢失、零误触） |
| **场景 D：源码中按英文文案做逻辑判断的隐藏地雷** | 审计发现 3 处必崩耦合：<br>1) `SessionDetailStream.tsx:232`：`toolStatusTone` 判断 `label === "Completed"`（翻译后颜色全丢！）；<br>2) `HealthStrip.tsx:543`：判断 `upstreamLabel === "Healthy"`（翻译后永远错显！）；<br>3) `HistoryReplay.tsx:313`：`Next error` 用英文正则匹配 `system_divider` 文本！ | 全部重构为基于**规范枚举 / 布尔值 / 结构化 `code`** 判断：`normalizeToolStatus()`、布尔 `healthy`、`event.tone === "warning"`；History `<option value>` 严格锁定后端枚举，`searchableText()` 同时索引原始枚举 + 中英双语状态名 | 通过（阻断 3 处必现线上 Bug） |
| **场景 E：已有 Toast / 横幅 / `<canvas>` 空态滞后 & 审批抽屉错误文本** | `store.ts` 预拼英文字符串、抽屉错误存裸英文、`TelemetryCanvas` 未监听语言变化，切语言后画面半中半英 | `store.ts` 改用 `I18nRef` 渲染层实时翻译；抽屉/弹窗错误存 `TranslationKey`；`TelemetryCanvas` 接收本地化 `emptyText` 并在语言变更时重绘 | 通过（全屏瞬时一致） |
| **场景 F：中文输入法下的单键快捷键 `J/K/A/F/T/←/→/?` 防误触** | 中文拼音 IME 开启时可能发出 `key === "Process"` 或全角 `？`（`\uFF1F`） | 拦截 `event.isComposing \|\| event.keyCode === 229 \|\| event.key === "Process"` 及一切可编辑元素；`?` 帮助兼容半角 `?` 与全角 `？`；快捷键浮层底部明确给出 IME 让步与英文半角提示 | 通过（零误触） |

---

### 第 3 轮审查：舒适度、树枝清晰度、无障碍与新手引导检查
| 审查维度 | 发现问题 | 最终优化决策 | 预期体验效果 |
|---|---|---|---|
| **1. 树枝连线对比度与高并发零抖动** | 过亮树线会抢内容视线，过暗则看不清父子归属；若按 `updated_at_ms` 排序会导致 16 路并发时树分支上下乱跳无法点击 | 非激活枝干线使用 `1px solid var(--border-control)`（对比度 `3.59:1` 达 WCAG 1.4.11），当前选中分支整条路径点亮 `2px` `--signal-cyan`（待审批 `--signal-amber`）；强制按创建时间/队位稳定排序，零抖动 | 一眼看清 `Antigravity → Batch → DSH` 归属与当前激活路径，高速吐字时点击稳如磐石 |
| **2. 暗色中文排版舒适度与字号底线** | 原代码中多处 `9px`/`10px` 字号在深色底上使中文糊成一团 | 离线中文字体栈补全 `PingFang SC / Hiragino Sans GB / Noto Sans CJK SC / Microsoft YaHei`；`html[lang="zh-CN"]` 微标签 `>= 11px`、说明 `>= 12px`、正文行高 `1.62`、标题字重 `600`、中英间距 1 空格 | macOS Safari/Chrome 长时间盯屏锐利舒适无散光 |
| **3. 无障碍（WCAG 2.2 AA）全双语同步** | 原代码 `<html lang>`、`aria-label`、树节点语义、`role="status"` 均为硬编码英文 | 同步更新 `<html lang>` 与 `document.title`；树采用 `role="tree"` / `role="treeitem"` / `aria-expanded` / `aria-selected`；审批计数采用单一原子 `role="status" aria-atomic="true"` 双语播报 | 屏幕阅读器语音、树结构层级与当前语言完全对齐 |
| **4. 首次打开空态与新手 3 秒上手** | 新手首次打开空态不知 `dsh-mcp-nexus` 与 `dsh` 关系，也不知道任务来后界面长什么样 | 空态顶部展示 `Antigravity 主代理 → MCP Bridge (dsh-mcp-nexus) → 等待首个 DSH 子分支` 引导头 + 4 张全中文化实时自检卡片 + 一键复制联调命令，首条 Worker 到达自动无感切入关系树 | 中文新手 3 秒看懂定位与链路健康状态，零学习门槛 |

---

## 8. DSH 并发实施切分建议与验收核对清单（Definition of Done）

为便于主代理立即通过新版 3081 MCP（`dsh_spawn_batch`）两阶段并发执行且 **零文件写冲突**，建议按如下 **4 路严格隔离的文件边界** 派发：

### Stage 1（并发 2 路：后端 ACP 解析修复 + 前端 i18n 底座/Store 解耦）
| Worker | 独占修改文件 | 核心任务 |
|---|---|---|
| **Worker A（Rust 后端）** | `src/acp.rs`（含单元测试） | 根治 **Bug 4**（`parse_tool_call` 增加 `rawOutput`/`raw_output`/`content`/`response`）与 **Bug 5**（`extract_usage_counts` 增加 `used`/`size`/`promptTokens`/`contextSize` 等并保留原始 `usage` 载荷）；跑 `cargo test` 验证 |
| **Worker B（前端 i18n 底座与 Store）** | `web/index.html`, `web/src/styles/tokens.css`, `web/src/styles/global.css`, `web/src/i18n/*`（新建 `en.ts`/`zh-CN.ts`/`format.ts`/`index.ts`）, `web/src/types.ts`, `web/src/store.ts`, `web/src/main.tsx` | 搭建零依赖强类型 `web/src/i18n/`、`index.html` 防闪烁检测、离线中文字体栈与暗色 CJK 字号/行高规范、`store.ts` `I18nRef` 解耦与 `usage_update` 防 0 覆写、`formatShortSessionId` / `normalizeToolStatus` 工具函数 |

### Stage 2（Stage 1 完成后并发 2 路：UI 组件全量落地与装配，共享已定型的 `TranslationKey`）
| Worker | 独占修改文件 | 核心任务 |
|---|---|---|
| **Worker C（顶栏 + 健康条 + 关系树 + 空态）** | `web/src/components/TopBar.tsx`, `web/src/components/HealthStrip.tsx`, `web/src/components/TopologySwimlanes.tsx`, `web/src/components/EmptyReadiness.tsx` | TopBar 接入 `EN \| 中` 切换器与紧凑 `Draining 8→4`；**Bug 3**（`.dsh-health` 刚性 `flex: 0 0 64px` + 布尔 `healthy` + Canvas 空态重绘）；**关系树主视图升级（根治 Bug 1 & Bug 2）**（在 `TopologySwimlanes.tsx` 内实现正交直角 `Antigravity → DSH` 虚拟化关系树、2 行无重叠节点卡片、激活路径高亮、Batch 折叠透传与 `←/→` 键盘支持）；EmptyReadiness 定位升级与全量 `useI18n()` |
| **Worker D（详情流 + 审批抽屉 + 历史回放 + App 装配）** | `web/src/components/SessionDetailStream.tsx`, `web/src/components/ApprovalDrawer.tsx`, `web/src/components/HistoryReplay.tsx`, `web/src/components/types.ts`, `web/src/App.tsx` | **Bug 4** 前端空 `result:` 隐藏与 `toolStatusTone` 枚举归一；**Bug 5** 跳过全零 `usage` 块与隐藏 `context n/a`；**Bug 7** 短 ID + 复制按钮 + `·` 分隔副标题不重复 ID；App.tsx 接入结构化 Toast/Banner 渲染、`←/→` 树快捷键提示与全角 `？` 兼容；ApprovalDrawer 错误键化与 HistoryReplay 双语搜索/枚举解耦 |

### 最终验收核对清单（Definition of Done）
- [ ] **零外网 / 零禁用依赖**：断网 `127.0.0.1:3081` 下 `0` 个外网 HTTP 请求，无 Google Fonts、无华为生态依赖、无国旗 Emoji。
- [ ] **关系树主视图闭环**：Live Operations 默认展示 `Antigravity 主代理 → Batch / Sync → DSH 子分支` 关系树，点击任意子分支高亮树枝路径并切换右侧详情；支持 Batch 折叠/展开（折叠态透传待审批数与写冲突盾）、筛选自动展开父节点、8–32 路高频刷新零抖动、键盘 `J/K/←/→` 顺畅导航。
- [ ] **双语 i18n 闭环**：`tsc --noEmit` 100% 校验 `en.ts` 与 `zh-CN.ts` 对等；自动检测 `dsh_nexus_locale` → `navigator.language`；点击 `EN | 中` 零刷新、不断 WS、不丢选中分支/树折叠态/滚动位置/输入草稿/3s Cancel 倒计时，同步更新 `<html lang>`、`document.title`、已弹出 Toast、横幅与 Canvas。
- [ ] **Safari 真机 7 项 Bug 全部消失**：无横向拓扑腰斩（Bug 1）、无泳道压线重叠与重复耗时（Bug 2）、64px 健康条稳定可见且可展开至 180px（Bug 3）、`read` 等工具调用显示真实输出且无空 `result:`（Bug 4）、ACP `used`/`size` 正确解析且无全零 `Usage` 噪音与 `context n/a`（Bug 5）、全界面零中英缝合（Bug 6）、详情 Header 短 ID + 复制按钮且副标题用 `·` 分隔不重复（Bug 7）。
- [ ] **全量构建与测试通过**：`cd web && npm run build` 零告警通过，`cargo test` 全部通过并走 CI 发布。
