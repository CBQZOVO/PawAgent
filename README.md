<div align="center">
  <img src="./desktop/assets/Paw.png" width="100" alt="Paw" />
  <h1>Paw</h1>
  <p><strong>一个能并行干活的开源 AI 编程工作台</strong></p>
  <p>让 Agent 在独立分支上改代码。你可以继续写自己的，等它跑完测试，再逐行审查。</p>
  <p>
    <a href="https://github.com/CBQZOVO/PawAgent/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/CBQZOVO/PawAgent?color=5865F2&amp;label=release" /></a>
    <a href="https://github.com/CBQZOVO/PawAgent/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/CBQZOVO/PawAgent/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-16856b" /></a>
  </p>
  <p>
    <strong><a href="https://github.com/CBQZOVO/PawAgent/releases/latest">下载桌面版</a></strong> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#并行开发">并行开发</a> ·
    <a href="#从源码运行">从源码运行</a> ·
    <a href="#扩展与文档">文档</a> ·
    <a href="https://github.com/CBQZOVO/PawAgent/issues">Issues</a>
  </p>
</div>

## 从一条审查评论说起

你让 Paw 修一个分页问题：「订单列表翻到第二页，再选『待付款』，明明有数据，页面却是空的。」

假设你在 Diff 里看到这样的改动：

```diff
 function loadOrders() {
-  return fetchOrders({ status, page })
+  return fetchOrders({ status, page: 1 })
 }
```

这下筛选能用了，可「下一页」也回到了第一页。右键选中改动行，点 **添加审查评论**：

> 只在切换筛选条件时重置页码。再补个测试，确认正常翻页还能到第二页。

点 **发回会话**，Paw 就能拿到文件名、行号和相关代码。一次审了好几个文件？攒齐评论，一起发。

同一个会话，右上角随时切换：**ADE** 看 Agent 在读什么、跑什么，中途可以提醒或叫停；**IDE** 看 Diff、直接改代码，或者打开终端自己跑一遍测试。

## 快速开始

打开[最新版本](https://github.com/CBQZOVO/PawAgent/releases/latest)，在页面底部的 **Assets** 里选择安装包。桌面版无需安装 Node.js 或 pnpm。

| 平台 | 选择文件名以此结尾的安装包 | 安装方式 |
| --- | --- | --- |
| macOS · Apple Silicon | `macos-arm64.dmg` | 打开后将 `Paw.app` 拖到「应用程序」 |
| Windows · x64 | `windows-x64-setup.exe` | 双击运行安装向导 |

1. **连接模型。** 选择 OpenAI、DeepSeek、Kimi 等平台并填入 API Key，也可以选择「自定义网关…」。
2. **打开项目。** 点击侧栏「任务」旁的 **＋**，选择本地 Git 仓库。
3. **先试一次只读任务。** 在输入框里用 `/plan` 切到只读模式，试试下面这句：

```text
这个项目在本地怎么启动？对照 README 和启动脚本，列出文档里漏掉的步骤，附上对应的文件和行号。
```

点开引用的文件核对一下。准备让 Paw 动手时，退出只读模式。遇到权限提示可以只允许这一次，之后在 **工具 → 权限许可** 里调整。

> [!NOTE]
> Paw 在本机读写文件、执行命令。使用在线模型时，对话、任务所需的代码和工具输出会发送给你选择的模型服务。处理公司项目时，请先确认允许使用的服务。

<details>
<summary>Kimi Code 会员能用吗？</summary>

Kimi Code 和 Kimi 开放平台的 Key 不通用。选择 Kimi Code 时，请使用会员账号提供的 Key。Paw 会以 `User-Agent: Paw/1.0` 标明身份，使用前请确认订阅服务对第三方客户端的限制。

</details>

## 并行开发

订单列表改到一半，临时又来了个导出日期格式的 bug。你不用先把手头的代码 `stash` 起来。

- **分开做。** 点顶栏 **派生并行任务**，保留默认勾选的独立 Git worktree 和分支。Paw 在新目录里修导出，你接着改订单列表。新目录不包含当前未提交的改动。
- **按需看进度。** 在 **任务** 里查看执行过程或停止任务。只关心哪些事等你拍板？看 **收件箱** 里的授权请求和待补充信息。
- **审完再合。** 在并行会话里点 **合回**，先检查文件和 Diff。主仓库有未提交的改动，或分支间有冲突时，Paw 会暂停合并，等你处理。

## 把现场带进对话

| 你手上有 | 可以直接做什么 |
| --- | --- |
| 排队中的多条消息 | 点「中断当前输出并发送此消息」后，在这条消息发出前，同一会话再次点击不会改变队列。此时停止会话，待发消息会回到队首。 |
| 中途提醒里粘贴的长文本 | 展开提醒，点击「粘贴文本」标签查看随提醒内联发送的原文。 |
| 一次网页报错 | 在桌面版内置浏览器里复现，把控制台异常发给 Paw，或录制 HAR 对照网络请求。 |
| 几行重复的查询结果 | 在 PostgreSQL 或 MySQL 结果集里选中这些行，连同 SQL 一起发给 Paw，查查哪次关联多出了数据。 |
| 一个没有源码的 JAR | 拖进对话，指定类名或方法名，查看调用关系、反编译方法，或检查 Spring Boot 包里的依赖。 |
| 一个 MR 链接 | 让 Paw 做逻辑审查：以 `base_commit` 为基准取变更，沿调用链逐函数分析语义影响，按安全 / 逻辑 / 基础设施 / 规范四个维度给出分级结论，还能只输出 `logic-review.json` 交给门禁消费。 |
| 上周讨论过的需求 | 输入 `@` 搜索并引用那次会话，接着上次定下来的方案做。 |
| 一套每次发版都要跑的步骤 | 写成[技能](./docs/skills.md)反复用。需要按时执行的工作可以设成定时任务。 |

## 从源码运行

准备好 **Git、Node.js 24+ 和 pnpm**。

```bash
git clone https://github.com/CBQZOVO/PawAgent.git
cd PawAgent
pnpm install
pnpm build
```

- **Web**：运行 `pnpm dev`，打开 <http://127.0.0.1:8787>。
- **桌面**：运行 `pnpm desktop`，可使用内置浏览器和桌面通知。

<details>
<summary>参与开发 · 项目结构与常用命令</summary>

| 目录 | 内容 |
| --- | --- |
| `kernel/` | 模型调用、工具调度与上下文管理 |
| `shared/` | 前后端共用的类型和消息格式 |
| `server/` | 本地服务、会话存储、并行任务、定时任务和插件加载 |
| `web/` | React 界面、代码编辑器、终端和任务面板 |
| `desktop/` | Electron 桌面应用、内置浏览器和系统通知 |
| `docs/` | 设计文档和扩展指南 |

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动后端，修改代码后自动重载 |
| `pnpm dev:web` | 在另一个终端启动 Vite 前端开发服务（端口 `5173`） |
| `pnpm typecheck` | 检查 TypeScript 类型 |
| `pnpm check:tests` | 检查测试文件命名和入口 |
| `pnpm test` | 运行全仓库测试 |
| `pnpm --filter @paw/web test` | 只跑前端测试 |
| `pnpm package-app` | 在 macOS 上打包 `Paw.app` |
| `pnpm package-app:win` | 在 Windows 上打包桌面应用 |

可调环境变量：

| 变量 | 作用 |
| --- | --- |
| `PAW_CONTEXT_BUDGET_TOKENS` | 上下文软预算（默认 `128000`）。估算上下文超过它就自动压缩历史，输入框旁的小圆环按这个刻度显示用量。调大＝上下文留得更多但每次请求更贵。 |
| `PAW_DEFER_TOOLS_THRESHOLD` | 工具延迟加载阈值（默认 `45`）。`k8s_*` / `docker_*` 等低频工具族默认不进常驻清单，模型用 `tool_search` 检索后才注入；设 `0` 关闭延迟加载。 |

</details>

## 扩展与文档

- **定制工作流**　[编写技能](./docs/skills.md) · [配置系统连接](./docs/connections.md)
- **开发扩展**　[插件开发指南](./docs/plugin-development.md) · [自定义部件](./docs/custom-widgets.md)
- **了解设计**　[Agent 运行原理](./docs/architecture.md) · [工作台设计](./docs/agent-workbench-design.md)

发现问题？[提个 Issue](https://github.com/CBQZOVO/PawAgent/issues)，告诉我们你的系统、Paw 版本和复现步骤。贴截图或日志前，记得遮掉密钥和私人信息。

[MIT License](./LICENSE) · [更新日志](https://github.com/CBQZOVO/PawAgent/releases)
