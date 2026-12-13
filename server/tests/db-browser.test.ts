// 内置数据库浏览器测试：
// 覆盖 SQL 词法拆分、高危 SQL 规则引擎、database 凭证数据源筛选及前端工作台接线。
// 运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSqlRisk, listDbSources, splitSqlStatements } from '../src/db-browser.js';
import { upsertCredential } from '../src/credentials.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：splitSqlStatements 正确处理注释、字符串与 PG dollar-quote 内的分号', () => {
  const sql = `
    -- 注释里的;不拆分
    SELECT 'a;b' AS s;
    /* 块注释;也不拆分 */
    SELECT $$hello;world$$ AS d;
  `;
  const stmts = splitSqlStatements(sql);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0], /SELECT 'a;b'/);
  assert.match(stmts[1], /SELECT \$\$hello;world\$\$/);
});

test('主路径：analyzeSqlRisk 准确分级只读/普通写/高危 SQL（防无 WHERE 删改与多语句注入）', () => {
  const r1 = analyzeSqlRisk('SELECT * FROM users WHERE id = 1;');
  assert.equal(r1.risk, 'low');
  assert.equal(r1.isWrite, false);

  const r2 = analyzeSqlRisk("UPDATE users SET name = 'ok' WHERE id = 1;");
  assert.equal(r2.risk, 'medium');
  assert.equal(r2.isWrite, true);

  const r3 = analyzeSqlRisk('DELETE FROM users;');
  assert.equal(r3.risk, 'high');
  assert.ok(r3.rules.includes('DELETE_WITHOUT_WHERE'));

  const r4 = analyzeSqlRisk('UPDATE users SET status = 0');
  assert.equal(r4.risk, 'high');
  assert.ok(r4.rules.includes('UPDATE_WITHOUT_WHERE'));

  const r5 = analyzeSqlRisk('DROP TABLE orders;');
  assert.equal(r5.risk, 'high');
  assert.ok(r5.rules.includes('DROP_OBJECT'));

  const r6 = analyzeSqlRisk('SELECT 1; DELETE FROM logs WHERE id = 1;');
  assert.equal(r6.risk, 'high');
  assert.ok(r6.rules.includes('MULTI_STATEMENT_WRITE'));

  // 字符串里的 DROP/DELETE 不应误报为高危
  const r7 = analyzeSqlRisk("SELECT 'DROP TABLE users; DELETE FROM orders' AS msg;");
  assert.equal(r7.risk, 'low');
});

test('主路径：listDbSources 复用 Paw database 凭证、过滤 sqlite 且绝不暴露密码', () => {
  const prevDir = process.env.PAW_DATA_DIR;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'paw-db-browser-'));
  process.env.PAW_DATA_DIR = tmpDir;
  try {
    upsertCredential({
      code: 'pg_dev',
      type: 'database',
      name: 'PG 开发库',
      config: { engine: 'postgres', host: '127.0.0.1', port: 5432, database: 'appdb', user: 'dev' },
      secrets: { password: 'super-secret-password' },
    });
    upsertCredential({
      code: 'mysql_dev',
      type: 'database',
      name: 'MySQL 测试库',
      config: { engine: 'mysql', host: '127.0.0.1', port: 3306, database: 'testdb', user: 'root' },
      secrets: { password: 'mysql-secret-password' },
    });
    upsertCredential({
      code: 'sqlite_local',
      type: 'database',
      name: 'SQLite',
      config: { engine: 'sqlite', database: '/tmp/a.db' },
    });

    const sources = listDbSources();
    assert.equal(sources.length, 2, '只列出 PostgreSQL 与 MySQL 凭证');
    assert.deepEqual(sources.map((s) => s.code).sort(), ['mysql_dev', 'pg_dev']);
    assert.ok(!JSON.stringify(sources).includes('super-secret-password'), '绝不能泄露密码');
    assert.ok(!JSON.stringify(sources).includes('mysql-secret-password'), '绝不能泄露密码');
  } finally {
    if (prevDir === undefined) delete process.env.PAW_DATA_DIR;
    else process.env.PAW_DATA_DIR = prevDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UI 接线：Sidebar / App / DatabasePage 已完整接入数据库工作台与高危确认弹窗', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const sidebar = readFileSync(path.join(repoRoot, 'web/src/components/Sidebar.tsx'), 'utf-8');
  const app = readFileSync(path.join(repoRoot, 'web/src/App.tsx'), 'utf-8');
  const dbPage = readFileSync(path.join(repoRoot, 'web/src/components/DatabasePage.tsx'), 'utf-8');

  assert.match(sidebar, /builtin:database/);
  assert.match(app, /page === 'database' \? <DatabasePage/);
  assert.match(dbPage, /db-confirm-modal/);
  assert.match(dbPage, /confirmHighRisk/);
});

console.log(`\ndb-browser: ${pass}/${total} 通过`);
