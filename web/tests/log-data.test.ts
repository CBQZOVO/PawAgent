import assert from 'node:assert/strict';
import { canPreviewLogFile, filterLogEntries, MAX_LOG_PREVIEW_BYTES, parseLogPayload, shortLogTime } from '../src/lib/log-data.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('parseLogPayload、shortLogTime 与 filterLogEntries 正常工作', () => {
  const raw = JSON.stringify({
    __paw_log__: true,
    filePath: '/tmp/server.log',
    fileName: 'server.log',
    sizeBytes: 1024,
    sizeLabel: '1.0 KB',
    mtime: '2026-12-06 01:19:21',
    totalEntries: 2,
    counts: { INFO: 1, ERROR: 1 },
    entries: [
      { ts: '2026-12-06 01:19:01.230', level: 'INFO', logger: 'Filter', message: 'ok' },
      { ts: '2026-12-06 01:19:02.100', level: 'ERROR', logger: 'Svc', message: 'boom', stack: ['\tat Svc.run(Svc.java:10)'] },
    ],
  });
  const parsed = parseLogPayload(raw);
  assert.ok(parsed);
  assert.equal(shortLogTime('2026-12-06 01:19:01.230'), '01:19:01.230');
  assert.equal(filterLogEntries(parsed.entries, 'ERROR', '').length, 1);
  assert.equal(filterLogEntries(parsed.entries, 'ALL', 'Svc.java').length, 1);
});

test('回归：超大日志不再提供预览入口，避免把几十万行灌进编辑器', () => {
  assert.equal(canPreviewLogFile(1024), true);
  assert.equal(canPreviewLogFile(MAX_LOG_PREVIEW_BYTES), true, '刚好等于上限仍可预览');
  assert.equal(canPreviewLogFile(MAX_LOG_PREVIEW_BYTES + 1), false, '超过上限必须禁用预览');
  assert.equal(canPreviewLogFile(500 * 1024 * 1024), false);
  assert.equal(canPreviewLogFile(Number.NaN), false, '体积未知时按不可预览处理');
  assert.equal(canPreviewLogFile(-1), false);
});

console.log(`\n${pass}/${total} 通过`);
