import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toolStepSummary } from '@paw/shared';
import { executeDiffFiles, executeJsonQuery, executeTextCodec, executeTimestampConvert } from '../src/plugins/devtools.js';
import { executeTool } from '../src/tools/index.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('Base64 编解码：支持 UTF-8、URL-Safe 与无 padding 自动补齐，非法输入报错', () => {
  const b64 = executeTextCodec({ action: 'base64_encode', input: '你好 Paw!+/' });
  assert.equal(executeTextCodec({ action: 'base64_decode', input: b64 }), '你好 Paw!+/');

  const urlSafe = executeTextCodec({ action: 'base64_encode', input: '你好?a=1&b=2', url_safe: true });
  assert.ok(!/[+/=]/.test(urlSafe), 'URL-Safe Base64 不应含 + / =');
  assert.equal(executeTextCodec({ action: 'base64_decode', input: urlSafe }), '你好?a=1&b=2');

  // 含换行空白且少 = padding 也能正确解码
  assert.equal(executeTextCodec({ action: 'base64_decode', input: 'aGVs\nbG8' }), 'hello');

  assert.throws(() => executeTextCodec({ action: 'base64_decode', input: 'not@valid!base64' }), /不是合法的 Base64/);
});

await test('Unicode ↔ 中文互转：支持 \\uXXXX、\\u{...} 扩展码点与 HTML 实体', () => {
  const esc = executeTextCodec({ action: 'unicode_encode', input: '中文😀' });
  assert.equal(esc, '\\u4e2d\\u6587\\u{1f600}');
  assert.equal(executeTextCodec({ action: 'unicode_decode', input: esc }), '中文😀');

  const htmlHex = executeTextCodec({ action: 'unicode_encode', input: '中', format: 'html_hex' });
  assert.equal(htmlHex, '&#x4E2D;');
  assert.equal(executeTextCodec({ action: 'unicode_decode', input: '&#x4E2D;&#25991;' }), '中文');
});

await test('URL 编解码与参数拆解', () => {
  const enc = executeTextCodec({ action: 'url_encode', input: '订单 明细&v=1' });
  assert.equal(executeTextCodec({ action: 'url_decode', input: enc }), '订单 明细&v=1');

  const parsed = executeTextCodec({
    action: 'url_parse',
    input: 'https://example.com/api/orders?name=%E5%BC%A0%E4%B8%89&year=2026#top',
  });
  assert.match(parsed, /Origin\s*: https:\/\/example\.com/);
  assert.match(parsed, /name = 张三/);
  assert.match(parsed, /year = 2026/);
  assert.match(parsed, /Hash\s*: #top/);
});

await test('JSON 格式化、压缩、转义与反转义', () => {
  const pretty = executeTextCodec({ action: 'json_format', input: '{"a":1,"b":"中"}', indent: 2 });
  assert.equal(pretty, '{\n  "a": 1,\n  "b": "中"\n}');
  assert.equal(executeTextCodec({ action: 'json_minify', input: pretty }), '{"a":1,"b":"中"}');

  const escaped = executeTextCodec({ action: 'json_escape', input: '{"k":"v"}\nline2' });
  assert.equal(executeTextCodec({ action: 'json_unescape', input: escaped }), '{"k":"v"}\nline2');
});

await test('JWT 解析、Hash 计算与批量 UUID 生成', () => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub: 'u-1', iat: 1700000000, exp: 1700003600 })).toString('base64url');
  const jwtOut = executeTextCodec({ action: 'jwt_decode', input: `Bearer ${h}.${p}.sig123` });
  assert.match(jwtOut, /"alg": "HS256"/);
  assert.match(jwtOut, /"sub": "u-1"/);
  assert.match(jwtOut, /exp:.*已过期/);

  assert.equal(
    executeTextCodec({ action: 'hash', input: 'hello', algorithm: 'md5' }),
    '5d41402abc4b2a76b9719d911017c592',
  );
  assert.equal(
    executeTextCodec({ action: 'hash', input: 'hello', algorithm: 'sha256' }),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  );

  const uuids = executeTextCodec({ action: 'uuid', count: 3 }).split('\n');
  assert.equal(uuids.length, 3);
  for (const id of uuids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  }
});

await test('timestamp_convert：自动识别秒/毫秒/微秒、日期字符串、自定义时区与当前时间', () => {
  const fromSec = executeTimestampConvert({ value: '1700000000', timezone: 'Asia/Shanghai' });
  assert.match(fromSec, /识别单位\s*: s/);
  assert.match(fromSec, /秒 \(s\)\s*: 1700000000/);
  assert.match(fromSec, /毫秒\(ms\)\s*: 1700000000000/);
  assert.match(fromSec, /2023-11-15 06:13:20\.000 \(Asia\/Shanghai/);
  assert.match(fromSec, /2023-11-14T22:13:20\.000Z/);

  const fromMs = executeTimestampConvert({ value: '1700000000123', timezone: 'UTC' });
  assert.match(fromMs, /识别单位\s*: ms/);
  assert.match(fromMs, /2023-11-14 22:13:20\.123/);

  const fromDate = executeTimestampConvert({ value: '2026-12-09T10:41:55+08:00', timezone: 'Asia/Shanghai' });
  assert.match(fromDate, /2026-12-09 10:41:55\.000/);
  assert.match(fromDate, /2026-12-09T02:41:55\.000Z/);

  const nowOut = executeTimestampConvert({});
  assert.match(nowOut, /秒 \(s\)\s*: \d{10}/);

  assert.throws(() => executeTimestampConvert({ value: 'not-a-date' }), /无法解析时间值/);
  assert.throws(() => executeTimestampConvert({ timezone: 'Mars/Olympus' }), /无效的时区名称/);
});

await test('主路径验收：通过 executeTool 调用已注册的 text_codec / timestamp_convert 及摘要生成', async () => {
  const r1 = await executeTool('text_codec', { action: 'base64_encode', input: 'paw' }, 'dt1', {});
  assert.equal(r1.isError, false);
  assert.equal(r1.content, 'cGF3');

  const r2 = await executeTool('timestamp_convert', { value: '1700000000', timezone: 'UTC' }, 'dt2', {});
  assert.equal(r2.isError, false);
  assert.match(r2.content, /2023-11-14T22:13:20\.000Z/);

  assert.equal(toolStepSummary('text_codec', { action: 'unicode_decode' }), 'Unicode 转中文');
  assert.equal(toolStepSummary('timestamp_convert', { value: '1700000000' }), '转换时间戳 1700000000');
  assert.equal(toolStepSummary('text_codec', { action: 'gzip_decompress' }), 'Gzip 解压');
  assert.equal(toolStepSummary('multi_edit', { path: '/tmp/foo.ts', edits: [{}, {}] }), '批量编辑 foo.ts（2 处）');
  assert.equal(toolStepSummary('archive_search', { path: '/tmp/a.jar', pattern: 'SYNC_BATCH' }), '归档内搜索 SYNC_BATCH');
  assert.equal(toolStepSummary('db_schema', { action: 'describe_table', table: 'app_orders' }), '查看表结构 app_orders');
  assert.equal(toolStepSummary('json_query', { action: 'get', path: 'controls[0].id' }), 'JSON 提取 controls[0].id');
  assert.equal(toolStepSummary('diff_files', { file_a: '/a/old.json', file_b: '/b/new.json' }), '对比文件 old.json ↔ new.json');
  assert.equal(toolStepSummary('http_request', { method: 'POST', url: 'http://localhost:5200/api/orders?a=1' }), 'POST http://localhost:5200/api/orders?a=1');
});

await test('主路径：text_codec 支持 gzip_compress / gzip_decompress 往返编解码', () => {
  const sample = JSON.stringify({ form: '订单表单', controls: [{ id: 'ORD_DATE', label: '下单日期' }] });
  const compressed = executeTextCodec({ action: 'gzip_compress', input: sample });
  assert.ok(compressed.length > 0 && !compressed.includes('ORD_DATE'));
  const restored = executeTextCodec({ action: 'gzip_decompress', input: compressed });
  assert.equal(restored, sample);
});

await test('主路径：json_query 支持 inspect/get/search/diff 与 base64+gunzip 透明解包', async () => {
  const docA = {
    meta: { version: 2, module: 'orders' },
    controls: [
      { id: 'ORD_DATE', label: '下单日期', visible: true },
      { id: 'CUST_NAME', label: '客户名称', visible: true },
    ],
  };
  const docB = {
    meta: { version: 3, module: 'orders' },
    controls: [
      { id: 'ORD_DATE', label: '下单日期', visible: false },
      { id: 'CUST_NAME', label: '客户名称', visible: true },
    ],
  };
  const gzB64 = executeTextCodec({ action: 'gzip_compress', input: JSON.stringify(docA) });

  const inspected = await executeJsonQuery({ action: 'inspect', input: gzB64, base64_decode: true, gunzip: true });
  assert.match(inspected, /meta:/);
  assert.match(inspected, /controls: Array\(2\)/);

  const got = await executeJsonQuery({
    action: 'get',
    input: gzB64,
    base64_decode: true,
    gunzip: true,
    path: 'controls[id=ORD_DATE].label',
  });
  assert.deepEqual(JSON.parse(got), ['下单日期']);

  const ids = await executeJsonQuery({
    action: 'get',
    input: JSON.stringify(docA),
    path: 'controls[*].id',
  });
  assert.deepEqual(JSON.parse(ids), ['ORD_DATE', 'CUST_NAME']);

  const searched = await executeJsonQuery({ action: 'search', input: JSON.stringify(docA), query: '客户名称' });
  assert.match(searched, /controls\[1\]\.label/);

  const diffed = await executeTool('json_query', {
    action: 'diff',
    input: JSON.stringify(docA),
    compare_input: JSON.stringify(docB),
  }, 'jq-diff', {});
  assert.equal(diffed.isError, false);
  assert.match(diffed.content, /\$\.meta\.version/);
  assert.match(diffed.content, /\$\.controls\[0\]\.visible/);
});

await test('主路径：diff_files 支持统一 diff、ignore_whitespace 与 format_json 对比压缩 JSON', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paw-diff-files-'));
  try {
    const aPath = path.join(dir, 'a.json');
    const bPath = path.join(dir, 'b.json');
    await writeFile(aPath, '{"k":1,"name":"old","keep":true}', 'utf-8');
    await writeFile(bPath, '{"k":1,"name":"new","keep":true}', 'utf-8');

    const jsonDiff = await executeTool('diff_files', {
      file_a: 'a.json',
      file_b: 'b.json',
      format_json: true,
    }, 'df-1', { workspace: dir });
    assert.equal(jsonDiff.isError, false);
    assert.match(jsonDiff.content, /-\s+"name": "old"/);
    assert.match(jsonDiff.content, /\+\s+"name": "new"/);

    const wsA = path.join(dir, 'ws-a.txt');
    const wsB = path.join(dir, 'ws-b.txt');
    await writeFile(wsA, '  alpha\nbeta\n', 'utf-8');
    await writeFile(wsB, 'alpha  \nbeta\n', 'utf-8');
    const wsIgnored = await executeDiffFiles({ file_a: wsA, file_b: wsB, ignore_whitespace: true }, dir);
    assert.match(wsIgnored, /完全一致/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n${pass}/${total} 通过`);
