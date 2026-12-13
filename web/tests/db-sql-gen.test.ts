// 数据库结果集右键生成 INSERT / UPDATE 的纯函数测试
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  formatSqlLiteral,
  generateInsertSql,
  generateUpdateSql,
  inferTableNameFromSql,
  quoteDbIdent,
} from '../src/lib/db-sql-gen.js';

let pass = 0;
let total = 0;
function test(name: string, fn: () => void) {
  total++;
  try { fn(); pass++; console.log(`✓ ${name}`); }
  catch (e) { console.error(`✗ ${name}\n `, (e as Error).message); process.exitCode = 1; }
}

test('formatSqlLiteral 与 quoteDbIdent 正确转义 PG / MySQL 标识符与值', () => {
  assert.equal(quoteDbIdent('public.users', 'postgres'), '"public"."users"');
  assert.equal(quoteDbIdent('app.orders', 'mysql'), '`app`.`orders`');
  assert.equal(formatSqlLiteral(null), 'NULL');
  assert.equal(formatSqlLiteral(42), '42');
  assert.equal(formatSqlLiteral(true), 'TRUE');
  assert.equal(formatSqlLiteral("O'Brien"), "'O''Brien'");
  assert.equal(formatSqlLiteral({ a: 1 }), '\'{"a":1}\'');
});

test('inferTableNameFromSql 从 SELECT 语句推断表名并支持回退', () => {
  assert.equal(inferTableNameFromSql('SELECT * FROM "public"."users" LIMIT 100'), 'public.users');
  assert.equal(inferTableNameFromSql('-- 注释\nselect id from `orders` where id = 1'), 'orders');
  assert.equal(inferTableNameFromSql('SELECT 1', 'fallback_tbl'), 'fallback_tbl');
});

test('generateInsertSql 支持多行批量生成 INSERT 语句', () => {
  const sql = generateInsertSql({
    engine: 'postgres',
    table: 'public.users',
    columns: ['id', 'name', 'note'],
    rows: [
      [1, 'Alice', null],
      [2, "Bob's", 'ok'],
    ],
  });
  assert.equal(
    sql,
    [
      `INSERT INTO "public"."users" ("id", "name", "note") VALUES (1, 'Alice', NULL);`,
      `INSERT INTO "public"."users" ("id", "name", "note") VALUES (2, 'Bob''s', 'ok');`,
    ].join('\n'),
  );
});

test('generateUpdateSql 优先主键列、自动处理 NULL 条件与 MySQL 反引号', () => {
  const sql = generateUpdateSql({
    engine: 'mysql',
    table: 'users',
    columns: ['tenant_id', 'user_id', 'name'],
    rows: [
      ['t1', 100, 'Alice'],
      ['t1', null, 'Ghost'],
    ],
    primaryKeys: ['tenant_id', 'user_id'],
  });
  assert.equal(
    sql,
    [
      "UPDATE `users` SET `name` = 'Alice' WHERE `tenant_id` = 't1' AND `user_id` = 100;",
      "UPDATE `users` SET `name` = 'Ghost' WHERE `tenant_id` = 't1' AND `user_id` IS NULL;",
    ].join('\n'),
  );
});

test('DatabasePage 挂载结果集行多选与右键 INSERT/UPDATE 菜单', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/components/DatabasePage.tsx', import.meta.url)), 'utf-8');
  assert.match(src, /onContextMenu=\{\(e\) => openRowContextMenu/, '结果集行应绑定右键上下文菜单');
  assert.match(src, /generateInsertSql/, '应支持生成 INSERT 语句');
  assert.match(src, /generateUpdateSql/, '应支持生成 UPDATE 语句');
  assert.match(src, /className="db-ctx-menu"/, '应渲染右键菜单浮层');
});

console.log(`${pass}/${total} 通过`);
