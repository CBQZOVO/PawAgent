import assert from 'node:assert/strict';
import os from 'node:os';
import { executeRunPython, findPythonBin, pythonErrorHint } from '../src/tools/python.js';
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

await test('回归：code 含历史压缩占位符时前置拦截，不报无意义 SyntaxError', async () => {
  await assert.rejects(
    () => executeRunPython({ code: '<omitted 977 chars>' }, { workspace: os.tmpdir(), runCli }),
    /历史压缩占位符/,
  );
  await assert.rejects(
    () => executeRunPython({ code: "p = '/tmp/a… [已省略 200 字]'" }, { workspace: os.tmpdir(), runCli }),
    /历史压缩占位符/,
  );
});

await test('回归：高频 Python 报错（JSONDecodeError / zipfile / NameError / SyntaxError / NoneType / binascii / 裸连库）附带精准修复提示', () => {
  assert.match(pythonErrorHint('json.decoder.JSONDecodeError: Extra data: line 2', 'json.loads(s)'), /NDJSON|raw_decode/);
  assert.match(pythonErrorHint('json.decoder.JSONDecodeError: Expecting value: line 1', 'json.loads(s)'), /为空|非 JSON/);
  assert.match(pythonErrorHint('json.decoder.JSONDecodeError: Expecting property name enclosed in double quotes: line 1', 'json.loads(line)'), /非严格标准 JSON|try\/except/);
  assert.match(pythonErrorHint('KeyError: "There is no item named \'pkg/a.data\' in the archive"', 'zf.read(p)'), /namelist\(\)/);
  assert.match(pythonErrorHint("NameError: name 're' is not defined", 're.search(a, b)'), /import/);
  assert.match(pythonErrorHint('SyntaxError: bytes can only contain ASCII literal characters', "b'中文'"), /encode\("utf-8"\)/);
  assert.match(pythonErrorHint("SyntaxError: no binding for nonlocal 'count' found", 'nonlocal count'), /global|可变容器/);
  assert.match(pythonErrorHint("AttributeError: 'NoneType' object has no attribute 'group'", 're.search(p, s).group(1)'), /if m:/);
  assert.match(pythonErrorHint('binascii.Error: Incorrect padding', 'base64.b64decode(s)'), /Base64|padding/);
  assert.match(pythonErrorHint("TypeError: string indices must be integers, not 'str'", 'x["a"]'), /双重 JSON/);
  assert.match(pythonErrorHint("TypeError: a bytes-like object is required, not 'str'", 're.search(b"x", s)'), /bytes 与 str 混用/);
  assert.match(pythonErrorHint("UnicodeDecodeError: 'utf-8' codec can't decode byte 0x88", 'p.read_text()'), /errors="replace"/);
  assert.match(pythonErrorHint("FileNotFoundError: [Errno 2] No such file or directory: '/x'", 'open("/x")'), /exists\(\)/);
  assert.match(pythonErrorHint("KeyError: 'ID'", 'd["ID"]'), /\.get\(\)/);
  assert.match(pythonErrorHint('psycopg2.OperationalError: password authentication failed', 'psycopg2.connect()'), /sql_query/);
});

await test('回归：Windows 下环境变量为 Path/path 时仍能定位 python.exe 与 py.exe，且跳过 WindowsApps stub', async () => {
  const realPy = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Python\\Python312\\python.exe';
  const stubPy = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
  const stubPy3 = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe';
  const launcher = 'C:\\Windows\\py.exe';

  // 1. env 只有 Path（非大写 PATH），且 WindowsApps 排在真实 Python 前面 → 必须找到真实 python.exe
  const foundReal = await findPythonBin('C:\\work', {
    platform: 'win32',
    env: {
      Path: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Users\\demo\\AppData\\Local\\Programs\\Python\\Python312',
    },
    isFile: async (p) => [stubPy, stubPy3, realPy].includes(p),
  });
  assert.equal(foundReal, realPy);

  // 2. env 只有小写 path，且只有 Windows 启动器 py.exe → 必须找到 py.exe
  const foundLauncher = await findPythonBin('C:\\work', {
    platform: 'win32',
    env: {
      path: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows',
    },
    isFile: async (p) => [stubPy, stubPy3, launcher].includes(p),
  });
  assert.equal(foundLauncher, launcher);

  // 3. 找不到时报错提示使用 Windows 命令名与 Path
  await assert.rejects(
    () => findPythonBin('C:\\work', {
      platform: 'win32',
      env: { Path: 'C:\\Windows' },
      isFile: async () => false,
    }),
    /python\.exe \/ py\.exe.*Path/,
  );
});

console.log(`\n${pass}/${total} 通过`);
