// Kubernetes 增强插件：覆盖 oh-my-zsh kubectl/kubectx 别名背后的完整命令。
// 不提供简写；只读与写操作分开成工具，写操作由权限层强制逐次授权（FORCE_ASK_TOOLS）。
import { readFile } from 'node:fs/promises';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { withKubeconfigCredential } from '../credentials.js';
import { checkPattern, execCli, isReadOnlyExecArgs, isReadOnlyK8sCpArgs, optNum, optStr, reqStr, RESOURCE_RE, workspaceFile } from './devops-common.js';
import type { ServerToolExecCtx } from './types.js';

type Ctx = ServerToolExecCtx;
/** -o 参数允许 jsonpath 表达式（含 * () $），只挡会干扰 argv 语义的空白与引号 */
const OUTPUT_RE = /^[^\s;&|`\\]+$/;
/** kubectl cp 的本地/远端路径，允许 ./ 与空格，仍拒绝控制字符 */
const COPY_PATH_RE = /^[^\0'"&|;`\\]+$/;
const summaryProp = { type: 'string', description: '用简体中文简述本次调用目的，20字以内' };
const P = {
  resource: { type: 'string', description: '资源类型，如 pods / deployments.apps / svc / all' },
  name: { type: 'string', description: '资源名' },
  namespace: { type: 'string', description: 'namespace' },
  allNamespaces: { type: 'boolean', description: '跨所有 namespace（--all-namespaces）' },
  selector: { type: 'string', description: '标签选择器（-l）' },
  output: { type: 'string', description: '输出格式，-o 后面的值，如 wide/json/yaml/name/jsonpath=...' },
  showLabels: { type: 'boolean', description: '显示标签（--show-labels）' },
  watch: { type: 'boolean', description: '持续监听（--watch），可被用户停止' },
  since: { type: 'string', description: '只看最近时间，如 1m / 1h' },
  follow: { type: 'boolean', description: '持续跟随日志（-f），可被用户停止' },
  container: { type: 'string', description: '多容器 Pod 中的容器名（-c）' },
  tail: { type: 'number', description: '最后 N 行（默认 200）' },
  previous: { type: 'boolean', description: '查看崩溃前容器日志' },
  action: { type: 'string', description: '要执行的操作' },
  file: { type: 'string', description: '工作区内相对 YAML 路径（-f）' },
  kustomize: { type: 'string', description: '工作区内相对 kustomization 目录（-k）' },
  force: { type: 'boolean', description: '强制删除（--force --grace-period=0）' },
  command: { type: 'string', description: '容器内要执行的命令' },
  args: { type: 'array', items: { type: 'string' }, description: '命令参数（逐项传递，不经过 shell）' },
  ports: { type: 'string', description: '端口映射，如 8080:80' },
  from: { type: 'string', description: '源路径（本地相对路径或 namespace/pod:path）' },
  to: { type: 'string', description: '目标路径（本地相对路径或 namespace/pod:path）' },
  patch: { type: 'string', description: '补丁内容（JSON 或 YAML）' },
  patchType: { type: 'string', enum: ['strategic', 'merge', 'json'], description: '补丁类型（默认 strategic）' },
  context: { type: 'string', description: 'kubeconfig context 名' },
  value: { type: 'string', description: '目标值（新 context 名 / namespace 等）' },
  envKey: { type: 'string', description: '环境变量名' },
  envValue: { type: 'string', description: '环境变量值' },
  summary: summaryProp,
};

function action(args: Record<string, unknown>, allowed: readonly string[]): string {
  const a = reqStr(args, 'action', '操作');
  if (!allowed.includes(a)) throw new Error(`不支持的操作 ${a}；可用：${allowed.join(', ')}`);
  return a;
}
function res(args: Record<string, unknown>): string {
  return checkPattern(reqStr(args, 'resource', '资源类型'), '资源类型', RESOURCE_RE);
}
function nm(args: Record<string, unknown>, key = 'name', label = '资源名'): string {
  return checkPattern(reqStr(args, key, label), label);
}
function nsArgs(args: Record<string, unknown>): string[] {
  if (args.allNamespaces === true) return ['--all-namespaces'];
  const ns = optStr(args, 'namespace');
  return ns ? ['-n', checkPattern(ns, 'namespace')] : [];
}
function cmdArgs(args: Record<string, unknown>): string[] {
  const list = Array.isArray(args.args) ? args.args : [];
  return list.map((v) => {
    if (typeof v !== 'string' || v.includes('\0')) throw new Error('args 必须是字符串数组');
    return v;
  });
}
function targetPath(args: Record<string, unknown>, ctx: Ctx, key: string, label: string): string[] {
  const file = optStr(args, key);
  if (!file) return [];
  return [key === 'file' ? '-f' : '-k', workspaceFile(file, ctx.workspace || process.cwd(), label)];
}

const schemas: ToolSchema[] = [
  {
    name: 'k8s_get',
    description: 'Read-only kubectl get for any resource (pods/svc/ingress/namespaces/configmaps/secrets/deployments/replicasets/statefulsets/nodes/pvc/sa/daemonset/cronjob/jobs/all).',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, namespace: P.namespace, allNamespaces: P.allNamespaces,
      selector: P.selector, output: P.output, showLabels: P.showLabels, watch: P.watch, summary: summaryProp,
    }, required: ['resource'] },
  },
  {
    name: 'k8s_describe',
    description: 'Read-only kubectl describe for any resource.',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, namespace: P.namespace, allNamespaces: P.allNamespaces, summary: summaryProp,
    }, required: ['resource', 'name'] },
  },
  {
    name: 'k8s_logs',
    description: 'Read-only kubectl logs, including --since / -f / --previous.',
    parameters: { type: 'object', properties: {
      pod: P.name, namespace: P.namespace, container: P.container, tail: P.tail,
      since: P.since, follow: P.follow, previous: P.previous, summary: summaryProp,
    }, required: ['pod'] },
  },
  {
    name: 'k8s_events',
    description: 'Read-only kubectl get events --sort-by=.lastTimestamp.',
    parameters: { type: 'object', properties: {
      namespace: P.namespace, allNamespaces: P.allNamespaces, watch: P.watch, summary: summaryProp,
    } },
  },
  {
    name: 'k8s_config_query',
    description: 'Read-only kubectl config queries: current-context / get-contexts / view (covers kubectx prompt command).',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['current-context', 'get-contexts', 'view'] },
      output: P.output, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'k8s_rollout_query',
    description: 'Read-only kubectl rollout status / history.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['status', 'history'] },
      kind: { type: 'string', enum: ['deployment', 'daemonset', 'statefulset'] },
      name: P.name, namespace: P.namespace, summary: summaryProp,
    }, required: ['action', 'kind', 'name'] },
  },
  {
    name: 'k8s_validate',
    description: 'Validate a Kubernetes YAML locally with static checks only (no cluster access, works offline).',
    parameters: { type: 'object', properties: { file: P.file, summary: summaryProp }, required: ['file'] },
  },
  {
    name: 'k8s_apply',
    description: 'kubectl apply -f file or -k directory. High risk, always asks for approval.',
    parameters: { type: 'object', properties: {
      file: P.file, kustomize: P.kustomize, namespace: P.namespace, summary: summaryProp,
    } },
  },
  {
    name: 'k8s_delete',
    description: 'kubectl delete by resource/name, -f file or -k directory. High risk, always asks for approval.',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, file: P.file, kustomize: P.kustomize,
      namespace: P.namespace, force: P.force, summary: summaryProp,
    } },
  },
  {
    name: 'k8s_patch',
    description: 'Non-interactive alternative to kubectl edit. High risk, always asks for approval.',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, namespace: P.namespace,
      patch: P.patch, patchType: P.patchType, summary: summaryProp,
    }, required: ['resource', 'name', 'patch'] },
  },
  {
    name: 'k8s_exec',
    description: 'kubectl exec in a pod (non-interactive; no TTY). Approval required.',
    parameters: { type: 'object', properties: {
      pod: P.name, namespace: P.namespace, container: P.container,
      command: P.command, args: P.args, summary: summaryProp,
    }, required: ['pod', 'command'] },
  },
  {
    name: 'k8s_port_forward',
    description: 'kubectl port-forward. Long-running; use run_command(daemon=true) when it must survive the turn. Approval required.',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, namespace: P.namespace, ports: P.ports, summary: summaryProp,
    }, required: ['resource', 'name', 'ports'] },
  },
  {
    name: 'k8s_cp',
    description: 'kubectl cp between workspace and pod. Approval required.',
    parameters: { type: 'object', properties: { from: P.from, to: P.to, summary: summaryProp }, required: ['from', 'to'] },
  },
  {
    name: 'k8s_context',
    description: 'kubectl config context management: use-context / set-context / delete-context / rename-context / set-namespace. Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['use-context', 'set-context', 'delete-context', 'rename-context', 'set-namespace'] },
      context: P.context, value: P.value, namespace: P.namespace, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'k8s_scale',
    description: 'kubectl scale deployment/statefulset/replicaset. High risk, always asks for approval.',
    parameters: { type: 'object', properties: {
      kind: { type: 'string', enum: ['deployment', 'statefulset', 'replicaset'] },
      name: P.name, replicas: { type: 'number', description: '目标副本数（0-1000）' },
      namespace: P.namespace, summary: summaryProp,
    }, required: ['kind', 'name', 'replicas'] },
  },
  {
    name: 'k8s_rollout',
    description: 'kubectl rollout restart / undo. High risk, always asks for approval.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['restart', 'undo'] },
      kind: { type: 'string', enum: ['deployment', 'daemonset', 'statefulset'] },
      name: P.name, namespace: P.namespace, summary: summaryProp,
    }, required: ['action', 'kind', 'name'] },
  },
  {
    name: 'k8s_set_env',
    description: 'kubectl set env (e.g. REFRESHED_AT timestamp). Approval required.',
    parameters: { type: 'object', properties: {
      resource: P.resource, name: P.name, namespace: P.namespace,
      envKey: P.envKey, envValue: P.envValue, summary: summaryProp,
    }, required: ['resource', 'name', 'envKey', 'envValue'] },
  },
];

// 为所有依赖集群的 k8s 工具统一附加可选 credential 参数（kubeconfig 凭证编码）
for (const s of schemas) {
  if (s.name === 'k8s_validate') continue;
  const props = (s.parameters?.properties ?? {}) as Record<string, unknown>;
  if (!props.credential) {
    props.credential = { type: 'string', description: 'Optional kubeconfig credential code from list_credentials (isolated via temporary KUBECONFIG)' };
  }
}

async function execK8s(
  argv: string[],
  args: Record<string, unknown>,
  id: string,
  ctx: Ctx,
  toolName: string,
  timeout = 60000,
): Promise<string> {
  const credCode = optStr(args, 'credential');
  if (!credCode) return execCli(argv, id, ctx, toolName, timeout);
  return withKubeconfigCredential(credCode, async ({ env, context, namespace, secretsToRedact }) => {
    const finalArgv = [...argv];
    const isConfigCmd = finalArgv[1] === 'config';
    if (context && !isConfigCmd && !finalArgv.includes('--context')) {
      finalArgv.splice(1, 0, '--context', checkPattern(context, 'context'));
    }
    if (
      namespace
      && !isConfigCmd
      && !finalArgv.includes('-n')
      && !finalArgv.includes('--namespace')
      && !finalArgv.includes('--all-namespaces')
      && toolName !== 'k8s_cp'
    ) {
      finalArgv.push('-n', checkPattern(namespace, 'namespace'));
    }
    return execCli(finalArgv, id, ctx, toolName, timeout, { env, redact: secretsToRedact });
  });
}

async function validate(args: Record<string, unknown>, ctx: Ctx): Promise<string> {
  const rel = reqStr(args, 'file', '文件');
  const abs = workspaceFile(rel, ctx.workspace || process.cwd(), '文件');
  const text = await readFile(abs, 'utf8').catch(() => null);
  if (text === null) throw new Error(`文件不存在或无法读取：${rel}`);
  const issues: string[] = [];
  if (!/^\s*apiVersion\s*:/m.test(text)) issues.push('缺少 apiVersion');
  if (!/^\s*kind\s*:/m.test(text)) issues.push('缺少 kind');
  if (!/^\s*metadata\s*:/m.test(text)) issues.push('缺少 metadata');
  if (!/^\s*spec\s*:/m.test(text) && !/^\s*(data|stringData)\s*:/m.test(text)) issues.push('缺少 spec/data/stringData');
  // 不调用 kubectl：client dry-run 仍会读取当前 kubeconfig 并尝试连集群，
  // 离线或 kubeconfig 损坏时会把合法 YAML 误报为校验失败。
  return issues.length
    ? `校验未通过：${rel}\n- ${issues.join('\n- ')}`
    : `校验通过：${rel}（本地静态检查，未连接集群）`;
}

export const k8sPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'k8s',
  version: '1.0.0',
  // 按需加载：17 个 k8s_* 工具的 schema 每个请求都要重发（约 4.4K tokens/次），
  // 实际只在排查集群问题时才用得上，改由 tool_search 检索后注入。
  deferTools: true,
  promptBlocks: () => `<devops-k8s-sop>
排查 Pod 问题按顺序：k8s_get → k8s_describe（看 Events / Conditions / 挂载）→ k8s_logs（必要时 previous=true）→ k8s_events，再决定是否变更。
完整命令能力按领域拆分：k8s_get / describe / logs / events / config_query / rollout_query 只读；apply / delete / patch / exec / port_forward / cp / context / scale / rollout / set_env 写操作，Paw 不提供 zsh 风格简写。
应用 YAML 前先 k8s_validate；所有写操作都会走授权卡片，先说明影响范围再调用。kubectl edit 需要交互式 TTY，Agent 请用 k8s_patch 或 k8s_apply 代替。
如需访问指定集群，可先调 list_credentials(type="kubeconfig") 获取凭证编码，再通过 credential 参数传入（自动以临时 KUBECONFIG 隔离，不修改宿主机配置）。
</devops-k8s-sop>`,
  tools: [
    {
      schema: schemas[0],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const argv = ['kubectl', 'get', res(args)];
        const name = optStr(args, 'name');
        if (name) argv.push(checkPattern(name, '资源名'));
        argv.push(...nsArgs(args));
        const selector = optStr(args, 'selector');
        if (selector) argv.push('-l', checkPattern(selector, '选择器', /^[^\s'";&|$`\\]+$/));
        const output = optStr(args, 'output');
        if (output) argv.push('-o', checkPattern(output, '输出格式', OUTPUT_RE));
        if (args.showLabels === true) argv.push('--show-labels');
        if (args.watch === true) argv.push('-w');
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_get', args.watch === true ? 180000 : 60000);
      },
    },
    {
      schema: schemas[1],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) =>
        execK8s(['kubectl', 'describe', res(args), nm(args), ...nsArgs(args)], args, id, ctx as Ctx, 'k8s_describe'),
    },
    {
      schema: schemas[2],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const argv = ['kubectl', 'logs', nm(args, 'pod', 'Pod 名'), ...nsArgs(args)];
        const since = optStr(args, 'since');
        if (since) {
          if (!/^\d+[smh]$/.test(since)) throw new Error('since 格式应为 1s / 1m / 1h');
          argv.push('--since', since);
        }
        const container = optStr(args, 'container');
        if (container) argv.push('-c', checkPattern(container, '容器名'));
        argv.push('--tail', String(optNum(args, 'tail', 200, 1, 5000)));
        if (args.previous === true) argv.push('--previous');
        if (args.follow === true) argv.push('-f');
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_logs', args.follow === true ? 180000 : 60000);
      },
    },
    {
      schema: schemas[3],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const argv = ['kubectl', 'get', 'events', '--sort-by=.lastTimestamp', ...nsArgs(args)];
        if (args.watch === true) argv.push('-w');
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_events', args.watch === true ? 180000 : 60000);
      },
    },
    {
      schema: schemas[4],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['current-context', 'get-contexts', 'view']);
        const argv = ['kubectl', 'config', a];
        if (a === 'view') {
          argv.push('--minify');
          const output = optStr(args, 'output');
          if (output) argv.push('-o', checkPattern(output, '输出格式', OUTPUT_RE));
        }
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_config_query');
      },
    },
    {
      schema: schemas[5],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['status', 'history']);
        const kind = checkPattern(reqStr(args, 'kind', '工作负载类型'), '工作负载类型', /^(deployment|daemonset|statefulset)$/);
        const argv = ['kubectl', 'rollout', a, `${kind}/${nm(args)}`, ...nsArgs(args)];
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_rollout_query');
      },
    },
    {
      schema: schemas[6],
      meta: { readOnly: true },
      execute: (args, _id, ctx) => validate(args, ctx as Ctx),
    },
    {
      schema: schemas[7],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const c = ctx as Ctx;
        const fileArgs = targetPath(args, c, 'file', 'YAML 文件');
        const pathArgs = fileArgs.length ? fileArgs : targetPath(args, c, 'kustomize', 'kustomize 目录');
        if (!pathArgs.length) throw new Error('缺少 file 或 kustomize');
        return execK8s(['kubectl', 'apply', ...pathArgs, ...nsArgs(args)], args, id, c, 'k8s_apply', 180000);
      },
    },
    {
      schema: schemas[8],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const c = ctx as Ctx;
        const argv = ['kubectl', 'delete'];
        const fileArgs = targetPath(args, c, 'file', 'YAML 文件');
        const pathArgs = fileArgs.length ? fileArgs : targetPath(args, c, 'kustomize', 'kustomize 目录');
        if (pathArgs.length) argv.push(...pathArgs);
        else argv.push(res(args), nm(args));
        argv.push(...nsArgs(args));
        if (args.force === true) argv.push('--force', '--grace-period=0');
        return execK8s(argv, args, id, c, 'k8s_delete', 180000);
      },
    },
    {
      schema: schemas[9],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const patch = reqStr(args, 'patch', '补丁内容');
        if (patch.includes('\0')) throw new Error('patch 不能包含空字符');
        const patchType = optStr(args, 'patchType') || 'strategic';
        if (!['strategic', 'merge', 'json'].includes(patchType)) throw new Error('patchType 不合法');
        return execK8s(['kubectl', 'patch', `${res(args)}/${nm(args)}`, '-p', patch,
          '--type', patchType, ...nsArgs(args)], args, id, ctx as Ctx, 'k8s_patch', 180000);
      },
    },
    {
      schema: schemas[10],
      meta: { mutating: (args) => !isReadOnlyExecArgs(args), isReadOnlyArgs: isReadOnlyExecArgs },
      execute: async (args, id, ctx) => {
        const argv = ['kubectl', 'exec', nm(args, 'pod', 'Pod 名'), ...nsArgs(args), '-i'];
        const container = optStr(args, 'container');
        if (container) argv.push('-c', checkPattern(container, '容器名'));
        argv.push('--', reqStr(args, 'command', '命令'), ...cmdArgs(args));
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_exec', 180000);
      },
    },
    {
      schema: schemas[11],
      meta: { mutating: false, isReadOnlyArgs: () => true },
      execute: async (args, id, ctx) => {
        const ports = checkPattern(reqStr(args, 'ports', '端口映射'), '端口映射', /^\d+:\d+$/);
        const argv = ['kubectl', 'port-forward', `${res(args)}/${nm(args)}`, ports, ...nsArgs(args)];
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_port_forward', 300000);
      },
    },
    {
      schema: schemas[12],
      meta: { mutating: (args) => !isReadOnlyK8sCpArgs(args), isReadOnlyArgs: isReadOnlyK8sCpArgs },
      execute: async (args, id, ctx) => {
        const from = checkPattern(reqStr(args, 'from', '源路径'), '源路径', COPY_PATH_RE);
        const to = checkPattern(reqStr(args, 'to', '目标路径'), '目标路径', COPY_PATH_RE);
        return execK8s(['kubectl', 'cp', from, to], args, id, ctx as Ctx, 'k8s_cp', 180000);
      },
    },
    {
      schema: schemas[13],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['use-context', 'set-context', 'delete-context', 'rename-context', 'set-namespace']);
        const argv = ['kubectl', 'config', a];
        if (a === 'set-namespace') {
          argv.push('--current', '--namespace', nm(args, 'namespace', 'namespace'));
        } else if (a === 'rename-context') {
          argv.push(nm(args, 'context', '原 context'), nm(args, 'value', '新 context'));
        } else if (a === 'set-context') {
          argv.push(nm(args, 'context', 'context'));
          const ns = optStr(args, 'namespace');
          if (ns) argv.push('--namespace', checkPattern(ns, 'namespace'));
        } else {
          argv.push(nm(args, 'context', 'context'));
        }
        return execK8s(argv, args, id, ctx as Ctx, 'k8s_context', 180000);
      },
    },
    {
      schema: schemas[14],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const raw = args.replicas;
        const replicas = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isInteger(replicas) || replicas < 0 || replicas > 1000) throw new Error('replicas 必须是 0-1000 的整数');
        const kind = checkPattern(reqStr(args, 'kind', '工作负载类型'), '工作负载类型', /^(deployment|statefulset|replicaset)$/);
        return execK8s(['kubectl', 'scale', `${kind}/${nm(args)}`, `--replicas=${replicas}`, ...nsArgs(args)],
          args, id, ctx as Ctx, 'k8s_scale', 180000);
      },
    },
    {
      schema: schemas[15],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['restart', 'undo']);
        const kind = checkPattern(reqStr(args, 'kind', '工作负载类型'), '工作负载类型', /^(deployment|daemonset|statefulset)$/);
        return execK8s(['kubectl', 'rollout', a, `${kind}/${nm(args)}`, ...nsArgs(args)], args, id, ctx as Ctx, 'k8s_rollout', 180000);
      },
    },
    {
      schema: schemas[16],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const key = checkPattern(reqStr(args, 'envKey', '环境变量名'), '环境变量名', /^[A-Za-z_][A-Za-z0-9_]*$/);
        const value = reqStr(args, 'envValue', '环境变量值');
        if (value.includes('\0')) throw new Error('envValue 不能包含空字符');
        return execK8s(['kubectl', 'set', 'env', `${res(args)}/${nm(args)}`, `${key}=${value}`, ...nsArgs(args)],
          args, id, ctx as Ctx, 'k8s_set_env', 180000);
      },
    },
  ],
};
