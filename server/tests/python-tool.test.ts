import assert from 'node:assert/strict';
import os from 'node:os';
import { executeRunPython, findPythonBin } from '../src/tools/python.js';
import { runCli, shellPlugin } from '../src/plugins/shell.js';
import { formatApprovalPrompt, sanitizeGlobalAllow } from '../src/agent/permission.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('shellPlugin 注册了 run_python 且权限系统禁止其进入全局白名单', () => {
  assert.ok(shellPlugin.tools.some((t) => t.schema.name === 'run_python'));
  assert.deepEqual(sanitizeGlobalAllow(['read_file', 'run_python', 'run_command']), ['read_file']);
  const prompt = formatApprovalPrompt('run_python', { code: 'print("hello")' });
  assert.equal(prompt.title, '执行 Python 脚本');
  assert.equal(prompt.detail, 'print("hello")');
});

await test('缺少 code 参数或目录不存在时给出明确错误', async () => {
  await assert.rejects(
    () => executeRunPython({ code: '   ' }, { workspace: os.tmpdir(), runCli }),
    /缺少 code 参数/,
  );
  await assert.rejects(
    () => executeRunPython({ code: 'print(1)', cwd: '/no/such/paw-dir-xyz' }, { workspace: os.tmpdir(), runCli }),
    /工作目录不存在/,
  );
});

let hasPython = false;
try {
  await findPythonBin(os.tmpdir());
  hasPython = true;
} catch {
  hasPython = false;
}

if (hasPython) {
  await test('主路径：run_python 直接执行含多行/引号/中文和 sys.argv 的脚本', async () => {
    const code = [
      'import json, sys',
      'msg = "你好 \'世界\' \\"Python\\""',
      'print(json.dumps({"msg": msg, "argv": sys.argv[1:]}, ensure_ascii=False))',
    ].join('\n');
    const out = await executeRunPython(
      { code, args: ['foo', 'bar'] },
      { workspace: os.tmpdir(), runCli },
    );
    const parsed = JSON.parse(out.trim()) as { msg: string; argv: string[] };
    assert.equal(parsed.msg, '你好 \'世界\' "Python"');
    assert.deepEqual(parsed.argv, ['foo', 'bar']);
  });

  await test('异常 traceback 中将临时脚本路径清洗为 <python>', async () => {
    await assert.rejects(
      () => executeRunPython({ code: 'raise ValueError("boom")' }, { workspace: os.tmpdir(), runCli }),
      (err: unknown) => {
        const msg = (err as Error).message;
        assert.ok(msg.includes('<python>'), `expected <python> in: ${msg}`);
        assert.ok(!msg.includes('paw-py-'), `unexpected tmp path in: ${msg}`);
        assert.ok(msg.includes('ValueError: boom'));
        return true;
      },
    );
  });
} else {
  console.log('↷ 跳过实机 Python 执行用例（本机未检测到 python3 / python）');
}

console.log(`\n${pass}/${total} 通过`);
