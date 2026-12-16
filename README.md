<div align="center">
  <img src="./desktop/assets/Paw.png" width="88" height="88" alt="Paw" />
  <h1>Paw</h1>
  <p><strong>开源、原生内核的本地 ADE + IDE 双模桌面与 Web 应用。</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white" alt="Node.js 24+" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Kernel-Zero--Dep-6E56CF" alt="Zero-Dep Kernel" />
    <img src="https://img.shields.io/badge/Mode-Native%20ADE-2A87FF" alt="Native ADE" />
    <img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License" />
  </p>
  <p>
    <a href="#什么是-paw-ade">核心闭环</a> ·
    <a href="#典型并行开发工作流">并行工作流</a> ·
    <a href="#快速上手">快速上手</a> ·
    <a href="#项目结构">项目结构</a> ·
    <a href="#文档">文档</a>
  </p>
</div>

---

**Paw** 是一个自带 Agent 内核的本地 **ADE（Agentic Development Environment）**：不只是“套壳终端”或“带文件树的聊天窗口”，而是把 **并行隔离开发、任务编排、异步收件箱、逐行 Diff 审查回注、受控合回主分支、本地逃生口终端与可插拔生态** 融为一体的工程工作台。

在 Paw 里，你可以在同一个 Git 仓库下同时派发多个 **独立 worktree 分支** 的 Agent 并行干活，在侧栏 **「任务 \| 收件箱」** 里统一监督与收口，在 **ADE 工作台** 里逐行评论 Diff 发回精准修复，最后经纯内存冲突预检一键合回主分支。

## 什么是 Paw ADE

Paw 按 ADE 的六大核心部件构建完整闭环：

1. **零依赖原生 Agent 运行时（`@paw/kernel`）**
   - 自研 ReAct 主循环、因果并发工具调度、防死循环护栏、五层上下文管理、会话交接（`/handoff`）、会话分叉（Fork）与跨会话引用（输入框 `@` 引用其他会话，支持 `read_session` 按需细读与检索）。
   - 支持按会话独立切换模型、严格工具权限确认卡、只读计划模式（`/plan`）、`/btw` 只读旁路问答与每轮耗时轨迹分解。
   - 内置同步子代理：`code-explorer`（只读探查）、`general`（读写兼备）、`code-review`（只读自审）、`skill-evaluator`（技能评分）。
   - 开箱即用的工程工具集：原子多处编辑（`multi_edit`）、归档免解压检索与分页读取（`archive_search`/`archive_read`）、Spring Boot fat jar 反编译（`java_decompile`）、jar/class 工作区探查（`jar_explore`，零依赖纯 Node 引擎，支持分页与 canonical id 寻址）、数据库结构探查与查询（`db_schema`/`sql_query`）、结构化 JSON/Gzip 查询与文件对比（`json_query`/`diff_files`/`text_codec`）、本地与受控 HTTP 调试（`http_request`/`call_api`）及内置浏览器 CDP 自动化；大体积图片/PDF 附件自动落盘瘦身与增量全文索引保障超长会话流畅运行。
2. **并行隔离开发（Git Worktree + 语义分支）**
   - 同一仓库可开启多个并行会话，自动创建 `~/.paw/worktrees/` 下的独立检出与语义分支 `paw/<slug>-<shortId>`，持久化主仓库路径、基准分支与基准 commit 锚点。
   - 工具路径校验将每个会话锁在各自 worktree 目录内，改文件、跑测试互不踩踏；删会话时自动清理干净检出，存在未提交改动则保留并提示。
3. **统筹与异步派生（自动 `spawn_session` + 手动派发）**
   - **Coordinator / Worker 双层编排**：统筹父会话先读代码定契约，再调用内建工具 `spawn_session` 异步派生多个独立 worktree 并行会话，并通过 `list_spawned_sessions` 随时追踪进度。
   - **手动派生**：顶栏点击「派生并行任务」即可填标题、分支 slug、文件所有权边界（`owned_paths`）与任务说明，后台立即拉起执行。
   - **防失控护栏**：禁止 2 层套娃递归派生，单父会话并发上限 4 个，派生会话顶栏提供 `← 派生自` 一键跳回父会话。
4. **态势总览与跨重启异步收件箱（侧栏「任务 \| 收件箱」）**
   - **任务视图**：实时展示所有会话的「运行中 / 等待输入（挂着审批卡或 `ask_user`）/ 已完成 / 出错」四态与筛选胶囊；同一仓库的主会话与多个 worktree 并行会话自动聚合在同一工作区卡片下，支持工作区增删、折叠、会话拖拽归属与归档收起。
   - **异步收件箱（Inbox）**：按 **待审批 → 待回复 → 执行出错 → 定时任务产出 → 后台已完成** 紧急度统一收口需要人介入的待办。阅读水位（`lastReadAt`）持久化在 `sessions.meta` 中，刷新或重启客户端后过夜定时任务与后台并行会话也不会丢失；支持桌面系统通知点击直达对应会话、单条已读、一键「全部已读」与顺手归档。
5. **审查回注与受控合回主分支（Review & Merge Gate）**
   - **Diff 逐行审查回注**：在 IDE 模式打开文件与 `git HEAD` 的 Diff 视图，点击行号槽或选中代码右键「添加审查评论」，支持跨文件累积并高亮标记已评论行，点「发回会话」自动整理成带相对路径、精准行号与源码片段的反馈消息注入当前会话让 Agent 精准修复。
   - **无污染冲突预检与合回**：worktree 会话顶栏提供「合回 `<baseBranch>`」预检弹窗，使用 `git merge-tree --write-tree` 在纯内存中检测冲突（**绝不污染主仓库工作区**），支持点击变更文件直达 Diff 审查；主仓库有未提交改动或存在冲突时拒绝强合，冲突时一键「同步主分支到当前分支并交由 Agent 解冲突」；默认 **Squash Merge**（支持切换 Merge Commit），合并后可选自动清理 worktree/分支并归档会话。
6. **逃生口与可插拔生态**
   - **会话工作区**：点击输入框下方的文件夹名称切换工作区；输入 `@` 引用其他会话，`Shift+Enter` 换行，`Enter` 发送。
   - **ADE / IDE 双模式**：`ADE` 模式专注并行任务编排、异步收件箱与全屏对话统筹；`IDE` 模式展开文件树、Monaco 代码编辑器、Diff 审查、Markdown/图片/PDF/腾讯文档 Office 预览与内置 `node-pty` 真实终端，随时人工接管。
   - **免编译外置插件**：将 `.mjs` 插件放入 `~/.paw/plugins/` 即可热加载，扩展工具、自定义会话部件（Widget）、侧栏页面与后端路由。
   - **生态与自动化**：原生支持 STDIO / HTTP MCP、本地 `SKILL.md`、通用 HTTP 系统连接、统一凭证管理（`0600` 密文隔离、按引用注入与自动脱敏）、工作区记忆/工作日志与定时任务（Cron）。

## 典型并行开发工作流

1. **统筹拆解**：在主会话里让 Agent 阅读需求与代码，定好模块边界与接口契约。
2. **并行派发**：由主会话调用 `spawn_session`（或在顶栏点「派生并行任务」）拉起 2~4 个独立 worktree 分支并行开发，各自标注 `owned_paths` 事前防冲突。
3. **异步收口**：去干别的事；并行会话卡审批、报错或跑完时，系统通知气泡与侧栏 **「收件箱」** 会按紧急度提醒，点击直达对应会话。
4. **逐行审查**：切到 **IDE** 模式或点合并预检里的变更文件打开 Diff 视图，点击行号留审查评论，点「发回会话」让 Agent 按坐标修完。
5. **一键合回**：在顶栏点「合回主分支」确认 `merge-tree` 预检无冲突 → Squash Merge 合回主分支 → 自动清理 worktree/分支并归档会话。

## 快速上手

环境要求：**Node.js 24+** 与 **pnpm**。

```bash
git clone https://github.com/CBQZOVO/PawAgent.git && cd PawAgent
pnpm install
pnpm build
pnpm dev
```

1. 打开 http://127.0.0.1:8787 （桌面端执行 `pnpm build && pnpm desktop`）。macOS 桌面端的侧栏使用系统半透明材质，网页端使用浅色实底。
2. 首次启动在登录页选择模型平台（内置 Paw / OpenAI / DeepSeek / Kimi / Kimi Code / 硅基流动 / 通义千问 / 腾讯云 TokenHub / 智谱 GLM / MiniMax / 海岳大模型），填入 API Key 即可进入；自建网关选 **「自定义网关…」** 填写 `GATEWAY_URL`。验证通过后自动保存至 `~/.paw/gateway-config.json`，后续免登录。
   > **Kimi Code（会员订阅）**：Key 与 Kimi 开放平台不通用，需从 Kimi Code 会员账号获取。官方要求保持工具真实身份标识，Paw 请求携带 `User-Agent: Paw/1.0`，使用该端点存在被风控的风险，请自行评估。
3. 在侧栏 **「任务」** 视图点右上角 **「+」** 选一个本地 Git 仓库，即可发起普通会话或点击分组头分支图标开启并行 worktree 会话；顶栏右上角可随时切换 **ADE / IDE** 模式。
4. **工作区与全局权限许可**：审批卡支持一键 **「本工作区允许 `工具(参数模式)`」**（如 `run_command(pnpm *)`），也可在 **「工具 → 权限许可」** 管理规则（存于 `~/.paw/workspace-permissions.json`，不污染项目目录且对该工作区所有会话实时生效）。

> **打包 macOS 桌面应用**：执行 `pnpm package-app` 生成自包含 `Paw.app`。

## 项目结构

```text
├── kernel/      # @paw/kernel — 零运行时依赖的 Agent 运行时与 PluginRegistry
├── shared/      # @paw/shared — 前后端共享类型与协议契约
├── server/      # @paw/server — Hono + SSE 本地服务、worktree/spawn 引擎、调度器、插件加载器、SQLite
├── web/         # @paw/web    — React + Vite 前端、ADE 工作台（Monaco/Diff/Terminal）、任务与收件箱
├── desktop/     # @paw/desktop — Electron 桌面壳与原生系统通知/浏览器回环桥
└── docs/        # 架构设计、插件开发与使用文档
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` / `pnpm dev:web` | 启动后端热重载 / 启动前端 Vite 开发服（`5173`） |
| `pnpm typecheck` | 全仓库 TypeScript 类型检查 |
| `pnpm check:tests` | 检查测试入口与 `*.test.ts` 命名规范，避免漏跑 |
| `pnpm test` | 运行全仓库测试（`@paw/kernel`、`@paw/server`、`@paw/web`） |
| `pnpm --filter @paw/web test` | 运行 `@paw/web` 全部单元测试（支持追加关键字只跑单个文件） |
| `pnpm package-app` | 打包自包含 macOS `Paw.app` |

## 文档

| 文档 | 内容 |
| --- | --- |
| [技术架构与运行时设计](./docs/architecture.md) | `@paw/kernel` 分层、ReAct 主循环、护栏、五层上下文管理、子代理与配置清单 |
| [Agent 工作台体验增强设计](./docs/agent-workbench-design.md) | 上下文分项、历史检索与导入导出、`/btw` 旁路问答、轻量轨迹与权限确认卡设计 |
| [插件开发指南](./docs/plugin-development.md) | 外置插件开发、侧栏自定义页面、后端路由与 `PluginHostApi` 完整参考 |
| [自定义部件架构设计](./docs/custom-widgets.md) | 沙箱 iframe + Bridge 协议、双展示位与系统连接透传代理设计 |
| [技能规范与创建指南](./docs/skills.md) | `~/.paw/skill` 技能目录规范、`SKILL.md` 格式与 `create_skill` |
| [系统连接说明](./docs/connections.md) | 通用 HTTP 连接、`0600` 凭据隔离、SSRF 防护与插件协议扩展 |

## License

[MIT](./LICENSE)
