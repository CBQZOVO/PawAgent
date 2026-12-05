import assert from 'node:assert/strict';
import {
  filterAndSortRows,
  parseTablePayload,
  tableToCsv,
  tableToMarkdown,
} from '../src/lib/table-data.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('parseTablePayload 解析合法表格载荷并拒绝普通 JSON', () => {
  const raw = JSON.stringify({
    __paw_table__: true,
    title: '查询结果',
    columns: ['id', 'score'],
    rows: [[1, 90], [2, 100]],
    rowCount: 2,
    engine: 'postgres',
  });
  const parsed = parseTablePayload(raw);
  assert.ok(parsed);
  assert.equal(parsed.title, '查询结果');
  assert.equal(parsed.engine, 'postgres');
  assert.equal(parseTablePayload('{"hello":"world"}'), null);
});

test('filterAndSortRows 支持关键字筛选、数值排序且 NULL 置底', () => {
  const rows = [
    ['b', '100'],
    ['a', '20'],
    ['c', null],
  ];
  const sortedAsc = filterAndSortRows(rows, '', 1, 'asc');
  assert.deepEqual(sortedAsc.map((r) => r[0]), ['a', 'b', 'c']);

  const filtered = filterAndSortRows(rows, '100', null, null);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0][0], 'b');
});

test('tableToCsv 与 tableToMarkdown 正确转义特殊字符', () => {
  const csv = tableToCsv(['name', 'note'], [['Alice', 'a, "b"']], true);
  assert.ok(csv.startsWith('\uFEFFname,note\r\n'));
  assert.ok(csv.includes('Alice,"a, ""b"""'));

  const md = tableToMarkdown(['name', 'note'], [['Alice', 'a|b\nc']]);
  assert.ok(md.includes('| Alice | a\\|b c |'));
});

console.log(`\n${pass}/${total} 通过`);
