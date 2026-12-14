import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeRenderTable } from '../src/tools/render-table.js';
import { applySelectLimit, buildDbSchemaSql, executeDbSchema, executeSqlQuery, isReadOnlySql, parseCsv, parsePsqlDelimited } from '../src/tools/sql.js';
import { spillLargeOutput } from '../src/tools/output-guard.js';
import { corePlugin } from '../src/plugins/core.js';
import { shellPlugin } from '../src/plugins/shell.js';
import { sanitizeGlobalAllow } from '../src/agent/permission.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

await test('corePlugin 注册 render_table、shellPlugin 注册 sql_query 与只读 db_schema，且 sql_query 禁止全局白名单', () => {
  assert.ok(corePlugin.tools.some((t) => t.schema.name === 'render_table'));
  assert.ok(shellPlugin.tools.some((t) => t.schema.name === 'sql_query'));
  const schemaTool = shellPlugin.tools.find((t) => t.schema.name === 'db_schema');
  assert.ok(schemaTool, 'shellPlugin 应注册 db_schema');
  assert.equal(schemaTool!.meta?.readOnly, true, 'db_schema 必须标记为只读工具');
  assert.deepEqual(sanitizeGlobalAllow(['read_file', 'sql_query', 'db_schema']), ['read_file', 'db_schema']);
});

await test('executeRenderTable 支持对象数组自动推导列头与二维数组', () => {
  const out = executeRenderTable({
    title: '表清单',
    rows: [
      { table_name: 'app_orders', count: 12 },
      { table_name: 'app_items', count: 98, extra: true },
    ],
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.__paw_table__, true);
  assert.deepEqual(parsed.columns, ['table_name', 'count', 'extra']);
  assert.equal(parsed.rowCount, 2);
  assert.deepEqual(parsed.rows[0], ['app_orders', 12, null]);
  assert.deepEqual(parsed.rows[1], ['app_items', 98, true]);
});

await test('isReadOnlySql 与 applySelectLimit 正确识别只读/变更与自动 LIMIT', () => {
  assert.equal(isReadOnlySql('SELECT * FROM users'), true);
  assert.equal(isReadOnlySql('-- note\nWITH a AS (SELECT 1) SELECT * FROM a;'), true);
  assert.equal(isReadOnlySql('DELETE FROM users WHERE id=1'), false);
  assert.equal(isReadOnlySql('SELECT 1; DROP TABLE users'), false);

  const limited = applySelectLimit('SELECT * FROM orders;', 50);
  assert.equal(limited.applied, true);
  assert.ok(limited.sql.endsWith('LIMIT 51'));

  const already = applySelectLimit('SELECT * FROM orders LIMIT 10', 50);
  assert.equal(already.applied, false);
});

await test('回归：postgres 兼容 PG 11（不使用 --csv），通过 ASCII 分隔符正确解析含逗号/换行/JSON/NULL 的结果集', async () => {
  const csv = 'id,name,data\n1,"Alice, Bob","{""k"":1}"\n2,__PAW_NULL__,"line1\nline2"\n3,Carol,ok\n';
  const grid = parseCsv(csv);
  assert.equal(grid.length, 4);
  assert.equal(grid[1][1], 'Alice, Bob');
  assert.equal(grid[1][2], '{"k":1}');
  assert.equal(grid[2][2], 'line1\nline2');

  const pgOut = [
    ['id', 'name', 'data'].join('\x1f'),
    ['1', 'Alice, Bob', '{"k":1}'].join('\x1f'),
    ['2', '__PAW_NULL__', 'line1\nline2'].join('\x1f'),
    ['3', 'Carol', '__PAW_NULL__'].join('\x1f'),
  ].join('\x1e') + '\n';
  const parsedPg = parsePsqlDelimited(pgOut);
  assert.equal(parsedPg.length, 4);
  assert.equal(parsedPg[3][2], '__PAW_NULL__');

  let capturedArgv: string[] = [];
  const res = await executeSqlQuery(
    { sql: 'SELECT id, name, data FROM demo', database: 'demo_db', docker_container: 'pg_dev', limit: 2 },
    {
      cwd: process.cwd(),
      runCli: async (argv) => {
        capturedArgv = argv;
        return { stdout: pgOut, stderr: '' };
      },
    },
  );
  assert.equal(capturedArgv[0], 'docker');
  assert.ok(capturedArgv.includes('pg_dev'));
  assert.ok(!capturedArgv.includes('--csv'), '不得使用 PG 11 不支持的 --csv');
  assert.ok(capturedArgv.includes('-A'));

  const payload = JSON.parse(res);
  assert.equal(payload.__paw_table__, true);
  assert.equal(payload.rowCount, 2);
  assert.equal(payload.truncated, true);
  assert.equal(payload.rows[1][1], null);
  assert.equal(payload.rows[1][2], 'line1\nline2');
});

await test('spillLargeOutput 对小输出原样透传，超大输出落盘保留头尾与文件路径', async () => {
  assert.equal(await spillLargeOutput('short', { toolName: 'run_command' }), 'short');

  const big = 'A'.repeat(20_000) + 'MIDDLE_CONTENT' + 'Z'.repeat(20_000);
  const spilled = await spillLargeOutput(big, { toolName: 'run_command', maxChars: 1000, headChars: 200, tailChars: 100 });
  assert.ok(spilled.startsWith('A'.repeat(200)));
  assert.ok(spilled.endsWith('Z'.repeat(100)));
  assert.ok(spilled.includes('输出过大'));

  const pathMatch = /完整内容已保存至\s+(\S+\.txt)/.exec(spilled);
  assert.ok(pathMatch, `expected spill path in: ${spilled}`);
  const full = await readFile(pathMatch[1], 'utf-8');
  assert.equal(full, big);
  await unlink(pathMatch[1]).catch(() => {});
});

await test('主路径：sql_query 支持 sql_file 执行超大 CLOB/多行 SQL（经 docker exec -i + stdin 无损传入）', async () => {
  const tmpSql = path.join(os.tmpdir(), `paw-sql-file-${Date.now()}.sql`);
  const bigClob = `UPDATE demo SET payload_json = '${'A'.repeat(3000)}' || '${'B'.repeat(3000)}' WHERE id = 1;`;
  await writeFile(tmpSql, bigClob, 'utf-8');
  try {
    let capturedArgv: string[] = [];
    let capturedInput: string | undefined;
    const res = await executeSqlQuery(
      { sql_file: tmpSql, database: 'demo_db', docker_container: 'pg_dev' },
      {
        cwd: os.tmpdir(),
        runCli: async (argv, opts) => {
          capturedArgv = argv;
          capturedInput = opts.input;
          return { stdout: '', stderr: 'UPDATE 1' };
        },
      },
    );
    assert.ok(capturedArgv.includes('-i'), '容器内走 stdin 必须携带 docker exec -i');
    assert.ok(capturedArgv.includes('-f') && capturedArgv.includes('-'), 'psql 走 stdin 必须使用 -f -');
    assert.ok(!capturedArgv.includes('-c'), '走 stdin 时不得把大 SQL 塞进 -c 命令行参数');
    assert.equal(capturedInput?.trim(), bigClob, '完整大 SQL 必须经 stdin 无损传入');
    const payload = JSON.parse(res);
    assert.match(payload.sql, /-- sql_file:/, '超大 sql_file 返回卡片应摘要显示路径，避免撑爆上下文');
  } finally {
    await unlink(tmpSql).catch(() => {});
  }
});

await test('主路径：db_schema 为 Postgres/MySQL/SQLite 生成只读元数据 SQL 并返回结构化表格', async () => {
  const pgTables = buildDbSchemaSql('postgres', { action: 'list_tables', tables: [], pattern: "app_%" });
  assert.equal(isReadOnlySql(pgTables.sql), true);
  assert.match(pgTables.sql, /pg_class/);
  assert.match(pgTables.sql, /ILIKE '%app\\_\\%%'/);

  const pgDesc = buildDbSchemaSql('postgres', { action: 'describe_table', tables: ['app_orders', 'public.app_items'] });
  assert.equal(isReadOnlySql(pgDesc.sql), true);
  assert.match(pgDesc.sql, /pg_attribute/);
  assert.match(pgDesc.sql, /'app_orders'/);
  assert.match(pgDesc.sql, /'app_items'/);

  const mysqlDbs = buildDbSchemaSql('mysql', { action: 'list_databases', tables: [] });
  assert.match(mysqlDbs.sql, /information_schema\.schemata/);

  const sqliteDesc = buildDbSchemaSql('sqlite', { action: 'describe_table', tables: ['sessions'] });
  assert.match(sqliteDesc.sql, /pragma_table_info\('sessions'\)/);

  const pgOut = [
    ['table_schema', 'table_name', 'column_name', 'data_type', 'nullable', 'default_val', 'comment'].join('\x1f'),
    ['public', 'app_orders', 'id', 'varchar(64)', 'NO', '__PAW_NULL__', '主键'].join('\x1f'),
    ['public', 'app_orders', 'code', 'varchar(128)', 'YES', '__PAW_NULL__', '编码'].join('\x1f'),
  ].join('\x1e') + '\n';

  let capturedSql = '';
  const res = await executeDbSchema(
    { table: 'app_orders', database: 'demo_db', docker_container: 'pg_dev' },
    {
      cwd: process.cwd(),
      runCli: async (argv) => {
        const idx = argv.indexOf('-c');
        capturedSql = idx >= 0 ? argv[idx + 1] : '';
        return { stdout: pgOut, stderr: '' };
      },
    },
  );
  assert.match(capturedSql, /pg_attribute/);
  const payload = JSON.parse(res);
  assert.equal(payload.__paw_table__, true);
  assert.equal(payload.rowCount, 2);
  assert.deepEqual(payload.columns.slice(0, 4), ['table_schema', 'table_name', 'column_name', 'data_type']);
  assert.equal(payload.rows[0][2], 'id');
});

await test('回归：本机无 psql 客户端报 spawn psql ENOENT 时，直连 sql_query 自动回退内置驱动执行', async () => {
  let nativeCalledWith: { engine: string; host: string; port: string; database: string; sql: string } | null = null;
  const res = await executeSqlQuery(
    {
      sql: 'SELECT id, name FROM users',
      engine: 'postgres',
      host: '10.110.84.91',
      port: 5432,
      user: 'igix',
      password: 'secret',
      database: 'cloud_db',
      limit: 2,
    },
    {
      cwd: process.cwd(),
      runCli: async () => {
        const err = new Error('spawn psql ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
      runNative: async (params) => {
        nativeCalledWith = {
          engine: params.engine,
          host: params.host,
          port: params.port,
          database: params.database,
          sql: params.sql,
        };
        return {
          columns: ['id', 'name'],
          rows: [[1, 'Alice'], [2, 'Bob'], [3, 'Carol']],
        };
      },
    },
  );
  assert.ok(nativeCalledWith, '遇到 spawn psql ENOENT 应回退内置驱动');
  assert.equal(nativeCalledWith!.engine, 'postgres');
  assert.equal(nativeCalledWith!.host, '10.110.84.91');
  assert.equal(nativeCalledWith!.database, 'cloud_db');
  const payload = JSON.parse(res);
  assert.equal(payload.__paw_table__, true);
  assert.deepEqual(payload.columns, ['id', 'name']);
  assert.equal(payload.rowCount, 2, '自动 LIMIT 截断规则应对内置驱动结果同样生效');
  assert.equal(payload.truncated, true);
  assert.match(payload.note || '', /内置驱动/);
});

console.log(`\n${pass}/${total} 通过`);
