import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 必须在导入业务模块前将 PAW_DATA_DIR 指到临时目录，绝不碰用户真实 ~/.paw
const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), 'paw-cred-test-'));
process.env.PAW_DATA_DIR = tmpDataDir;

const {
  deleteCredential,
  isCredentialSecretsFile,
  listCredentialViews,
  redactSecrets,
  resolveConnectionCredential,
  resolveCredential,
  upsertCredential,
  withDockerRegistryCredential,
  withKubeconfigCredential,
  withShellCredentials,
} = await import('../src/credentials.js');
const { executeListCredentials } = await import('../src/tools/credentials.js');
const { executeSqlQuery } = await import('../src/tools/sql.js');
const { isSecretsFile, listConnectionViews, saveConnections } = await import('../src/connections.js');
const { defaultPermission, evaluateToolPermissionVerdict, formatApprovalPrompt } = await import('../src/agent/permission.js');

let passed = 0;
async function run(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

try {
  console.log('credentials.test.ts');

  await run('6 类凭证 CRUD 与密文隔离（listCredentialViews / list_credentials 绝不泄露密文）', () => {
    upsertCredential({
      code: 'prod_pg',
      type: 'database',
      name: '生产只读库',
      config: { engine: 'postgres', host: '10.0.0.5', port: 5432, database: 'orders', user: 'ro_user' },
      secrets: { password: 'SuperSecretDbPassword99!' },
    });
    upsertCredential({
      code: 'k8s_staging',
      type: 'kubeconfig',
      name: '预发集群',
      config: { clusterLabel: 'ack-staging', context: 'staging-ctx', namespace: 'app-ns' },
      secrets: { kubeconfig: 'apiVersion: v1\nkind: Config\ncurrent-context: staging-ctx\ntoken: KubeSecretToken123456\n' },
    });
    upsertCredential({
      code: 'harbor_corp',
      type: 'docker_registry',
      name: '公司 Harbor',
      config: { registry: 'harbor.example.com', username: 'robot-ci' },
      secrets: { password: 'HarborPassword888' },
    });
    upsertCredential({
      code: 'internal_tls',
      type: 'tls',
      name: '内网 mTLS',
      config: { hosts: '*.internal.example.com' },
      secrets: {
        ca: '-----BEGIN CERTIFICATE-----\nMIIFakeCaCertLineContent1234567890\n-----END CERTIFICATE-----',
        key: '-----BEGIN PRIVATE KEY-----\nMIIFakePrivateKeySecretLine9876543210\n-----END PRIVATE KEY-----',
      },
    });
    upsertCredential({
      code: 'aws_dev',
      type: 'env',
      name: 'AWS 开发环境',
      secrets: { AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE1234', AWS_SECRET_ACCESS_KEY: 'AwsSecretValueXYZ987' },
    });
    upsertCredential({
      code: 'erp_admin',
      type: 'custom',
      name: 'ERP 业务系统',
      description: '财务订单系统登录',
      config: { category: 'ERP', url: 'https://erp.example.com', fields: { username: 'admin', tenantId: 't01' } },
      secrets: { password: 'ErpPassword!2026', appSecret: 'ErpAppSecret!999' },
    });

    const views = listCredentialViews();
    assert.equal(views.length, 6);
    const serializedViews = JSON.stringify(views);
    for (const leaked of [
      'SuperSecretDbPassword99!',
      'KubeSecretToken123456',
      'HarborPassword888',
      'MIIFakePrivateKeySecretLine9876543210',
      'AwsSecretValueXYZ987',
      'ErpPassword!2026',
    ]) {
      assert.ok(!serializedViews.includes(leaked), `视图不应包含密文：${leaked}`);
    }

    const catalog = executeListCredentials({});
    assert.ok(catalog.includes('prod_pg'));
    assert.ok(catalog.includes('erp_admin'));
    assert.ok(!catalog.includes('SuperSecretDbPassword99!'));
    assert.ok(!catalog.includes('ErpPassword!2026'));

    // 增量更新：不传 secrets 时保留既有密文
    upsertCredential({
      code: 'prod_pg',
      type: 'database',
      name: '生产只读库（已更新）',
      config: { engine: 'postgres', host: '10.0.0.5', port: 5432, database: 'orders', user: 'ro_user' },
    });
    assert.equal(resolveCredential('prod_pg', 'sql_query').secrets.password, 'SuperSecretDbPassword99!');
  });

  await run('作用域隔离：database 凭证不能被 shell / k8s 越权引用', () => {
    assert.throws(() => resolveCredential('prod_pg', 'shell'), /未授权用于 shell/);
    assert.throws(() => resolveCredential('prod_pg', 'k8s'), /未授权用于 k8s/);
  });

  await run('kubeconfig / docker_registry / tls 临时文件物化且 finally 自动清理', async () => {
    let kubeFile = '';
    await withKubeconfigCredential('k8s_staging', async ({ env, context, namespace }) => {
      kubeFile = env.KUBECONFIG;
      assert.equal(context, 'staging-ctx');
      assert.equal(namespace, 'app-ns');
      assert.ok(existsSync(kubeFile));
      assert.ok(readFileSync(kubeFile, 'utf-8').includes('KubeSecretToken123456'));
    });
    assert.ok(!existsSync(kubeFile), 'kubeconfig 临时文件应在执行后删除');

    let dockerDir = '';
    await withDockerRegistryCredential('harbor_corp', async ({ env, registry }) => {
      dockerDir = env.DOCKER_CONFIG;
      assert.equal(registry, 'harbor.example.com');
      const cfg = JSON.parse(readFileSync(path.join(dockerDir, 'config.json'), 'utf-8')) as {
        auths: Record<string, { auth: string }>;
      };
      assert.equal(
        Buffer.from(cfg.auths['harbor.example.com'].auth, 'base64').toString('utf-8'),
        'robot-ci:HarborPassword888',
      );
    });
    assert.ok(!existsSync(dockerDir), 'DOCKER_CONFIG 临时目录应在执行后删除');

    let tlsKeyPath = '';
    await withShellCredentials(['aws_dev', 'erp_admin', 'internal_tls'], 'shell', async ({ env, secretsToRedact }) => {
      assert.equal(env.AWS_ACCESS_KEY_ID, 'AKIAEXAMPLE1234');
      assert.equal(env.AWS_SECRET_ACCESS_KEY, 'AwsSecretValueXYZ987');
      assert.equal(env.PAW_CRED_ERP_ADMIN_USERNAME, 'admin');
      assert.equal(env.PAW_CRED_ERP_ADMIN_PASSWORD, 'ErpPassword!2026');
      tlsKeyPath = env.PAW_TLS_KEY;
      assert.ok(existsSync(tlsKeyPath));
      assert.ok(secretsToRedact.includes('AwsSecretValueXYZ987'));
      assert.ok(secretsToRedact.includes('ErpPassword!2026'));
    });
    assert.ok(!existsSync(tlsKeyPath), 'TLS 临时私钥应在执行后删除');
  });

  await run('输出脱敏覆盖原文、Base64 与 URL 编码形式', () => {
    const secret = 'My$ecret/Token+99';
    const b64 = Buffer.from(secret).toString('base64');
    const urlEnc = encodeURIComponent(secret);
    const out = redactSecrets(`raw=${secret} b64=${b64} url=${urlEnc}`, [secret]);
    assert.ok(!out.includes(secret));
    assert.ok(!out.includes(b64));
    assert.ok(!out.includes(urlEnc));
    assert.equal(out, 'raw=[REDACTED] b64=[REDACTED] url=[REDACTED]');
  });

  await run('credential-secrets.json 纳入 isSecretsFile 路径拦截', () => {
    const p = path.join(tmpDataDir, 'credential-secrets.json');
    assert.equal(isCredentialSecretsFile(p), true);
    assert.equal(isSecretsFile(p), true);
  });

  await run('sql_query 通过 database 凭证注入 PGPASSWORD 并对异常输出脱敏', async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    let seenArgv: string[] = [];
    const res = await executeSqlQuery(
      { sql: 'SELECT 1 AS ok', credential: 'prod_pg' },
      {
        cwd: tmpDataDir,
        runCli: async (argv, opts) => {
          seenArgv = argv;
          seenEnv = opts.env;
          return { stdout: 'ok\x1e1\x1e', stderr: 'debug SuperSecretDbPassword99!' };
        },
      },
    );
    assert.equal(seenEnv?.PGPASSWORD, 'SuperSecretDbPassword99!');
    assert.ok(seenArgv.includes('-h') && seenArgv.includes('10.0.0.5'));
    assert.ok(seenArgv.includes('-d') && seenArgv.includes('orders'));
    assert.ok(!res.includes('SuperSecretDbPassword99!'), '返回结果中的密码必须脱敏');
    assert.ok(res.includes('[REDACTED]'));
  });

  await run('系统连接绑定 custom 凭证（Basic 自动组装 + 指定密文字段 + hasSecret）', async () => {
    const basic = resolveConnectionCredential('erp_admin', { authType: 'basic' });
    assert.equal(basic.secret, 'admin:ErpPassword!2026');

    const picked = resolveConnectionCredential('erp_admin', { authType: 'bearer', secretField: 'appSecret' });
    assert.equal(picked.secret, 'ErpAppSecret!999');

    saveConnections([
      {
        code: 'erp_api',
        name: 'ERP 接口',
        baseUrl: 'https://erp.example.com/api',
        auth: { type: 'basic' },
        credentialCode: 'erp_admin',
      },
    ]);
    const views = await listConnectionViews();
    const erp = views.find((v) => v.code === 'erp_api');
    assert.ok(erp);
    assert.equal(erp.credentialCode, 'erp_admin');
    assert.equal(erp.hasSecret, true);
  });

  await run('权限护栏：携带 credentials 的只读命令强制人工审批且审批卡高亮凭证名', () => {
    const perm = defaultPermission();
    const verdict = evaluateToolPermissionVerdict(
      'run_command',
      { cmd: 'env', credentials: ['aws_dev'] },
      perm,
    );
    assert.equal(verdict.effect, 'ask');
    assert.equal(verdict.matchedRuleId, 'credential-injection-approval');

    const prompt = formatApprovalPrompt('run_command', { cmd: 'env', credentials: ['aws_dev'] });
    assert.ok(prompt.title.includes('注入凭证：aws_dev'));
  });

  await run('回归：run_python 注入凭证按凭证粒度写入本会话放行规则后不再重复弹窗，其他凭证仍需确认', async () => {
    const { credentialAllowRule } = await import('../src/agent/permission.js');
    const ruleA = credentialAllowRule('run_python', 'cred_a');
    assert.equal(ruleA, 'run_python(cred:cred_a)');

    // 仅含裸 run_python（旧会话残留）不得绕过凭证注入确认
    const bareAllow = { ...defaultPermission(), allow: ['run_python'] };
    assert.equal(
      evaluateToolPermissionVerdict('run_python', { code: 'print(1)', credentials: ['cred_a'] }, bareAllow).effect,
      'ask',
    );

    // 显式授权 run_python(cred:cred_a) 后：同凭证放行，另一凭证 cred_b 仍需确认
    const scopedAllow = { ...defaultPermission(), allow: [ruleA] };
    const hitA = evaluateToolPermissionVerdict('run_python', { code: 'print(1)', credentials: ['cred_a'] }, scopedAllow);
    assert.equal(hitA.effect, 'allow');
    assert.equal(hitA.matchedRuleId, 'session-credential-allow');

    const hitB = evaluateToolPermissionVerdict('run_python', { code: 'print(1)', credentials: ['cred_b'] }, scopedAllow);
    assert.equal(hitB.effect, 'ask');
    assert.equal(hitB.matchedRuleId, 'credential-injection-approval');

    // 工作区级授权同样生效
    const hitWs = evaluateToolPermissionVerdict(
      'run_python',
      { code: 'print(1)', credentials: ['cred_a'] },
      defaultPermission(),
      { allow: [ruleA], deny: [] },
    );
    assert.equal(hitWs.effect, 'allow');
    assert.equal(hitWs.matchedRuleId, 'workspace-credential-allow');

    // plan 模式仍严格拒绝/询问，不因会话放行自动通过
    const planPerm = { mode: 'plan' as const, allow: [ruleA], deny: [] };
    assert.equal(
      evaluateToolPermissionVerdict('run_python', { code: 'print(1)', credentials: ['cred_a'] }, planPerm).effect,
      'ask',
    );
  });

  await run('回归：docker_registry 凭证支持注入 shell/python（临时 DOCKER_CONFIG + 环境变量脱敏）并规范化带协议的仓库地址', async () => {
    upsertCredential({
      code: 'harbor_test',
      type: 'docker_registry',
      name: 'Harbor 测试',
      config: { registry: 'https://registry.example.com/', username: 'robot$ci' },
      secrets: { password: 'HarborSecret!888' },
    });
    let dockerCfgPath = '';
    await withShellCredentials(['harbor_test'], 'shell', async ({ env, secretsToRedact }) => {
      assert.ok(env.DOCKER_CONFIG, '必须注入临时 DOCKER_CONFIG');
      dockerCfgPath = path.join(env.DOCKER_CONFIG, 'config.json');
      const cfg = JSON.parse(readFileSync(dockerCfgPath, 'utf-8')) as { auths: Record<string, { auth: string }> };
      assert.ok(cfg.auths['registry.example.com']?.auth, '带协议与斜杠的地址必须规范化出裸 host 键');
      assert.equal(env.PAW_DOCKER_REGISTRY, 'registry.example.com');
      assert.equal(env.PAW_DOCKER_USERNAME, 'robot$ci');
      assert.equal(env.PAW_DOCKER_PASSWORD, 'HarborSecret!888');
      assert.equal(env.PAW_CRED_HARBOR_TEST_PASSWORD, 'HarborSecret!888');
      assert.ok(secretsToRedact.includes('HarborSecret!888'));
    });
    assert.equal(existsSync(dockerCfgPath), false, '执行结束后必须清理临时 DOCKER_CONFIG');
  });

  await run('回归：createOnly 模式下新增同名编码凭证不得静默覆盖已有凭证', () => {
    upsertCredential({
      code: 'demo_pg',
      type: 'database',
      name: '示例开发库',
      config: { engine: 'postgres', host: '127.0.0.1', port: 5432, database: 'demo' },
      secrets: { password: 'DbPassword!123' },
      createOnly: true,
    });
    assert.throws(
      () => upsertCredential({
        code: 'demo_pg',
        type: 'custom',
        name: '示例业务系统',
        config: { fields: { username: 'admin' } },
        secrets: { password: 'AppPassword!456' },
        createOnly: true,
      }),
      /已被已有凭证/,
    );
    // 原数据库凭证及其密文必须完好无损
    const kept = resolveCredential('demo_pg');
    assert.equal(kept.meta.type, 'database');
    assert.equal(kept.secrets.password, 'DbPassword!123');
  });

  await run('删除凭证后元数据与密文一并清理', () => {
    assert.equal(deleteCredential('aws_dev'), true);
    assert.throws(() => resolveCredential('aws_dev'), /找不到凭证/);
  });

  console.log(`credentials.test.ts: ${passed} passed`);
} finally {
  rmSync(tmpDataDir, { recursive: true, force: true });
}
