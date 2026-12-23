// 逻辑审查（logic review）门禁产出契约。
// 放在 server 侧而不是 kernel：它服务于「派单预设 + 门禁产物校验」，不是 Agent 内核能力。
// 子代理的提示词在 server/agents/code-review.md，这里只定义机器可读的那一半，
// 保证 code-review 子代理与外部门禁对 logic-review.json 的字段理解一致。

/** 审查维度：与 code-review 子代理的四维度清单一一对应。 */
export const LOGIC_REVIEW_DIMENSIONS = ['安全', '逻辑', '基础设施', '规范'] as const;

/** 发现严重度：P0/P1/P2 与「待验证」，与子代理的分级口径一致。 */
export const LOGIC_REVIEW_SEVERITIES = ['P0', 'P1', 'P2', '待验证'] as const;

/** 审查模式：MR 模式（以 base_commit 为 diff 基准）与本地模式（当前分支对比基线分支）。 */
export const LOGIC_REVIEW_MODES = ['mr', 'local'] as const;

/** 总体结论：通过 / 不通过 / 证据不足。 */
export const LOGIC_REVIEW_VERDICTS = ['通过', '不通过', '证据不足'] as const;

/** 可用的 output_schema 预设名。 */
export const LOGIC_REVIEW_PRESETS = ['logic-review'] as const;

export type LogicReviewPreset = (typeof LOGIC_REVIEW_PRESETS)[number];

/**
 * logic-review.json 的 JSON Schema。
 * 只用 kernel 内核 validateSchema 支持的关键字（type/required/properties/enum/items），
 * 保证子代理用 structured_output 提交时能被内核直接校验。
 */
export const LOGIC_REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['mode', 'verdict', 'summary', 'findings', 'uncovered'],
  properties: {
    mode: { type: 'string', enum: [...LOGIC_REVIEW_MODES] },
    base: { type: 'string', description: 'diff 基准 commit 或基线分支' },
    head: { type: 'string', description: '被审 commit' },
    verdict: { type: 'string', enum: [...LOGIC_REVIEW_VERDICTS] },
    summary: { type: 'string', description: '一句话结论' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'dimension', 'title', 'location', 'trigger', 'impact', 'fix'],
        properties: {
          severity: { type: 'string', enum: [...LOGIC_REVIEW_SEVERITIES] },
          dimension: { type: 'string', enum: [...LOGIC_REVIEW_DIMENSIONS] },
          title: { type: 'string', description: '一句话说清问题' },
          location: { type: 'string', description: '文件:行号' },
          trigger: { type: 'string', description: '最小触发条件' },
          impact: { type: 'string', description: '实际后果（含为何现有代码没兜住）' },
          fix: { type: 'string', description: '最小修复建议' },
          evidence: { type: 'string', description: '证据（可选）' },
        },
      },
    },
    uncovered: { type: 'array', items: { type: 'string' }, description: '没审到或缺证据的范围' },
  },
};

/** 预设名 → JSON Schema。未知预设返回 undefined（调用方按缺省处理，不静默吞掉）。 */
export function resolveOutputSchemaPreset(preset: unknown): Record<string, unknown> | undefined {
  if (typeof preset !== 'string') return undefined;
  if (!LOGIC_REVIEW_PRESETS.includes(preset as LogicReviewPreset)) return undefined;
  // 深拷贝：Schema 会被塞进子代理提示词与校验器，不能被调用方就地改坏
  return structuredClone(LOGIC_REVIEW_SCHEMA);
}

/**
 * 派单参数归一化：把 `output_schema_preset` 解析成实际 JSON Schema。
 * 显式 `output_schema` 优先——两个来源都给了时以调用方的为准，不静默覆盖。
 */
export function resolveSubagentOutputSchema(args: {
  output_schema?: unknown;
  output_schema_preset?: unknown;
}): Record<string, unknown> | undefined {
  if (args.output_schema && typeof args.output_schema === 'object') {
    return args.output_schema as Record<string, unknown>;
  }
  return resolveOutputSchemaPreset(args.output_schema_preset);
}
