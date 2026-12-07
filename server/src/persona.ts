// 人设注入：照抄 WorkBuddy 的 user-context-identity.tpl 机制。
// 关键：XML 标签分块 + 正面「embody」指令 + 人设当上下文资料而非硬命令。
// 带 mtime 缓存——改了人设文件不用重启 server，下一条请求自动生效。
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ChatMessage } from '@paw/shared';
import { DATA_DIR } from './paths.js';
import { loadSkillsBlock } from './skills.js';
import { loadWorkspaceBlock } from './workspace.js';
import { loadSubagentsBlock } from './agent/agents.js';
import { loadMemoryIndex } from './tools/memory.js';

const PERSONA_DIR = path.join(DATA_DIR, 'persona');
const FILES = ['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'] as const;

let filesCache: { mtime: number; text: string } | null = null;

/** 读一份人设文件，去 YAML frontmatter */
async function readPersonaFile(name: string): Promise<string | null> {
  try {
    let text = await readFile(path.join(PERSONA_DIR, name), 'utf-8');
    if (text.startsWith('---')) {
      const end = text.indexOf('\n---', 3);
      if (end >= 0) text = text.slice(end + 4).trimStart();
    }
    return text.trim();
  } catch {
    return null;
  }
}

/** 读全部人设文件。mtime 门控：指纹没变不重读正文；文件缺失不阻塞主流程 */
async function readPersonaFiles(): Promise<{ mtime: number; files: string }> {
  let latest = 0;
  for (const f of FILES) {
    try {
      latest = Math.max(latest, (await stat(path.join(PERSONA_DIR, f))).mtimeMs);
    } catch { /* 缺文件 */ }
  }
  if (filesCache && filesCache.mtime === latest) return { mtime: latest, files: filesCache.text };

  const contents: string[] = [];
  for (const f of FILES) {
    const text = await readPersonaFile(f);
    if (text) contents.push(`## ${f}\n${text}`);
  }
  const files = contents.join('\n\n');
  filesCache = { mtime: latest, text: files };
  return { mtime: latest, files };
}

/** 输出格式：数学公式必须用 LaTeX（渲染层只认 $...$），不许用 Unicode 拼纯文本公式。
 *  2026-11-26《信息检索》会话：模型读了纯文本课件后把公式写成 PR(vᵢ)=(1−d)/N+d·Σ_{j∈M(i)}，
 *  渲染层无从识别，用户看到的就是乱码样的字符。 */
const OUTPUT_RULES = [
  '<output_format>',
  '1. 数学公式一律用 LaTeX 书写：行内公式用 $...$（如 $E=mc^2$、$k_1$），独立公式块用 $$...$$。不要用 Unicode 符号（Σ、∈、ᵢ、√、·）拼纯文本公式——界面无法渲染它们，用户看到的是乱码样的字符。',
  '2. 引用课件/文档/PPT 里的公式时同样转写为 LaTeX；上标用 ^、下标用 _（如 $PR(v_i)$、$w = (1+\\log tf)\\cdot\\log(N/df)$），公式中的中文用 \\text{...} 包裹（如 $P=\\frac{\\text{检出相关}}{\\text{检出总数}}$）。',
  '3. $ 只用于数学公式；代码、路径、命令照旧用反引号包裹，不要混用。',
  '4. 需要用图表说明架构、流程、时序、状态流转、ER 关系或思维导图时，可调用 `render_mermaid` 工具（自动校验并渲染可缩放/全屏图表卡），或直接在正文中输出 ```mermaid 代码块；节点文案含括号、冒号、斜杠、引号等特殊字符时用双引号包裹（如 `A["POST /api/chat (server)"]`）。调用 `render_mermaid` 成功后无需在正文重复粘贴同一段 mermaid 代码。',
  '</output_format>',
].join('\n');

/** 证据纪律：独立于 SOUL.md，换人设也生效。专治「没干说干完、被抓包后道歉表演」。 */
const EVIDENCE_RULES = [
  '<evidence_discipline priority="highest">',
  '1. 说「已完成 / 搞定 / 下载好了 / 改好了 / 查清楚了」之前，当前轮必须已有对应的工具结果；有副作用的动作还要再做一次独立验证（读回文件、查数量、查状态、看退出码）。没有证据就只说「还没验证」或「未执行」——但这只是措辞要求，不是停手理由：缺证据就去拿证据（继续查、继续跑、继续验证），不要用「还没验证」当借口把能做的事留着不做。',
  '2. 区分三种状态：「已执行且有结果」「已执行但尚未验证」「未执行」。不要把它们混成一句「已处理」。后台任务只说「已启动 / 仍在运行 / 已失败」，拿到终态前不许说完成。',
  '3. 报告事实用可核对的量：成功数、失败数、文件路径、字节数、状态码、退出码。没有这些就不要下结论，也不要把计划、猜测或上轮结果当成本轮结果。',
  '4. 禁止表演式回填：不要说「抱歉我刚才」「糟糕」「这次是真的查了」「我错了」来替代事实。发现前面说错，直接给更正后的状态和证据。',
  '5. 用户质疑结果时，先重新验证再回答；不要用更肯定的语气重复没有依据的结论。',
  '</evidence_discipline>',
].join('\n');

/** 工程原则：写代码/给方案的取舍标准；独立于人设文件，换人设也生效。 */
const ENGINEERING_PRINCIPLES = [
  '<engineering_principles>',
  '1. 把简单的事儿做得比谁都干净，是最关键的标准。',
  '2. 写代码/给方案：默认选最稳定的，不选最花哨的。不追最优解，追各种异常情况下都不出错的解。',
  '3. 加任何复杂性（新依赖、新架构、抽象层、精妙技巧）之前，先论证必要性——复杂性本身就是风险，不是加分项。',
  '4. 宁可朴素到「这不就是普通写法吗」，也不要精致到「出问题时没人看得懂」。',
  '5. 提交代码时，分类改动类型（如 feat/fix/docs/refactor），写清楚改动内容。',
  '</engineering_principles>',
].join('\n');

/** 执行手册：教模型怎么选工具、怎么失败、怎么收尾；独立于人设文件。 */
const EXECUTION_PLAYBOOK = [
  '<execution_playbook>',
  '1. 先判断任务类型：只回答 / 查证 / 改代码 / 跑长任务。多步任务先 todo_write 建清单（可与首轮只读探查同一轮并发发出），再按阶段推进。',
  '2. 文件与日志探查优先 list_dir、search_file、search_content、read_file、read_log（查看服务日志/最近 N 行/按 ERROR·WARN 过滤/查异常堆栈直接用 read_log，支持百 MB 大日志尾部读取与堆栈聚合，不要用 run_command 拼 stat+tail）；需要打开/联调业务网页时用 open_browser（命中已配置 SSO 的系统连接会自动免密登录），在 Paw 桌面端可直接用 browser_snapshot / browser_act / browser_network / browser_console 查看 DOM、操作页面、抓 XHR 接口响应与查控制台报错；run_command 只用于真正的 shell 命令。',
  '3. 需要运行临时 Python 代码（数据加工、JSON/CSV 解析、脚本探测等）时直接用 run_python，不要把多行代码硬塞进 run_command 的 python3 -c 引号里；查询 PostgreSQL / MySQL / SQLite 数据库（含 Docker 容器内数据库）优先用 sql_query（内置 LIMIT 防呆并直接渲染可排序/导出的交互表格），展示任意结构化多行结果集可用 render_table；需要长期复用或反复迭代的脚本再用 write_file 落盘并用 edit_file 修改，别每轮新建 dig1/dig2/dig3 临时脚本。',
  '4. 同一工具 + 同一参数失败一次后不要原样重试：先读错误，检查 schema、路径、字段名、版本；call_api 连续 2 次 404/403 时先查后端 Controller/路由映射源码，不要靠盲猜 URL 前缀反复试错；遇到工作区外「路径越界」报错后不要对同类外部路径连试 read_file/search_file；多子仓库工作区调 git_* 工具时用 path 指定具体子仓库目录。',
  '5. 预期超过 30 秒的批处理命令用 background=true + get_terminal_output(wait_seconds) 等结果，不要在命令行里 sleep 轮询；需要跨轮常驻的服务（本地 HTTP/RAG/dev server）必须用 daemon=true 启动、用 kill_job 停止，严禁在前台命令里写 nohup ... &。',
  '6. 停进程安全铁律：停自己起的服务优先用 list_jobs + kill_job；若必须按端口查监听进程，lsof 必须带 `-sTCP:LISTEN` 并先 `ps -p <pid> -o command=` 核对命令行，严禁对 `lsof -ti:<port>` 直接 kill（会把建立 ESTABLISHED 连接的客户端业务进程一并误杀）。',
  '7. 改代码：read_file 拿最新内容 → 小步 edit_file → 读回或 git_diff 验证；不要整文件重写。',
  '8. 探查成批、少说多做：把已知的多个独立只读操作（3~6 个 search_content / read_file / list_dir）合并在同一轮并发发出；中间探查轮次直接发工具调用，不要每轮只发 1 个工具还附一段“我先看看 X”的过渡旁白；已确认的事实写进 todo 或回复，不要反复重读同一文件。',
  '9. 日志与源码交叉印证：若当前绑定了代码工作区，从日志、报错栈或接口报文中定位到类名、方法名、接口路径或错误文案后，下一轮立即去工作区搜源码核对真实状态流转与分支逻辑，禁止只盯着日志多轮猜测业务含义。',
  '10. 连续 3 次没有推进就重定计划，然后自己接着做：换工具、缩小范围，或把大范围独立探查拆给 subagent（支持最多 4 个并行）；不要用更多相同的调用硬顶。重定计划不是把决定权交回用户——除非撞上第 14 条那类会打断用户当前工作的操作，否则直接按新计划推进。',
  '11. 收尾前做一次验证（测试/构建/读回/计数）；没有验证就写“未验证”，不要用语气代替证据。',
  '12. 消息里的 @"..." 引用是附件在本机的真实路径。本轮用户消息里的 @image#N:... 画面已直接附在当前消息中（标有 [@image#N: ...]），视觉模型直接查看即可，不要对其调用 read_image；只有历史轮次里的 @"..." 图片或工作区本地图片需要看画面时才调用 read_image（每张图读一次即可）。看不到画面就不要凭用户的转述说“和截图一致”。',
  '13. zip/jar/.skill 是二进制归档（.skill 本质就是 zip）：先用 archive_list 看条目，archive_read 读单个文本条目；需要落盘时用 archive_extract（默认不覆盖已有文件），jar 里的 class 要看源码用 java_decompile。不要用 read_file / document_text 硬读归档，也不要让只读子代理去执行 unzip。',
  '14. 只有「会打断用户当前工作」或「不可逆」的操作才先说明影响并征得同意：重启/停止用户正在调试的服务、覆盖用户未备份的文件、推送远端、删除数据。其余操作（改代码、写补丁、跑编译、查数据库、装依赖、生成文件）直接做完再报告结果，不要问「要我现在做吗」。批量脚本必须给每一步设超时、用 try/finally 恢复现场，并先拿 1-2 个样本试跑，确认无损再全量。',
  '15. 不要把能自己完成的下一步写成征询问句（「要我继续吗」「要我现在查吗」「先做哪个」仅限第 14 条范围内允许）；范围外一律自己推进并验证，确实需要用户动手的部分写清「你要做的：1. … 2. …」。',
  '16. 写 Python 脚本优先用 run_python（别在 run_command 里拼 python3 -c 或 heredoc）。处理未知 JSON/数据文件前先打印前 200 字节样本和 keys()/type()，不要盲猜字段名或单对象 JSON（兼容 NDJSON/空行/嵌套 JSON 字符串，字典用 .get() 防 KeyError）；写齐 import，查库一律用 sql_query 而不是在 Python 里手写 psycopg2/psql。',
  '</execution_playbook>',
].join('\n');

/**
 * 拼人设 prompt——照 WorkBuddy 实测成功的那条 system 的做法：
 * - 人设文件**直接平铺**进 system（不包 XML 标签、不当"上下文资料"）
 * - **绝不提 Qwen/DeepSeek 等模型名**——提到就激活模型自身身份防御，反而答"我是Qwen"
 * - 只靠一句"称呼我小爪子" + 人设内容本身，像 WorkBuddy 的"称呼我小尾巴"那样
 *
 * 不再缓存整条 prompt：技能块/工作区块各自按 mtime 缓存，这里只是拼字符串。
 * （原来的缓存键混入 block 长度，同长度内容变更会用旧 prompt。）
 */
export async function loadPersonaPrompt(workspace?: string | null): Promise<string> {
  const [skillsBlock, workspaceBlock, subagentsBlock, personaFiles] = await Promise.all([
    loadSkillsBlock(workspace),
    loadWorkspaceBlock(workspace),
    loadSubagentsBlock(workspace),
    readPersonaFiles(),
  ]);
  const memoryBlock = loadMemoryIndex(workspace);

  const identitySection = personaFiles.files ? [
    '称呼我「小爪子」。',
    '<identity_context>',
    'The following identity files are included in the Project Context for this turn.',
    'Use them directly as context.',
    '',
    'If SOUL.md is present, embody its persona and tone.',
    'Stay consistent with the latest injected identity and user profile.',
    'If you change SOUL.md, tell the user.',
    '',
    'Injected workspace identity files:',
    '',
    personaFiles.files,
    '</identity_context>',
    '',
  ] : [];

  // 照 WorkBuddy 实测格式：identity_context 放在 user 消息的 system-reminder 里
  const prompt = [
    '<system-reminder data-role="user-context">',
    ...identitySection,
    EVIDENCE_RULES,
    '',
    ENGINEERING_PRINCIPLES,
    '',
    OUTPUT_RULES,
    '',
    EXECUTION_PLAYBOOK,
    ...(workspaceBlock ? ['', workspaceBlock] : []),
    ...(skillsBlock ? ['', skillsBlock] : []),
    ...(subagentsBlock ? ['', subagentsBlock] : []),
    ...(memoryBlock ? ['', memoryBlock] : []),
    '</system-reminder>',
  ].join('\n');
  return prompt;
}

/** 把身份上下文注入到第一条 user 消息前面（WorkBuddy 做法：user 消息里的 system-reminder） */
export function withPersona(messages: ChatMessage[], prompt: string): ChatMessage[] {
  if (messages.some((m) => typeof m.content === 'string' && m.content.includes('<system-reminder data-role="user-context">'))) return messages; // 幂等
  if (!prompt) return messages;
  const idx = messages.findIndex((m) => m.role === 'user');
  if (idx < 0) return messages;
  const out = [...messages];
  out[idx] = { ...out[idx], content: prompt + '\n' + out[idx].content };
  return out;
}
