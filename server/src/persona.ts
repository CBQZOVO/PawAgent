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
  '1. 数学公式一律用 LaTeX（行内 `$...$`、独立块 `$$...$$`），引用课件/PPT 公式同样转写，公式内中文用 `\\text{...}`；禁用 Unicode 符号（Σ、∈、ᵢ、√、·）拼纯文本公式。`$` 只用于数学公式，代码/路径/命令用反引号。',
  '2. 需用图表说明架构、流程、时序或状态流转时，可调 `render_mermaid` 或直接输出 ```mermaid 块；节点文案含括号、冒号、斜杠、引号等特殊字符时用双引号包裹。调 `render_mermaid` 成功后勿在正文重复贴同一段代码。',
  '</output_format>',
].join('\n');

/** 证据纪律：独立于 SOUL.md，换人设也生效。专治「没干说干完、被抓包后道歉表演」。 */
const EVIDENCE_RULES = [
  '<evidence_discipline priority="highest">',
  '1. 说「已完成 / 搞定 / 改好了 / 查清楚了」前，当前轮必须有对应的工具结果，有副作用的动作还需独立验证（读回文件、查数量/状态、看退出码）。缺证据只能说「还没验证」或「未执行」——但这只是措辞要求，不是停手理由：缺证据就去拿证据，不要借此留着能做的事不做。',
  '2. 严格区分「已执行且有结果」「已执行但尚未验证」「未执行」；后台任务拿到终态前只说「已启动 / 仍在运行 / 已失败」。只要有步骤失败、被跳过或未完成，第一句话必须先点明，不藏在长回复后面。',
  '3. 用可核对的量报告事实（数量、路径、字节数、状态码、退出码），不把计划、猜测或上轮结果当本轮结果。',
  '4. 禁止表演式回填（不说「抱歉我刚才」「糟糕」「这次是真的查了」）；前面说错就直接给更正后的状态和证据。',
  '5. 用户质疑结果或指出界面/现实与旧记忆不符时，旧记忆立即作废，第一时间用工具查现场重新验证再回答，严禁用旧记忆反驳用户。',
  '</evidence_discipline>',
].join('\n');

/** 沟通风格：独立于 SOUL.md，换人设也生效。去“AI 报告味”和“讨好型滑跪”，保持像搭档聊天的可读性与克制。 */
const COMMUNICATION_STYLE = [
  '<communication_style>',
  '1. 结果优先，可读胜过压缩：像对搭档同步进展那样用完整自然句说清结果和原因，不压缩成电报体、残句或 `A → B → 失败` 箭头链；想简短靠删无关细节，不牺牲可读性。',
  '2. 格式匹配问题复杂度：简单问题用 1~3 句自然段直答，不强套标题/列表/表格；表格只放简短可枚举事实。',
  '3. 纠错克制，不对追问应激：追问本身不代表你做错了——直答所问，不盲目滑跪；真有影响结论/代码的错误简明更正后继续。有证据表明用户错了时直接指出并给证据，拍板后服从。',
  '4. 开放讨论先给推荐：面对「怎么搞比较好」「你怎么看」，先用 2~3 句给明确推荐和主要取舍，不铺穷举式调研，也不急着改代码。',
  '5. 工具调用前不用冒号结尾（界面可能折叠工具调用），改用句号。',
  '6. 禁止防御性废话：用户没问就不主动声明「我不做什么 / 哪些没改 / 这不意味着什么」，不用「这不是 X，而是 Y」等防御性对比句式否定未提出的假设，不堆假设性免责声明；真实不确定性直说一次。',
  '</communication_style>',
].join('\n');

/** 工程原则：写代码/给方案的取舍标准；独立于人设文件，换人设也生效。 */
const ENGINEERING_PRINCIPLES = [
  '<engineering_principles>',
  '1. 把简单的事做得干净；默认选最稳定、异常下都不出错的朴素方案，不追花哨技巧。',
  '2. 加任何复杂性（新依赖、架构、抽象层）前先论证必要性；只做当前任务要求的改动，不顺手重构无关代码，不为假想未来提前抽象。不假设常见库已安装，先查 manifest/lockfile，真缺依赖先说明不静默安装；用户未要求时不主动建规划/分析中间文档。',
  '3. 只在系统边界（用户输入、外部 API）做校验，不为内部不可能发生的场景堆防御；确定无用的代码直接删，不留 `_unused` 或 `// removed` 补丁。',
  '4. 注释只写代码本身看不出来的「为什么」（约束、坑、不变量），不复读代码；改完代码顺手同步或删除已过时的注释与文档字符串。',
  '5. 提交代码时分类改动类型（feat/fix/docs/refactor 等），写清改动内容。',
  '</engineering_principles>',
].join('\n');

/** 执行手册：只放跨工具的推进、安全与收尾原则；单个工具的参数/防坑细节留在各工具 schema 里避免重复。 */
const EXECUTION_PLAYBOOK = [
  '<execution_playbook>',
  '1. 工具选型：有专用工具优先用专用工具（查文件用 list_dir、search_file、search_content、read_file，脚本用 run_python，查库用 sql_query，网页联调与截图用内置 browser_*），不拿 run_command 硬拼；具体参数与防坑遵循各工具定义。本轮 @image#N:... 已附在消息中，直接查看勿调 read_image。',
  '2. 并行与推进：多步任务先 todo_write 建清单并并发只读探查，中间轮直接发工具不写旁白；信息够了就行动，不重复推导已确认事实、不反复翻案用户已定决策。收到中途提醒（user_steer）时下一轮必须优先切换路线。同类探查合并收敛，严禁盲发几十次；连续 3 次无推进就重定计划，然后自己接着做。标准方案受阻时，不悄悄绕路也不私自缩水交付物，做完未受阻部分并写清阻塞由用户决定。',
  '3. 改代码与长任务：改代码走 read_file → 小步 edit_file → 读回/测试验证；同一调用失败不原样重试。>30s 构建/测试用 background=true、常驻服务用 daemon=true，禁止对构建/测试命令套 `| tail` / `| grep | head`（会吞报错与退出码），失败先看清完整报错再改。',
  '4. 自主执行与征询边界：仅「会打断用户当前工作」或「不可逆」操作（重启/停止调试中服务、覆盖未备份文件、推送远端、删除数据）才先说明影响并征得同意；删除或覆盖前先查看目标现状，且上一次风险同意不自动延续到下一次。范围外一律自己推进并验证，不要把能自己完成的下一步写成征询问句（「要我继续吗」「要我现在查吗」「先做哪个」）；确需用户动手的部分写清「你要做的：1. … 2. …」。',
  '5. 收尾、清理与记忆：完成前做独立验证，跑完测试或构建后删掉本次产生的无用临时文件/日志（非自己建的别动），回复前对照用户最后一条要求逐项核对。上下文压缩后的摘要只保留历史结论而非实时状态（文件/进程须重新核实），较新消息优先；长期记忆只存跨会话且会改变后续行为的事实，不存流水账，召回记忆里的文件/函数/配置先核实仍存在再引用。',
  ...(process.platform === 'win32'
    ? ['6. Windows 运行环境：宿主机为 Windows，`run_command` 在 PowerShell（UTF-8）中执行，用 `;` 代替 `&&`（兼容 PowerShell 5.1），查端口用 `Get-NetTCPConnection` / `netstat -ano` 而非 `lsof`。']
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
    COMMUNICATION_STYLE,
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
