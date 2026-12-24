import assert from 'node:assert/strict';
import {
  buildCliArgs,
  detectLocalAgentClis,
  formatMessagesForLocalCli,
  isLocalCliModel,
  parseCliStreamLine,
  parseLocalCliId,
} from '../src/gateway/local-cli.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}\n`, err);
    process.exitCode = 1;
  }
}

await test('happy：识别并解析四个本地 Agent CLI 模型 ID', () => {
  assert.equal(isLocalCliModel('cli:claude'), true);
  assert.equal(isLocalCliModel('gpt-6.3-astra'), false);
  assert.equal(parseLocalCliId('cli:claude'), 'claude');
  assert.equal(parseLocalCliId('cli:codex'), 'codex');
  assert.equal(parseLocalCliId('cli:codebuddy'), 'codebuddy');
  assert.equal(parseLocalCliId('cli:agy'), 'agy');
  assert.equal(parseLocalCliId('cli:unknown'), null);
});

await test('happy：单轮直传正文，多轮附带简短对话历史', () => {
  assert.equal(formatMessagesForLocalCli([{ role: 'user', content: '你好' }]), '你好');
  const multi = formatMessagesForLocalCli([
    { role: 'system', content: 'sys' },
    { role: 'user', content: '上一轮问题' },
    { role: 'assistant', content: '上一轮回答' },
    { role: 'user', content: '继续' },
  ]);
  assert.match(multi, /<conversation_history>/);
  assert.match(multi, /上一轮问题/);
  assert.match(multi, /上一轮回答/);
  assert.ok(multi.endsWith('继续'));
});

await test('happy：parseCliStreamLine 解析 stream-json 事件与纯文本行', () => {
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'stream_event', event: { delta: { text: '你好' } } })),
    { text: '你好' },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '完整回答' }] } })),
    { text: '完整回答', isSnapshot: true },
  );
  assert.deepEqual(
    parseCliStreamLine(JSON.stringify({ type: 'result', result: '最终结论' })),
    { text: '最终结论', isFinal: true },
  );
  assert.deepEqual(parseCliStreamLine('plain stdout line'), { text: 'plain stdout line\n' });
  assert.equal(parseCliStreamLine('   '), null);
});

await test('happy：各 CLI 参数拼装与本机探测返回完整结构', async () => {
  assert.deepEqual(buildCliArgs('claude', 'hi'), ['-p', '--output-format', 'stream-json', '--verbose', 'hi']);
  assert.deepEqual(buildCliArgs('codex', 'hi'), ['exec', '--skip-git-repo-check', 'hi']);
  assert.deepEqual(buildCliArgs('codebuddy', 'hi'), ['-p', '--output-format', 'stream-json', 'hi']);
  assert.deepEqual(buildCliArgs('agy', 'hi'), ['-p', '--output-format', 'stream-json', 'hi']);

  const items = await detectLocalAgentClis(true);
  assert.equal(items.length, 4);
  assert.deepEqual(items.map((x) => x.id), ['claude', 'codex', 'codebuddy', 'agy']);
});

console.log(`\nlocal-cli tests: ${passed} passed`);
