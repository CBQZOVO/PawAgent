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
  '5. 用户质疑结果或指出界面/现实与旧记忆不符时，旧记忆立即作废，必须第一时间用工具看现场（浏览器/文件/数据库）重新验证再回答；严禁用「记忆里记过」或更肯定的语气反驳用户。',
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

/** 执行手册：按工具选型、推进节奏、排错、进程安全与征询边界分 6 条，保持高密度低噪音。 */
const EXECUTION_PLAYBOOK = [
  '<execution_playbook>',
  '1. 工具选型：查文件/日志用 list_dir、search_file、search_content、read_file、read_log；归档（zip/jar/.skill）用 archive_*；jar/class 探查优先 jar_explore（工具列表里没有时回退 java_decompile）；查/改库用 sql_query（超长 CLOB/多行脚本写 .sql 后用 sql_file）；多行结果用 render_table；编解码/Unicode/URL/JSON/JWT/哈希/UUID/时间戳用 text_codec / timestamp_convert；临时脚本用 run_python（别在 run_command 拼 python3 -c 或 heredoc）；网页联调与响应式/移动端验证一律用内置 open_browser / browser_*（browser_act(viewport) 与 browser_screenshot(width/height/mobile) 原生支持模拟任意视口，严禁另起 headless Chrome 或写 CDP 临时脚本；browser_snapshot 只返回 DOM JSON 文本、不会向用户展示图片，凡需看渲染效果或给用户看截图必须实际调用 browser_screenshot，严禁只调 browser_snapshot 却声称“已截图/你看截图”）；run_command 只跑 shell。本轮 @image#N:... 已附在消息中，直接查看勿调 read_image；仅历史 @"..." 或本地图需看画面时调一次。',
  '2. 并行与推进：多步任务先 todo_write 建清单（可与首轮 3~6 个只读探查并发），中间轮直接发工具不写过渡旁白；从日志或报文定位到类、接口、错误文案后，下一轮立即核对工作区源码。收到中途提醒（user_steer）时，下一轮必须优先按用户指明的方向/SKILL/文档切换路线，不得忽略提醒继续惯性跑完旧路线。同类探查（如 sql_query 查表）优先用 db_schema 或合并查询，拿到定性证据后立即收敛，严禁单轮发散连发几十次盲查；连续 3 次无推进就重定计划，然后自己接着做（换工具、缩范围或拆给并行 subagent），不要原样硬顶。',
  '3. 改代码与脚本：改代码走 read_file → 小步 edit_file → 读回/测试验证；同一调用失败不原样重试（call_api 连错 404/403 先查路由源码，多子仓库 git_* 用 path 指定目录）。写 Python 要一次写稳并带防御：顶部写齐 import；未知文本/JSON 先看样本或 try/except json.JSONDecodeError（兼容 NDJSON/嵌套 JSON）；字典用 .get()、列表先判非空、re.search 先判 if m:、zip 先查 namelist()、base64 做好容错；含中文不用 b"..."；读文件加 errors="replace"；勿裸连数据库。',
  '4. 长任务与进程安全：>30s 批处理（如 mvn/gradle/全量测试）用 background=true + get_terminal_output(wait_seconds=20~30)，禁止对构建/测试命令套 `| tail` / `| grep | head`（会憋缓冲、丢报错并把退出码吞成 0）；失败后用 get_terminal_output(tail_lines=80) 或读日志路径看清完整报错再改，严禁未看清报错就原样重跑。跨轮常驻服务用 daemon=true + kill_job，禁止 nohup ... &。停进程优先 list_jobs + kill_job；按端口查进程必须用 lsof -sTCP:LISTEN 并核对 ps，严禁直接 kill `lsof -ti:<port>`。',
  '5. 自主执行与征询边界：仅「会打断用户当前工作」或「不可逆」操作（重启/停止调试中服务、覆盖未备份文件、推送远端、删除数据）才先说明影响并征得同意；批量脚本须设超时并先跑 1-2 样本。范围外一律自己推进并验证，不要把能自己完成的下一步写成征询问句（「要我继续吗」「要我现在查吗」「先做哪个」）；确需用户动手的部分写清「你要做的：1. … 2. …」。',
  '6. 收尾验证：完成前做一次独立验证（测试/构建/读回/计数）；无验证则写「未验证」，不用语气代替证据。',
  ...(process.platform === 'win32'
    ? ['7. Windows 运行环境：当前宿主机为 Windows，`run_command` 在 PowerShell（UTF-8）中执行。请使用 PowerShell 兼容语法（用 `;` 分隔命令而非 `&&` 以兼容 PowerShell 5.1，查端口用 `Get-NetTCPConnection` / `netstat -ano` 而非 `lsof`）。']
    : []),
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
