<div align="center">
  <img src="./desktop/assets/Paw.png" width="88" height="88" alt="Paw" />
  <h1>Paw</h1>
  <p><strong>开源、可插拔的本地工作区 AI Agent 桌面与 Web 应用。</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white" alt="Node.js 24+" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Kernel-Zero--Dep-6E56CF" alt="Zero-Dep Kernel" />
    <img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License" />
  </p>
  <p>
    <a href="#快速上手">快速上手</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="#项目结构">项目结构</a> ·
    <a href="#文档">文档</a>
  </p>
</div>

---

Paw 是一个面向本地代码库与日常工程任务的 AI Agent：在浏览器或桌面端打开项目目录，即可读代码、改文件、跑终端、调用 MCP 与外部系统接口，并通过 `~/.paw/plugins/` 自由扩展工具与自定义页面。

## 核心能力

- **零依赖 Agent 内核（`@paw/kernel`）**：ReAct 主循环、因果并发调度、防死循环护栏、五层上下文管理、会话交接与子代理编排全部独立封装，可直接嵌入其他宿主。内置子代理：`code-explorer`（只读探查，含二进制文档/图片/git 只读能力）、`general`（读写兼备、边改边验）、`code-review`（只读自审）、`skill-evaluator`（技能评分）；子代理的思考过程会实时展示在工具卡片里。
- **开箱即用的工作区 + 内置 IDE**：流式对话与工具卡片、Monaco 编辑器、编辑器一键 Diff 视图（与 git HEAD 比对整个文件的未提交改动）、`node-pty` 终端、Git/检索/后台任务管理，并支持直接用**腾讯文档**打开预览 Word / Excel / PPT 等 Office 文档。
- **并行会话（worktree 隔离）与受控合回主分支**：同一 git 仓库可开多个并行会话（语义分支 `paw/<slug>-<shortId>`），每个会话记录基准分支与源仓库路径；顶栏提供「合回主分支」预检弹窗，使用 `git merge-tree` 纯内存检测冲突（不污染主仓库）、主仓库脏状态保护，支持 Squash Merge / Merge Commit、合并后自动清理与归档，以及冲突时一键「同步主分支并交由 Agent 在隔离分支内解冲突」。
- **ADE 会话派生（自动 + 手动）**：统筹父会话可通过内建工具 `spawn_session` / `list_spawned_sessions` 异步派生最多 4 个独立 worktree 并行会话（禁止 2 层套娃递归，支持声明 `owned_paths` 文件所有权边界防冲突）；用户也可在顶栏点「派生并行任务」手动派发，派生会话跑完自动进入异步收件箱。
- **侧栏任务视图（ADE 任务面板）**：侧栏固定切换条提供「任务 / 收件箱」双视图。默认「任务」视图实时汇总所有会话的「运行中 / 等待输入（挂着权限审批卡或 ask_user）/ 已完成 / 出错」四种状态并支持按状态筛选；同一仓库下的主会话与多个 worktree 并行会话自动聚合到同一工作区卡片下，直接展示各自隔离分支与状态，并整合工作区增删、折叠、会话拖拽归属、权限/导出/交接/归档操作。
- **Diff 审查回注**：IDE 模式切到与 git HEAD 的 Diff 视图后，点击行号槽或选中代码右键「添加审查评论」即可跨文件累积逐行审查意见，点击「发回会话」后自动整理成带相对路径、精准行号与代码片段的反馈消息注入当前会话，让 Agent 直接按坐标修复。
- **会话归档**：侧栏任意会话的 `...` 菜单支持「归档会话 / 取消归档」——已归档会话自动从主列表与任务面板收起，归入侧栏底部可折叠的「已归档」分组（仍支持搜索定位与点击查看历史）。
- **异步收件箱（Inbox）**：侧栏固定切换条新增「收件箱」tab，按「待审批 → 待回复 → 执行出错 → 定时任务产出 → 后台已完成」紧急度统一收口所有需要人介入的异步待办；阅读水位（`lastReadAt`）持久化在 `sessions.meta` 中，刷新或重启客户端后过夜定时任务与后台跑完的并行会话也不会丢失，支持点击直达、单条已读、一键「全部已读」与顺手归档。
- **会话治理与可观测工作台**：上下文六类分项用量、历史消息正文检索与定位、会话 JSON 导入导出、`/btw` 只读旁路问答、每轮耗时轨迹分解，以及按会话开启的严格工具权限确认卡；侧栏会话支持拖拽换工作区（拖到工作区分组头移入、拖到「最近任务」移出降级，可来回拖）。
- **免编译外置插件体系**：将 `.mjs` 插件放入 `~/.paw/plugins/` 即可热加载，支持扩展 Agent 工具、自定义会话部件、左侧栏自定义页面（可拖拽排序）、专属后端路由及系统连接协议。
- **生态与自动化**：原生接入 STDIO / HTTP MCP、本地 `SKILL.md`、通用 HTTP 系统连接与统一**凭证管理**（数据库 / K8s kubeconfig / Docker 仓库 / TLS 证书 / 云服务 Token / 自定义业务系统，密文 `0600` 隔离不进上下文、按引用注入并自动脱敏）、按工作区隔离的记忆/工作日志与定时任务。

## 快速上手

环境要求：**Node.js 24+** 与 **pnpm**。

```bash
git clone https://github.com/CBQZOVO/PawAgent.git && cd PawAgent
pnpm install
pnpm build
pnpm dev
```

1. 打开 **http://127.0.0.1:8787**。
2. 首次启动在登录页选择模型平台（内置 Paw / OpenAI / DeepSeek / Kimi / Kimi Code  / 硅基流动 / 通义千问 / 腾讯云 TokenHub / 智谱 GLM / MiniMax / 海岳大模型），填入该平台的 API Key 即可进入；自建网关选 **「自定义网关…」** 填写 `GATEWAY_URL`。验证通过后自动保存至 `~/.paw/gateway-config.json`，以后启动免登录。
   >
   > **Kimi Code（会员订阅）**：Key 与 Kimi 开放平台不通用，需从 Kimi Code 会员账号获取。官方要求保持工具真实身份标识，Paw 请求携带 `User-Agent: Paw/1.0`，使用该端点存在被风控的风险，请自行评估。
3. 点击左侧 **「工作区 +」** 选择本地项目目录，新建会话即可开始。
4. **工作区与全局权限许可**：审批卡支持一键 **「本工作区允许 `工具(参数模式)`」**（如 `run_command(pnpm *)`、`docker_container_manage(exec:psql *)`），也可在 **「工具 → 权限许可」** 按工作区添加/移除允许与禁止规则（统一存于 `~/.paw/workspace-permissions.json`，不污染项目目录且对该工作区所有会话实时生效）。工作区选择、规则类型与工具候选均使用应用内下拉；已有工具可多选，下拉里没有的再手动输入工具名或模式规则。

> **桌面端启动**：执行 `pnpm build && pnpm desktop`；打包 macOS `.app` 执行 `pnpm package-app`。

## 项目结构

```text
├── kernel/      # @paw/kernel — 零运行时依赖的 Agent 运行时与 PluginRegistry
├── shared/      # @paw/shared — 前后端共享类型与协议契约
├── server/      # @paw/server — Hono + SSE 本地服务、内置插件、外置插件加载器、SQLite
├── web/         # @paw/web    — React + Vite 前端、Monaco IDE、插件与连接管理页
├── desktop/     # @paw/desktop — Electron 桌面壳
└── docs/        # 架构设计、插件开发与使用文档
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` / `pnpm dev:web` | 启动后端热重载 / 启动前端 Vite 开发服（`5173`） |
| `pnpm typecheck` | 全仓库 TypeScript 类型检查 |
| `pnpm test` | 运行 `@paw/kernel` 与 `@paw/server` 全部测试 |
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
