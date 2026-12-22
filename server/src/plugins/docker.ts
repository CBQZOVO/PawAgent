// Docker 增强插件：覆盖 oh-my-zsh docker/docker-compose 别名背后的完整命令。
// 不提供简写；只读与写操作分开成工具，写操作由权限层强制逐次授权（FORCE_ASK_TOOLS）。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { PawPlugin, ToolSchema } from '@paw/kernel';
import { withDockerRegistryCredential } from '../credentials.js';
import { checkPattern, execCli, isReadOnlyDockerManageArgs, NAME_RE, optNum, optStr, reqStr, workspaceFile } from './devops-common.js';
import type { ServerToolExecCtx } from './types.js';

type Ctx = ServerToolExecCtx;
const summaryProp = { type: 'string', description: '用简体中文简述本次调用目的，20字以内' };
const P = {
  action: { type: 'string', description: '要执行的操作' },
  target: { type: 'string', description: '容器 / 镜像 / 网络 / 卷 / 服务名或 ID' },
  all: { type: 'boolean', description: '包含已停止/全部对象' },
  tail: { type: 'number', description: '最后 N 行（默认 200）' },
  timestamps: { type: 'boolean', description: '日志带时间戳' },
  image: { type: 'string', description: '镜像名（可带 :tag）' },
  tag: { type: 'string', description: '目标镜像标签' },
  network: { type: 'string', description: '网络名' },
  context: { type: 'string', description: '工作区内相对构建上下文路径（默认 .）' },
  dockerfile: { type: 'string', description: '工作区内相对 Dockerfile 路径' },
  command: { type: 'string', description: '容器内要执行的命令（不含 shell 解释）' },
  args: { type: 'array', items: { type: 'string' }, description: '命令参数（逐项传递，不经过 shell）' },
  detach: { type: 'boolean', description: '后台运行（-d）' },
  build: { type: 'boolean', description: '启动前构建镜像（--build）' },
  watch: { type: 'boolean', description: '监听文件变化（--watch）' },
  volumes: { type: 'boolean', description: '同时删除具名卷（危险）' },
  force: { type: 'boolean', description: '强制删除，不交互确认（-f）' },
  file: { type: 'string', description: '工作区内相对 compose 文件路径；不传则让 Docker 自动发现' },
  services: { type: 'array', items: { type: 'string' }, description: '只针对这些服务' },
  credential: { type: 'string', description: 'Optional docker_registry credential code from list_credentials (isolated via temporary DOCKER_CONFIG)' },
  summary: summaryProp,
};

function action(args: Record<string, unknown>, allowed: readonly string[]): string {
  const a = reqStr(args, 'action', '操作');
  if (!allowed.includes(a)) throw new Error(`不支持的操作 ${a}；可用：${allowed.join(', ')}`);
  return a;
}
function target(args: Record<string, unknown>, label = '对象'): string {
  return checkPattern(reqStr(args, 'target', label), label);
}
function serviceArgs(args: Record<string, unknown>): string[] {
  const list = Array.isArray(args.services) ? args.services : [];
  return list.map((s) => {
    if (typeof s !== 'string') throw new Error('services 必须是字符串数组');
    return checkPattern(s.trim(), '服务名');
  });
}
function optCmdVec(args: Record<string, unknown>): string[] {
  const raw = typeof args.command === 'string' ? args.command.trim() : '';
  if (!raw) return [];
  if (raw.includes('\0')) throw new Error('command 不能包含空字符');
  const list = Array.isArray(args.args) ? args.args : [];
  const tail = list.map((v) => {
    if (typeof v !== 'string' || v.includes('\0')) throw new Error('args 必须是字符串数组');
    return v;
  });
  return [raw, ...tail];
}
function cmdVec(args: Record<string, unknown>): string[] {
  const vec = optCmdVec(args);
  if (!vec.length) throw new Error('缺少 命令');
  return vec;
}
function composeBase(args: Record<string, unknown>, ctx: Ctx): string[] {
  const argv = ['docker', 'compose'];
  const file = optStr(args, 'file');
  if (file) argv.push('-f', workspaceFile(file, ctx.workspace || process.cwd(), 'compose 文件'));
  return argv;
}

async function execDockerWithCred(
  argv: string[],
  args: Record<string, unknown>,
  id: string,
  ctx: Ctx,
  toolName: string,
  timeout = 60000,
): Promise<string> {
  const credCode = optStr(args, 'credential');
  if (!credCode) return execCli(argv, id, ctx, toolName, timeout);
  return withDockerRegistryCredential(credCode, async ({ env, secretsToRedact }) =>
    execCli(argv, id, ctx, toolName, timeout, { env, redact: secretsToRedact }));
}

const schemas: ToolSchema[] = [
  {
    name: 'docker_container_query',
    description: 'Read-only container commands: list / inspect / logs / port / top / stats (covers docker ps, container ls, logs, port, top, stats).',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['list', 'inspect', 'logs', 'port', 'top', 'stats'] },
      target: P.target, all: P.all, tail: P.tail, timestamps: P.timestamps, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_container_manage',
    description: 'Mutating container commands: run / start / stop / restart / rm / exec / prune (covers docker container run, exec, rm, prune). Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['run', 'start', 'stop', 'restart', 'rm', 'exec', 'prune'] },
      target: P.target, image: P.image, command: P.command, args: P.args,
      detach: P.detach, force: P.force, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_image_query',
    description: 'Read-only image commands: list / inspect (covers docker image ls / inspect).',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['list', 'inspect'] }, target: P.target, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_image_manage',
    description: 'Mutating image commands: build / pull / push / tag / rm / prune (covers docker image build, push, prune -a, rm, tag, pull). Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['build', 'pull', 'push', 'tag', 'rm', 'prune'] },
      target: P.target, image: P.image, tag: P.tag, context: P.context,
      dockerfile: P.dockerfile, credential: P.credential, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_network_query',
    description: 'Read-only network commands: list / inspect.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['list', 'inspect'] }, target: P.target, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_network_manage',
    description: 'Mutating network commands: create / connect / disconnect / rm / prune. Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['create', 'connect', 'disconnect', 'rm', 'prune'] },
      target: P.target, network: P.network, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_volume_query',
    description: 'Read-only volume commands: list / inspect.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['list', 'inspect'] }, target: P.target, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_volume_manage',
    description: 'Mutating volume commands: rm / prune. Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['rm', 'prune'] }, target: P.target, force: P.force, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_system_prune',
    description: 'docker system prune -f. High risk: removes unused containers/networks/images/build cache. Approval required.',
    parameters: { type: 'object', properties: { summary: summaryProp } },
  },
  {
    name: 'docker_compose_query',
    description: 'Read-only compose commands: ps / images / config / logs / version / stats.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['ps', 'images', 'config', 'logs', 'version', 'stats'] },
      file: P.file, services: P.services, tail: P.tail, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_compose_manage',
    description: 'Mutating compose commands: build / up / down / restart / rm / run / stop / start / kill / pull / exec. Approval required.',
    parameters: { type: 'object', properties: {
      action: { ...P.action, enum: ['build', 'up', 'down', 'restart', 'rm', 'run', 'stop', 'start', 'kill', 'pull', 'exec'] },
      file: P.file, services: P.services, build: P.build, watch: P.watch,
      volumes: P.volumes, force: P.force, command: P.command, args: P.args, target: P.target,
      credential: P.credential, summary: summaryProp,
    }, required: ['action'] },
  },
  {
    name: 'docker_validate',
    description: 'Validate a Dockerfile or compose file locally. Static checks always run; docker compose config -q is used when docker is available.',
    parameters: { type: 'object', properties: { file: P.file, summary: summaryProp } },
  },
];

async function validate(args: Record<string, unknown>, id: string, ctx: Ctx): Promise<string> {
  const rel = optStr(args, 'file') || 'Dockerfile';
  const abs = workspaceFile(rel, ctx.workspace || process.cwd(), '文件');
  const text = await readFile(abs, 'utf8').catch(() => null);
  if (text === null) throw new Error(`文件不存在或无法读取：${rel}`);
  const base = path.basename(abs);
  const issues: string[] = [];
  const isDockerfile = /^dockerfile($|[.])/i.test(base) || /\.dockerfile$/i.test(base);
  if (isDockerfile) {
    const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (!lines.length) issues.push('Dockerfile 没有任何有效指令');
    else {
      // Dockerfile 允许 FROM 之前出现 ARG（全局构建参数）
      const first = lines.findIndex((l) => !/^ARG\s+/i.test(l));
      if (first < 0 || !/^FROM\s+/i.test(lines[first])) issues.push('第一条非 ARG 有效指令必须是 FROM');
    }
    if (text.includes('\t')) issues.push('包含 Tab 缩进，Dockerfile 推荐使用空格');
  } else {
    if (!/^\s*services\s*:/m.test(text)) issues.push('compose 文件缺少 services: 段');
    try {
      await execCli(['docker', 'compose', '-f', abs, 'config', '-q'], id, ctx, 'docker_validate', 20000);
    } catch (e) {
      const msg = (e as Error).message;
      if (!msg.includes('未找到 docker')) issues.push(`docker compose config 校验失败：${msg}`);
    }
  }
  return issues.length
    ? `校验未通过：${rel}\n- ${issues.join('\n- ')}`
    : `校验通过：${rel}${isDockerfile ? '' : '（已用 docker compose config 复核）'}`;
}

export const dockerPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'docker',
  version: '1.0.0',
  // 按需加载：12 个 docker_* 工具的 schema 每个请求都要重发（约 2.8K tokens/次），
  // 实际只在排查容器问题时才用得上，改由 tool_search 检索后注入。
  deferTools: true,
  promptBlocks: () => `<devops-docker-sop>
排查容器问题按顺序：docker_container_query(list) → logs → inspect → port/top/stats，再判断是否镜像或配置问题。
需要完整 Docker / Compose 命令能力时，用 docker_* 工具的 action 选择具体操作（对应 docker / docker compose 的完整命令），Paw 不提供 zsh 风格的简写。
变更对象前先说明影响范围；docker system prune、删除容器/镜像/卷/网络、compose down 都是高风险操作，等待用户授权卡片通过后再执行。
交互式命令（docker run -it、compose logs -f、compose exec -it）不适合 Agent 前台调用：后台服务用 detach=true，需要持续跟随日志时用 run_command(daemon=true)。
</devops-docker-sop>`,
  tools: [
    {
      schema: schemas[0],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['list', 'inspect', 'logs', 'port', 'top', 'stats']);
        if (a === 'list') {
          const argv = ['docker', 'container', 'ls'];
          if (args.all !== false) argv.push('-a');
          return execCli(argv, id, ctx as Ctx, 'docker_container_query');
        }
        const t = target(args, a === 'stats' ? '容器名' : '对象');
        if (a === 'inspect') return execCli(['docker', 'container', 'inspect', t], id, ctx as Ctx, 'docker_container_query');
        if (a === 'logs') {
          const argv = ['docker', 'container', 'logs', '--tail', String(optNum(args, 'tail', 200, 1, 5000))];
          if (args.timestamps === true) argv.push('--timestamps');
          argv.push(t);
          return execCli(argv, id, ctx as Ctx, 'docker_container_query');
        }
        if (a === 'port') return execCli(['docker', 'container', 'port', t], id, ctx as Ctx, 'docker_container_query');
        if (a === 'top') return execCli(['docker', 'top', t], id, ctx as Ctx, 'docker_container_query');
        return execCli(['docker', 'stats', '--no-stream', t], id, ctx as Ctx, 'docker_container_query');
      },
    },
    {
      schema: schemas[1],
      meta: { mutating: (args) => !isReadOnlyDockerManageArgs(args), isReadOnlyArgs: isReadOnlyDockerManageArgs },
      execute: async (args, id, ctx) => {
        const a = action(args, ['run', 'start', 'stop', 'restart', 'rm', 'exec', 'prune']);
        if (a === 'prune') return execCli(['docker', 'container', 'prune', '-f'], id, ctx as Ctx, 'docker_container_manage');
        if (a === 'run') {
          const image = checkPattern(reqStr(args, 'image', '镜像名'), '镜像名');
          const argv = ['docker', 'container', 'run'];
          if (args.detach === true) argv.push('-d'); else argv.push('--rm');
          if (typeof args.target === 'string' && args.target.trim()) {
            argv.push('--name', checkPattern(args.target.trim(), '容器名'));
          }
          // docker run 允许省略 command（使用镜像默认 ENTRYPOINT/CMD，如 postgres/redis）
          argv.push(image, ...optCmdVec(args));
          return execCli(argv, id, ctx as Ctx, 'docker_container_manage', 180000);
        }
        const t = target(args, '容器名');
        if (a === 'exec') {
          const vec = optCmdVec(args);
          if (!vec.length) throw new Error('缺少 命令');
          return execCli(['docker', 'container', 'exec', t, ...vec], id, ctx as Ctx, 'docker_container_manage');
        }
        const argv = ['docker', 'container', a];
        if (a === 'rm' && args.force === true) argv.push('-f');
        argv.push(t);
        return execCli(argv, id, ctx as Ctx, 'docker_container_manage', 180000);
      },
    },
    {
      schema: schemas[2],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['list', 'inspect']);
        if (a === 'list') return execCli(['docker', 'image', 'ls'], id, ctx as Ctx, 'docker_image_query');
        return execCli(['docker', 'image', 'inspect', target(args, '镜像名')], id, ctx as Ctx, 'docker_image_query');
      },
    },
    {
      schema: schemas[3],
      meta: { mutating: (args) => args.action !== 'pull', isReadOnlyArgs: (args) => args.action === 'pull' },
      execute: async (args, id, ctx) => {
        const a = action(args, ['build', 'pull', 'push', 'tag', 'rm', 'prune']);
        const cwd = ctx.workspace || process.cwd();
        if (a === 'prune') return execCli(['docker', 'image', 'prune', '-a', '-f'], id, ctx as Ctx, 'docker_image_manage', 180000);
        if (a === 'build') {
          const tag = checkPattern(reqStr(args, 'tag', '镜像标签'), '镜像标签');
          const argv = ['docker', 'image', 'build', '-t', tag];
          const df = optStr(args, 'dockerfile');
          if (df) argv.push('-f', workspaceFile(df, cwd, 'Dockerfile'));
          argv.push(workspaceFile(optStr(args, 'context') || '.', cwd, '构建上下文'));
          return execDockerWithCred(argv, args, id, ctx as Ctx, 'docker_image_manage', 300000);
        }
        if (a === 'tag') {
          const src = checkPattern(reqStr(args, 'target', '源镜像'), '源镜像');
          const dst = checkPattern(reqStr(args, 'tag', '目标标签'), '目标标签');
          return execCli(['docker', 'image', 'tag', src, dst], id, ctx as Ctx, 'docker_image_manage');
        }
        if (a === 'pull' || a === 'push') {
          const image = checkPattern(reqStr(args, args.image !== undefined ? 'image' : 'target', '镜像名'), '镜像名');
          return execDockerWithCred(['docker', 'image', a, image], args, id, ctx as Ctx, 'docker_image_manage', 300000);
        }
        const image = checkPattern(reqStr(args, args.image !== undefined ? 'image' : 'target', '镜像名'), '镜像名');
        return execCli(['docker', 'image', 'rm', image], id, ctx as Ctx, 'docker_image_manage', 180000);
      },
    },
    {
      schema: schemas[4],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['list', 'inspect']);
        if (a === 'list') return execCli(['docker', 'network', 'ls'], id, ctx as Ctx, 'docker_network_query');
        return execCli(['docker', 'network', 'inspect', target(args, '网络名')], id, ctx as Ctx, 'docker_network_query');
      },
    },
    {
      schema: schemas[5],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['create', 'connect', 'disconnect', 'rm', 'prune']);
        if (a === 'prune') return execCli(['docker', 'network', 'prune', '-f'], id, ctx as Ctx, 'docker_network_manage');
        const network = checkPattern(reqStr(args, 'network', '网络名'), '网络名');
        if (a === 'create') return execCli(['docker', 'network', 'create', network], id, ctx as Ctx, 'docker_network_manage');
        const argv = ['docker', 'network', a, network];
        if (a === 'connect' || a === 'disconnect') argv.push(target(args, '容器名'));
        return execCli(argv, id, ctx as Ctx, 'docker_network_manage', 180000);
      },
    },
    {
      schema: schemas[6],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['list', 'inspect']);
        if (a === 'list') return execCli(['docker', 'volume', 'ls'], id, ctx as Ctx, 'docker_volume_query');
        return execCli(['docker', 'volume', 'inspect', target(args, '卷名')], id, ctx as Ctx, 'docker_volume_query');
      },
    },
    {
      schema: schemas[7],
      meta: { mutating: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['rm', 'prune']);
        if (a === 'prune') return execCli(['docker', 'volume', 'prune', '-f'], id, ctx as Ctx, 'docker_volume_manage');
        const argv = ['docker', 'volume', 'rm'];
        if (args.force === true) argv.push('-f');
        argv.push(target(args, '卷名'));
        return execCli(argv, id, ctx as Ctx, 'docker_volume_manage');
      },
    },
    {
      schema: schemas[8],
      meta: { mutating: true },
      execute: (_args, id, ctx) => execCli(['docker', 'system', 'prune', '-f'], id, ctx as Ctx, 'docker_system_prune', 300000),
    },
    {
      schema: schemas[9],
      meta: { readOnly: true, prunable: true },
      execute: async (args, id, ctx) => {
        const a = action(args, ['ps', 'images', 'config', 'logs', 'version', 'stats']);
        const argv = composeBase(args, ctx as Ctx);
        argv.push(a);
        if (a === 'logs') argv.push('--tail', String(optNum(args, 'tail', 200, 1, 5000)));
        if (a === 'stats') argv.push('--no-stream');
        argv.push(...serviceArgs(args));
        return execCli(argv, id, ctx as Ctx, 'docker_compose_query');
      },
    },
    {
      schema: schemas[10],
      meta: { mutating: (args) => !isReadOnlyDockerManageArgs(args), isReadOnlyArgs: isReadOnlyDockerManageArgs },
      execute: async (args, id, ctx) => {
        const a = action(args, ['build', 'up', 'down', 'restart', 'rm', 'run', 'stop', 'start', 'kill', 'pull', 'exec']);
        const argv = composeBase(args, ctx as Ctx);
        argv.push(a);
        if (a === 'up') {
          if (args.detach !== false) argv.push('-d');
          if (args.build === true) argv.push('--build');
          if (args.watch === true) argv.push('--watch');
        }
        if (a === 'down' && args.volumes === true) argv.push('--volumes');
        if (a === 'rm' && args.force !== false) argv.push('-f');
        if (a === 'exec' || a === 'run') {
          argv.push(target(args, '服务名'), ...cmdVec(args));
        } else {
          argv.push(...serviceArgs(args));
        }
        return execDockerWithCred(argv, args, id, ctx as Ctx, 'docker_compose_manage', 300000);
      },
    },
    {
      schema: schemas[11],
      meta: { readOnly: true },
      execute: (args, id, ctx) => validate(args, id, ctx as Ctx),
    },
  ],
};
