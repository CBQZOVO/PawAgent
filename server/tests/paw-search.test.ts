// 「Paw 搜索」provider 单测：网关响应解析 + provider 选择 + 前端显示条件。
//
// 背景：PawHub 网关新增 POST /v1/search，把 web_search 协议
// 转发到 tencent 渠道。Agent 侧新增 paw provider
// 走该接口；只有「已连 Paw 网关且网关含 tencent 渠道」时才在前端显示。
import assert from 'node:assert/strict';

const { parsePawResults, loadSearchConfig } = await import('../src/tools/web-search.js');
const { parseModelList } = await import('../src/gateway/client.js');

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void | Promise<void>) => {
  total++;
  try {
    const r = fn();
    if (r && typeof (r as Promise<void>).then === 'function') {
      throw new Error('本文件只支持同步用例');
    }
    pass++;
    console.log('✓', label);
  } catch (e) {
    console.error('✗', label, '\n  ', (e as Error).message);
    process.exitCode = 1;
  }
};

test('happy：parsePawResults 解析网关响应并执行域名过滤', () => {
  const hits = parsePawResults({
    provider: '1',
    type: 'text2text',
    total_results: 3,
    response_time_ms: 197,
    results: [
      { title: '大模型服务平台 TokenHub', url: 'https://cloud.tencent.com/product/tokenhub', snippet: 'TokenHub 致力于…', site: '腾讯云', favicon: '' },
      { title: '被屏蔽域名', url: 'https://spam.example.com/x', snippet: 'ignore' },
      { title: '另一结果', url: 'https://example.org/post', snippet: '摘要' },
    ],
  }, [], ['spam.example.com']);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], {
    title: '大模型服务平台 TokenHub',
    url: 'https://cloud.tencent.com/product/tokenhub',
    snippet: 'TokenHub 致力于…',
    date: '',
  });
  assert.equal(hits[1].title, '另一结果');
  assert.equal(hits[1].snippet, '摘要');
});

test('happy：parsePawResults 对空/异常响应返回空数组', () => {
  assert.deepEqual(parsePawResults({}, [], []), []);
  assert.deepEqual(parsePawResults(null, [], []), []);
  assert.deepEqual(parsePawResults({ results: 'not-an-array' }, [], []), []);
  assert.deepEqual(parsePawResults({ results: [null, 123] }, [], []), []);
});

test('happy：parsePawResults 只保留 allowed_domains 内的站点', () => {
  const hits = parsePawResults({
    results: [
      { title: 'A', url: 'https://github.com/a', snippet: 'x' },
      { title: 'B', url: 'https://example.org/b', snippet: 'y' },
    ],
  }, ['github.com'], []);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, 'https://github.com/a');
});

test('happy：网关 /v1/models 下发 adapter，客户端能识别出 tencent 渠道', () => {
  const parsed = parseModelList({
    object: 'list',
    data: [
      { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', owned_by: 'CodeBuddy-wangshuwen', adapter: 'tencent', rate_multiplier: 0 },
      { id: 'glm-5.3', name: 'glm-5.3', owned_by: 'Mix', adapter: '', rate_multiplier: 0.19 },
    ],
  }, 'group-id');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].adapter, 'tencent');
  assert.equal(parsed[1].adapter, '');
  // 前端据此判断：网关含 tencent 渠道 → 显示「Paw 搜索」
  assert.ok(parsed.some((m) => m.adapter === 'tencent'));
});

test('回归：网关不含 tencent 渠道时不显示「Paw 搜索」', () => {
  const parsed = parseModelList({
    object: 'list',
    data: [
      { id: 'glm-5.3', owned_by: 'Mix', adapter: '' },
      { id: 'gemini-4-argon', owned_by: 'Gemini', adapter: 'gemini' },
    ],
  }, 'group-id');
  assert.ok(!parsed.some((m) => m.adapter === 'tencent'));
});

test('回归：旧网关不返回 adapter 字段时也能正常解析（视为不含 tencent）', () => {
  const parsed = parseModelList({
    object: 'list',
    data: [{ id: 'gpt-5', owned_by: 'gpt' }],
  }, 'group-id');
  assert.equal(parsed.length, 1);
  assert.ok(!parsed.some((m) => m.adapter === 'tencent'));
});

// SEARCH_PROVIDER 覆盖是异步的，单独 await
total++;
try {
  const prev = process.env.SEARCH_PROVIDER;
  process.env.SEARCH_PROVIDER = 'paw';
  const cfg = await loadSearchConfig();
  assert.equal(cfg.provider, 'paw');
  pass++;
  console.log('✓ happy：SEARCH_PROVIDER=paw 时 loadSearchConfig 解析为 paw');
} catch (e) {
  console.error('✗ happy：SEARCH_PROVIDER=paw 时 loadSearchConfig 解析为 paw\n  ', (e as Error).message);
  process.exitCode = 1;
} finally {
  if (process.env.SEARCH_PROVIDER === 'paw') delete process.env.SEARCH_PROVIDER;
}

console.log(`\n${pass}/${total} 通过`);
if (pass !== total) process.exitCode = 1;
