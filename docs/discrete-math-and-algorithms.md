# Paw 中的离散数学与数据结构算法

本文档系统梳理 Paw（`@paw/kernel`、`@paw/server`、`@paw/web`）中实际落地的离散数学、图论、树结构、数理逻辑与经典数据结构算法，说明它们分别解决了 Agent 运行时的哪些核心工程问题，以及对应的源码位置与复杂度特征。

---

## 总览

| 领域 | 算法 / 数学模型 | 解决的工程问题 | 核心源码 | 复杂度 |
| --- | --- | --- | --- | --- |
| **图论 · 有向环** | 三色标记 DFS 环检测 + 环路最小旋转去重 | 拦截 Todo 循环依赖、检测代码循环 `import` | [`kernel/src/dag.ts`](../kernel/src/dag.ts) | $O(V + E)$ |
| **图论 · DAG** | Kahn 分层拓扑排序（Wave 分波次） | 将带依赖的任务/工具拆分为可并行执行波次 | [`kernel/src/dag.ts`](../kernel/src/dag.ts)、[`server/src/tools/todo.ts`](../server/src/tools/todo.ts) | $O(V \log V + E)$ |
| **并发理论 · 偏序** | Bernstein 读写冲突条件（WAW / RAW / WAR）+ DAG 调度 | 单轮多工具调用自动识别可并发文件编辑与必须串行的因果依赖 | [`kernel/src/dag.ts`](../kernel/src/dag.ts)、[`server/src/agent/loop.ts`](../server/src/agent/loop.ts) | $O(k^2)$（$k$ 为单轮调用数） |
| **图论 · 最短路** | 多源 BFS 可达闭包（游标队列）+ 双邻接表 | 6 语言静态代码依赖图与修改影响面（上游/下游）多跳传播分析 | [`kernel/src/dag.ts`](../kernel/src/dag.ts)、[`server/src/tools/dep-graph.ts`](../server/src/tools/dep-graph.ts) | $O(V + E)$ |
| **树结构 · LCA** | 有根树森林重构 + 哈希表双链 LCA | 会话分叉切换时计算共享历史截止点 $\text{pivotTs}$，最小化磁盘回滚/重放 | [`kernel/src/fork-tree.ts`](../kernel/src/fork-tree.ts)、[`server/src/snapshots.ts`](../server/src/snapshots.ts) | $O(h)$（$h$ 为树高） |
| **数理逻辑 · 形式验证** | 一阶谓词逻辑（$\neg, \wedge, \vee, \forall, \exists$）+ 有限模型检验 | 权限规则引擎与 288 组真值表自动验证（一致性 / 无死规则 / 完备性） | [`kernel/src/policy.ts`](../kernel/src/policy.ts)、[`server/src/agent/permission.ts`](../server/src/agent/permission.ts) | $O(R)$ / 检验 $O(288 \cdot R)$ |
| **自动机理论** | 三态有限状态机（FSM）词法切分器 | 静态解析 Shell 管道/连接符并按 Fail-Closed 判定是否纯只读 | [`kernel/src/policy.ts`](../kernel/src/policy.ts) | $O(L)$（$L$ 为命令长度） |
| **经典数据结构** | 二分分块 + SHA-256 摘要、滑动窗口、LRU 缓存、双指针夹逼 Diff | 长上下文检查点压缩、乒乓死循环护栏、Mermaid 零闪烁缓存、行级 Diff | `kernel/src/context.ts`、`kernel/src/loop.ts`、`web/src/components/MermaidBlock.tsx`、`web/src/lib/diff.ts` | 见第 5 节 |

---

## 1. 有向图与 DAG 算法体系

实现集中在零依赖内核模块 [`kernel/src/dag.ts`](../kernel/src/dag.ts)，直接支撑 **Todo 任务调度**、**工具并发调度** 和 **代码影响面分析** 三个子系统。

### 1.1 三色标记 DFS 环检测（`findDirectedCycles` / `detectCycles`）

- **数学模型**：有向图 $G = (V, E)$ 存在有向环，当且仅当深度优先搜索过程中出现一条**返祖边（Back Edge）** $(u, v)$，其中 $v$ 处于当前递归栈中。
- **实现细节**：
  - 节点染色 $c(u) \in \{0:\text{白(未访问)},\ 1:\text{灰(在栈中)},\ 2:\text{黑(已彻底检查)}\}$；
  - 维护 `stack` 与 `stackIndex: Map<string, number>`，命中灰色节点 $v$ 时直接 $O(1)$ 定位起点，切片得到完整闭环 $[v, \dots, u, v]$；
  - **环路规范化去重**：将环 $[B, C, A, B]$ 去掉尾节点后枚举循环旋转，取字典序最小串（`A->B->C`）作为唯一签名，保证无论 DFS 从环上哪个节点进入都不重复上报。
- **工程落地**：
  1. `todo_write` 写入带 `dependsOn` 的任务清单时，若存在循环依赖直接拒绝并打印具体环路（如 `t1 -> t2 -> t1`）；
  2. `analyze_code_impact` 在可达子图上检测循环 `import`。

### 1.2 Kahn 分层拓扑排序（`topologicalLayers`）

- **数学模型**：对有向无环图 $G = (V, E)$ 按入度 $\deg^-(v)$ 分层剥离：
  $$L_0 = \{v \in V \mid \deg^-(v) = 0\}, \qquad L_{k+1} = \left\{v \notin \bigcup_{i \le k} L_i \;\middle|\; \forall (u, v) \in E,\ u \in \bigcup_{i \le k} L_i\right\}$$
- **实现细节**：
  - 同一波次 $L_k$ 内按原始输入下标排序，保证确定性输出；
  - 同时记录引用了不存在 ID 的悬空依赖 `missingDeps`；
  - 若最终排入波次的节点总数 $< |V|$，立即回退调用 `detectCycles` 输出精确环路。
- **工程落地**：[`server/src/tools/todo.ts`](../server/src/tools/todo.ts) 在返回给模型的待办清单中自动高亮当前入度为 0 的「可立即并行任务」。

### 1.3 Bernstein 读写冲突条件与工具并发波次调度（`scheduleToolBatches`）

- **理论基础（Bernstein's Conditions, 1966）**：设工具调用 $A$、$B$ 的读/写资源集合分别为 $(R_A, W_A)$ 与 $(R_B, W_B)$，二者可安全并行执行当且仅当以下三种数据冒险全部不成立：
  - **WAW（写后写）**：$W_A \cap W_B = \emptyset$
  - **RAW（写后读）**：$W_A \cap R_B = \emptyset$
  - **WAR（读后写）**：$R_A \cap W_B = \emptyset$
- **天然无环证明**：对单轮模型按序输出的调用序列 $(c_0, c_1, \dots, c_{k-1})$，仅对 $i < j$ 且冲突的调用对连有向边 $i \to j$。由于所有边严格满足起点下标小于终点下标，拓扑序天然存在，因此冲突图必为 DAG。
- **资源键建模（[`server/src/agent/loop.ts`](../server/src/agent/loop.ts)）**：
  - `read_file`：读单文件规范路径 `file:<realpath>`（解开 macOS `/tmp → /private/tmp` 软链接，避免别名逃逸冲突检测）；
  - `write_file` / `edit_file` / `delete_file`：读写同文件键，**修改不同文件可安全并发**，改同一文件自动串行；
  - `run_command`：仅当通过第 4 节全称谓词验证为前台只读命令时视为 `reads: ['*'], writes: []`，否则作为全局写屏障 `writes: ['*']` 独占执行；
  - 纯元信息/展示工具（`todo_write`、`render_mermaid`、`web_search` 等）：`reads: [], writes: []`，与一切本地文件读写零冲突。

```mermaid
flowchart LR
    subgraph Input["单轮模型输出"]
        C0["0: edit_file a.ts"]
        C1["1: edit_file b.ts"]
        C2["2: read_file a.ts"]
    end
    subgraph DAG["Bernstein 冲突 DAG"]
        C0 -->|"RAW: file:a.ts"| C2
    end
    subgraph Waves["Kahn 分层波次"]
        W0["Wave 0 (并行): edit a.ts, edit b.ts"] --> W1["Wave 1: read a.ts"]
    end
    Input --> DAG --> Waves
```

### 1.4 多源 BFS 最短路径可达闭包（`bfsReachableClosure`）

- **算法特性**：
  - 支持同时从多个种子节点 $S \subseteq V$（第 0 层）出发逐层向外扩散，最多 `maxDepth` 跳；
  - 使用数组游标 `head++` 替代 `Array.prototype.shift()`，避免每次出队 $O(n)$ 搬移，保证严格 $O(V + E)$ 时间复杂度；
  - 因为边权恒为 1，首次访问任意节点 $v$ 时记录的 `path` 必然是 $S \to v$ 的最短传播链；每层邻居按字典序排序保证结果稳定可复现。

---

## 2. 多语言静态代码依赖有向图

实现于 [`server/src/tools/dep-graph.ts`](../server/src/tools/dep-graph.ts) 及 [`server/src/tools/dep-graph/`](../server/src/tools/dep-graph/)，对外暴露为 `analyze_code_impact` 工具。

- **数据结构**：同时维护两张邻接表：
  - 正向表 `dependencies: Map<File, Set<File>>`（$u \to v$ 表示 $u$ 引用了 $v$）；
  - 反向表 `dependents: Map<File, Set<File>>`（$v \to u$ 表示修改 $v$ 会波及 $u$）。
- **两阶段无重读构建**：
  1. 递归扫描工作区（跳过 `node_modules`、`.git`、`target`、`dist` 等构建目录，单次上限 5000 文件、单文件上限 1MB），并发池（16 并发）一次性读入文本并构建语言级索引（`tsconfig` paths / Monorepo 包名、`go.mod`、`Cargo.toml`、Java/Kotlin `package + 类名` 索引）；
  2. 纯内存解析 6 大语言生态（JS/TS/Vue/Svelte、Python、Java/Kotlin、Go、Rust、C/C++）的静态依赖并填充正反邻接表。
- **查询操作**：
  - **影响面分析（`dependents`）**：在反向表上跑多源 `bfsReachableClosure`，按 1 跳（直接受影响）、2 跳… 列出所有上游受波及文件及最短引用链；
  - **下游追踪（`dependencies`）**：在正向表上跑多源 BFS；
  - **循环引用检测**：在目标及其可达子图上运行 `findDirectedCycles`。

---

## 3. 有根树与最近公共祖先（LCA）

实现于 [`kernel/src/fork-tree.ts`](../kernel/src/fork-tree.ts)，由 [`server/src/snapshots.ts`](../server/src/snapshots.ts) 在跨分支切换工作区文件快照时调用。

### 3.1 问题建模

用户在任意历史消息上点击「分叉会话」时，新会话通过 `forkFrom = { sessionId, messageId, ts }` 指向父会话与分叉时间点，多个关联会话构成一棵**有根树（Rooted Tree）**（多组无关会话构成森林）：

```mermaid
flowchart TD
    Root["Root (原始会话)"]
    BranchA["BranchA (fork @ t=10)"]
    LeafA1["LeafA1 (fork @ t=30)"]
    BranchB["BranchB (fork @ t=20)"]
    Root --> BranchA
    BranchA --> LeafA1
    Root --> BranchB
```

当用户从 `LeafA1` 切换到 `BranchB` 时，工作区文件需准确切换到 `BranchB` 的状态，且不应破坏两边共享的历史改动。

### 3.2 哈希表双链 LCA 与 $\text{pivotTs}$ 公式（`computeForkLCA`）

1. **上溯祖先链（`collectAncestors`）**：从 `fromId` 沿 `forkFrom.sessionId` 向上走到根，记录每一步的 `(id, childForkTs)`（起点自身记为 $+\infty$，并配 `visited` 集合防止脏数据成环死循环）。
2. **哈希表求 LCA**：将 `fromAnc` 写入 `Map<sessionId, index>`；再从 `toId` 向上走，第一个命中的节点即最近公共祖先 `LCA`（时间复杂度 $O(h)$）。
3. **共享历史截止点**：两条分支在 `LCA` 处各自的分叉时间分别为 $t_A$、$t_B$，则两者完全一致的快照截止时间为：
   $$\text{pivotTs} = \min(t_A, t_B)$$
   - 以上图为例，`LeafA1` 与 `BranchB` 的 LCA 为 `Root`，$\text{pivotTs} = \min(10, 20) = 10$；
   - 切换协议：**倒序撤销** `LeafA1` 在 $t > 10$ 的独有快照改动（退回 `Root@10`），再**正序重放** `BranchB` 在 $t > 10$ 的独有快照改动（前进到 `BranchB` 最新状态），$t \le 10$ 的共享文件零磁盘 IO。
4. **森林重构（`buildSessionForkTree`）**：从扁平会话数组 $O(N)$ 建树，并在挂载前检测父链成环（若异常数据成环则安全降级为根节点），同级子节点按分叉时间升序排列。

---

## 4. 一阶谓词逻辑、有限状态机与有限模型检验

实现于 [`kernel/src/policy.ts`](../kernel/src/policy.ts)，由 [`server/src/agent/permission.ts`](../server/src/agent/permission.ts) 接入执行期权限裁决。

### 4.1 一阶谓词组合子与规则表

将散落的 `if-else` 权限判断抽象为可组合、可打印审计的命名谓词：

- **命题联结词**：`not` ($\neg p$)、`and` ($p_1 \wedge p_2 \wedge \dots$)、`or` ($p_1 \vee p_2 \vee \dots$)
- **一阶量词**：`forAll` ($\forall e \in D: P(e)$)、`exists` ($\exists e \in D: P(e)$)
- **裁决语义（`evaluatePermissionPolicy`）**：规则按 `priority` 降序匹配首个命中项，遵循 **Fail-Closed（默认拒绝/询问）** 原则；安全优先级严格保证：`deny > plan 只读拦截 > 内部安全/只读工具 > allow 白名单 > 兜底询问`。

### 4.2 三态有限状态机（FSM）Shell 词法验证器（`tokenizeShellSegments`）

为了判断一条 `run_command` 是否纯只读（既用于 `plan` 模式放行，也用于第 1.3 节并发调度），手写三态词法状态机：

- **状态集**：$\{\text{普通态},\ \text{单引号态},\ \text{双引号态}\}$；
- **状态转移与 Fail-Closed 拦截**：
  - 单引号内所有字符按 POSIX 规则视为纯字面量（如 `echo "a > b"` 不会被误判为重定向）；
  - 双引号内仍拦截命令替换 `` `...` ``、`$(...)` 及参数展开 `${...}` / `$[...]`；
  - 普通态拦截重定向（`>` / `<`）、子 Shell（`()` / `{}`）、后台符（单个 `&`）与多行/控制字符，并按 `|`、`&&`、`||`、`;` 切分为独立命令段 `segments`；
- **全称量词判定**：
  $$\text{SafeReadOnly}(\text{cmd}) \iff \text{LexOK}(\text{cmd}) \;\wedge\; \forall s \in \text{segments}:\; \text{IsReadOnlySegment}(s)$$
  对 `find`（拦截 `-exec` / `-delete` 等）、`git`（拦截 `-c` / `--exec-path` 等全局写/执行选项，且 `git branch` 仅放行查看参数）、`rg` / `sort` / `tree` 等均有针对性参数级过滤。

### 4.3 集合冲突诊断与真值表有限模型检验（`verifyPolicyRuleTable`）

- **配置冲突诊断（`detectPermissionConflicts`）**：基于集合运算检测单会话权限配置中的三类逻辑问题：
  1. `allow ∩ deny ≠ ∅`（显式放行与拒绝交集非空）；
  2. `run_command ∈ allow`（禁止整工具级常驻放行）；
  3. `mode === 'plan' ∧ allow ≠ ∅`（只读模式下历史白名单被遮蔽）。
- **真值表穷举模型检验（Finite Model Checking）**：枚举 `3 种模式 × 6 类代表性工具 × 4 个布尔维度 = 288` 组输入笛卡尔积，在单元测试中形式化验证规则表同时满足三条数学性质：
  1. **一致性（Consistency）**：不存在同优先级且裁决结论相反（如同时 `allow` 与 `deny`）的规则对；
  2. **无冗余死规则（No Dead Rules）**：每条规则至少存在一种输入组合能作为首个命中项胜出；
  3. **完备性（Completeness）**：`uncoveredCount === 0`，任意合法输入组合均有规则覆盖。

---

## 5. 其它轻量数据结构与运行时算法

除上述四个独立算法模块外，运行时多处采用了经典的轻量数据结构与算法：

| 机制 | 算法 / 数据结构 | 说明与源码位置 |
| --- | --- | --- |
| **长上下文压缩检查点** | 二分分块（Binary Chunking）+ SHA-256 前缀摘要 | 窗口达 80% 时按完整 `assistant(tool_calls) + tool` 原子组切分前缀，二分分块滚动摘要，并以 `prefixDigest` 持久化检查点避免重复压缩（[`kernel/src/context.ts`](../kernel/src/context.ts)、[`kernel/src/session-context.ts`](../kernel/src/session-context.ts)） |
| **防死循环与幻觉去重** | 递归键排序归一化签名（`canonicalToolKey`）+ 滑动窗口计数 | 剔除展示字段 `summary` 后递归排序对象键生成稳定签名，单轮自动去重；滑动窗口 `recentCallCounts` 累计 4/6/9 次检测乒乓死循环（[`kernel/src/loop.ts`](../kernel/src/loop.ts)） |
| **子代理事件透传** | 生产者-消费者异步队列（`AsyncQueue`） | 并发子代理（上限 4）各自推流，主循环通过 `AsyncQueue` 实时消费合并 SSE 事件（[`kernel/src/loop.ts`](../kernel/src/loop.ts)） |
| **Mermaid 渲染缓存与调度** | `Map` 64 条 LRU 缓存 + 串行 Promise 队列 + 220ms 防抖 | 利用 JS `Map` 插入序实现 $O(1)$ LRU 命中与淘汰，消除切会话/切文件重复渲染闪烁（[`web/src/components/MermaidBlock.tsx`](../web/src/components/MermaidBlock.tsx)） |
| **文件变更行级 Diff** | 双指针前后公共前后缀夹逼 | 剥离公共前缀与公共后缀，中间段标删/标增；相比完整 LCS 保持 $O(n)$ 时间与零依赖（[`web/src/lib/diff.ts`](../web/src/lib/diff.ts)） |

---

## 6. 对应自动化测试

所有核心离散数学与数据结构算法均有独立单元测试覆盖：

```bash
# 运行内核算法单测（DAG / Bernstein 并发 / BFS / 权限策略 / 子代理）
pnpm --filter @paw/kernel test

# 运行服务端算法与多语言依赖图单测（环检测 / 拓扑分层 / Fork LCA / 6 语言依赖图 / 288 组真值表模型检验）
pnpm --filter @paw/server exec tsx tests/algorithms.test.ts
```

- [`server/tests/algorithms.test.ts`](../server/tests/algorithms.test.ts)：集中覆盖 `dag.ts`、`fork-tree.ts`、`policy.ts`（含 `verifyPolicyRuleTable` 288 组模型检验）与 `dep-graph.ts` 六语言解析与影响面分析。
- [`kernel/tests/kernel.test.ts`](../kernel/tests/kernel.test.ts)：覆盖 `runAgent` 中的 Bernstein 并发调度、RAW 因果保序、BFS 可达闭包与权限策略。
