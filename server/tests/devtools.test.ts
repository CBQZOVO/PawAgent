import assert from 'node:assert/strict';
import { toolStepSummary } from '@paw/shared';
import { executeTextCodec, executeTimestampConvert } from '../src/plugins/devtools.js';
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
  const enc = executeTextCodec({ action: 'url_encode', input: '算税 底稿&v=1' });
  assert.equal(executeTextCodec({ action: 'url_decode', input: enc }), '算税 底稿&v=1');

  const parsed = executeTextCodec({
    action: 'url_parse',
    input: 'https://example.com/api/tax?name=%E5%BC%A0%E4%B8%89&year=2026#top',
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
});

console.log(`\n${pass}/${total} 通过`);
