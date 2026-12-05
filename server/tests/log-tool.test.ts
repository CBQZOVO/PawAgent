import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeReadLog, parseLogLines } from '../src/tools/log.js';
import { workspaceFsPlugin } from '../src/plugins/workspace-fs.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('workspaceFsPlugin 注册了只读 read_log 工具', () => {
  const tool = workspaceFsPlugin.tools.find((t) => t.schema.name === 'read_log');
  assert.ok(tool);
  assert.equal(tool.meta?.readOnly, true);
});

await test('parseLogLines 提取时间戳、级别、短类名并聚合 Java 多行异常堆栈', () => {
  const lines = [
    '2026-12-06 01:19:01.230 MacBook-Pro-3.local INFO [21334] io.iec.edp.caf.security.core.spring.filter.CafSecurityReplayVerificationCodeFilter replay verification code is empty',
    '2026-12-06 01:19:02.100 MacBook-Pro-3.local ERROR [21334] com.inspur.fastdweb.handler.ListHandler NullPointerException: id is null',
    '\tat com.inspur.fastdweb.handler.ListHandler.handle(ListHandler.java:42)',
    'Caused by: java.lang.IllegalArgumentException: bad id',
  ];
  const entries = parseLogLines(lines);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].level, 'INFO');
  assert.equal(entries[0].logger, 'CafSecurityReplayVerificationCodeFilter');
  assert.equal(entries[1].level, 'ERROR');
  assert.equal(entries[1].logger, 'ListHandler');
  assert.equal(entries[1].stack?.length, 2);
});

await test('主路径：executeReadLog 支持按 level / pattern / since 过滤并保留完整堆栈', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-log-test-'));
  const file = path.join(dir, 'server.log');
  try {
    await writeFile(file, [
      '2026-12-06 01:10:00.000 INFO com.demo.App started',
      '2026-12-06 01:15:00.000 WARN com.demo.Cache miss key=abc',
      '2026-12-06 01:19:02.100 ERROR com.demo.Service failed to save',
      '\tat com.demo.Service.save(Service.java:88)',
    ].join('\n'), 'utf-8');

    const rawErr = await executeReadLog({ path: file, level: 'ERROR' }, dir);
    const errPayload = JSON.parse(rawErr);
    assert.equal(errPayload.__paw_log__, true);
    assert.equal(errPayload.fileName, 'server.log');
    assert.equal(errPayload.totalEntries, 1);
    assert.equal(errPayload.counts.ERROR, 1);
    assert.equal(errPayload.entries[0].stack.length, 1);

    const rawSince = await executeReadLog({ path: file, since: '01:15:00' }, dir);
    const sincePayload = JSON.parse(rawSince);
    assert.equal(sincePayload.totalEntries, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('回归：since 只给时间时锚定到日志最后一天，不把前几天的同一时刻之后的日志放进来', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-log-since-'));
  const file = path.join(dir, 'multi-day.log');
  try {
    await writeFile(file, [
      '2026-12-04 02:30:00.000 INFO com.demo.App 前天凌晨的日志',
      '2026-12-05 03:00:00.000 INFO com.demo.App 昨天凌晨的日志',
      '2026-12-06 01:10:00.000 INFO com.demo.App 今天 01:10',
      '2026-12-06 01:20:00.000 WARN com.demo.App 今天 01:20',
    ].join('\n'), 'utf-8');

    const payload = JSON.parse(await executeReadLog({ path: file, since: '01:15:00' }, dir));
    assert.equal(payload.totalEntries, 1, '只应命中最后一天 01:15 之后的 1 条');
    assert.equal(payload.entries[0].ts, '2026-12-06 01:20:00.000');
    assert.equal(payload.filters.sinceAnchorDate, '2026-12-06', '载荷要说明 since 锚定到哪一天');

    // 给完整日期时间时按全量比较，不受锚定影响
    const full = JSON.parse(await executeReadLog({ path: file, since: '2026-12-05 02:00:00' }, dir));
    assert.equal(full.totalEntries, 3);

    // 日志本身不带日期时只能比时分秒，且不应静默丢数据
    const noDate = path.join(dir, 'nodate.log');
    await writeFile(noDate, ['01:10:00 INFO a', '01:20:00 INFO b'].join('\n'), 'utf-8');
    const noDatePayload = JSON.parse(await executeReadLog({ path: noDate, since: '01:15:00' }, dir));
    assert.equal(noDatePayload.totalEntries, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('回归：灾难性回溯正则在超时内被终止，不会卡死整个服务', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-log-redos-'));
  const file = path.join(dir, 'redos.log');
  try {
    // (a+)+$ 遇到一长串 a 且结尾不匹配时会指数级回溯；主线程无法打断，必须靠 worker 超时终止
    await writeFile(file, `${'a'.repeat(48)}!\n`, 'utf-8');
    const started = Date.now();
    await assert.rejects(
      () => executeReadLog({ path: file, pattern: '(a+)+$' }, dir),
      /超时/,
    );
    assert.ok(Date.now() - started < 15_000, '应在超时上限附近快速失败，而不是挂死');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('pattern 过滤：字面量走 includes，含元字符走 worker，两条路径结果一致', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paw-log-pattern-'));
  const file = path.join(dir, 'pattern.log');
  try {
    await writeFile(file, [
      '2026-12-06 01:10:00.000 INFO com.demo.App started',
      '2026-12-06 01:11:00.000 ERROR com.demo.App failed to save id=42',
      '\tat com.demo.App.save(App.java:88)',
    ].join('\n'), 'utf-8');

    const literal = JSON.parse(await executeReadLog({ path: file, pattern: 'failed to save' }, dir));
    assert.equal(literal.totalEntries, 1);

    const regex = JSON.parse(await executeReadLog({ path: file, pattern: 'id=\\d+' }, dir));
    assert.equal(regex.totalEntries, 1);
    assert.equal(regex.entries[0].level, 'ERROR');

    // 正则命中堆栈行时也要保留整条异常
    const viaStack = JSON.parse(await executeReadLog({ path: file, pattern: 'App\\.java:\\d+' }, dir));
    assert.equal(viaStack.totalEntries, 1);
    assert.equal(viaStack.entries[0].stack.length, 1);

    await assert.rejects(
      () => executeReadLog({ path: file, pattern: '(' }, dir),
      /正则无效/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

console.log(`\n${pass}/${total} 通过`);
