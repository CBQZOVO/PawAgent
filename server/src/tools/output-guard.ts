// 超大工具输出落盘截断保护：
// 避免单次 run_command / run_python / search_content 吐出几百 KB ~ 1MB+ 文本撑爆会话数据库与上下文。
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SPILL_DIR = path.join(os.tmpdir(), 'paw-tool-outputs');
let spillSeq = 0;

export interface SpillOptions {
  toolName: string;
  /** 触发落盘截断的字符阈值（默认 32000，约 32KB） */
  maxChars?: number;
  /** 保留头部字符数（默认 16000） */
  headChars?: number;
  /** 保留尾部字符数（默认 8000） */
  tailChars?: number;
}

/**
 * 若输出超过 maxChars，则把完整内容写入系统临时目录并返回「头部 + 落盘路径提示 + 尾部」。
 * 写盘失败时退回纯内存截断，保证永不抛错影响主流程。
 */
export async function spillLargeOutput(output: string, opts: SpillOptions): Promise<string> {
  const maxChars = opts.maxChars ?? 32_000;
  if (!output || output.length <= maxChars) return output;

  const headChars = opts.headChars ?? Math.floor(maxChars * 0.5);
  const tailChars = opts.tailChars ?? Math.floor(maxChars * 0.25);
  const omitted = Math.max(0, output.length - headChars - tailChars);
  const kb = (output.length / 1024).toFixed(1);

  let spillHint = '';
  try {
    await mkdir(SPILL_DIR, { recursive: true });
    const safeName = opts.toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const file = path.join(SPILL_DIR, `${safeName}-${process.pid}-${Date.now()}-${++spillSeq}.txt`);
    await writeFile(file, output, 'utf-8');
    spillHint = `；完整内容已保存至 ${file}（可用 read_file / search_content 按需查阅）`;
  } catch {
    spillHint = '（请缩小查询范围或分页过滤）';
  }

  return (
    output.slice(0, headChars)
    + `\n\n… [输出过大：共 ${kb} KB，已省略中间 ${omitted} 字符${spillHint}] …\n\n`
    + output.slice(-tailChars)
  );
}
