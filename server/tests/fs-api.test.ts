// IDE 文件服务测试：大目录搜索、大文件部分预览、路径越界防护。
// 用临时目录造真实场景（不依赖用户工作区），运行：pnpm --filter @paw/server test
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listTree, readWorkspaceFile, readWorkspaceImage, readPreviewAsset, writeWorkspaceFile, deleteWorkspaceFile, deleteWorkspaceDir, createWorkspaceEntry, renameWorkspaceEntry, searchWorkspace, searchWorkspaceNames, readGitStatus, readGitOriginal, parseGitStatusPorcelain, isVideoFile, openWorkspaceVideo, parseByteRange } from '../src/fs-api.js';
import { templateForFile } from '../src/tools/file-templates.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

const root = await mkdtemp(path.join(tmpdir(), 'paw-fs-test-'));
try {
  // 造一个 900 项的扁平目录（模拟超大型单体仓库的数千子目录）
  const big = path.join(root, 'modules');
  await mkdir(big);
  for (let i = 0; i < 900; i++) {
    await mkdir(path.join(big, `mod-${String(i).padStart(4, '0')}-core`));
  }
  await writeFile(path.join(root, 'small.txt'), 'hello\nworld\n');
  // 1.5MB 的多行文件（现在应完整返回，不再截断）
  const manyLines = Array.from({ length: 30000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  await writeFile(path.join(root, 'huge.log'), manyLines);
  // 1.2MB 的单行文件（生成产物，如 ngsummary.json）：同样完整返回
  await writeFile(path.join(root, 'oneline.json'), '{"k":"' + 'a'.repeat(1_200_000) + '"}');
  // 二进制
  await writeFile(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2, 0, 255]));
  await mkdir(path.join(root, 'node_modules'));
  await writeFile(path.join(root, 'node_modules', 'x.js'), 'x');

  await test('目录树跳过 node_modules', async () => {
    const r = await listTree(root, '.');
    assert.ok(!('error' in r));
    if ('error' in r) return;
    assert.ok(!r.entries.some((e) => e.name === 'node_modules'));
  });

  await test('大目录截断到 400 并报告真实总数', async () => {
    const r = await listTree(root, './modules');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.entries.length, 400);
    assert.equal(r.truncated, true);
    assert.equal(r.total, 900, 'total 必须是真实项数，否则前端没法提示');
  });

  await test('大目录搜索能命中字母序 400 名之后的项（核心修复）', async () => {
    const r = await listTree(root, './modules', 'mod-0850');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.entries.length, 1);
    assert.equal(r.entries[0].name, 'mod-0850-core');
    assert.equal(r.truncated, false);
    // 不搜索时这一项根本不在返回里
    const plain = await listTree(root, './modules');
    if ('error' in plain) throw new Error(plain.error);
    assert.ok(!plain.entries.some((e) => e.name === 'mod-0850-core'));
  });

  await test('搜索大小写不敏感 + 无匹配返回空', async () => {
    const a = await listTree(root, './modules', 'MOD-0001');
    if ('error' in a) throw new Error(a.error);
    assert.equal(a.entries.length, 1);
    const b = await listTree(root, './modules', 'no-such-thing');
    if ('error' in b) throw new Error(b.error);
    assert.equal(b.entries.length, 0);
    assert.equal(b.total, 0);
  });

  await test('小文件完整读取', async () => {
    const r = await readWorkspaceFile(root, './small.txt');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.content, 'hello\nworld\n');
    assert.equal(r.truncated, false);
    assert.equal(r.notice, undefined);
  });

  await test('1.5MB / 3 万行文件完整返回（不再截到 4000 行）', async () => {
    const r = await readWorkspaceFile(root, './huge.log');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.lines, 30000);
    assert.equal(r.truncated, false);
    assert.equal(r.notice, undefined);
    assert.ok(r.content.trimEnd().endsWith('line 29999 ' + 'x'.repeat(40)));
  });

  await test('超 20 万行截断到 20 万行并给出说明', async () => {
    await writeFile(path.join(root, 'toomany.txt'),
      Array.from({ length: 210_000 }, (_, i) => `l${i}`).join('\n'));
    const r = await readWorkspaceFile(root, './toomany.txt');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.lines, 200_000);
    assert.equal(r.truncated, true);
    assert.ok(r.notice?.includes('210000'), '提示里要给出真实总行数');
  });

  await test('超 8MB 只预览前 8MB 并说明（不是拒绝）', async () => {
    await writeFile(path.join(root, 'toobig.log'), ('y'.repeat(79) + '\n').repeat(110_000)); // 8.8MB
    const r = await readWorkspaceFile(root, './toobig.log');
    if ('error' in r) throw new Error(r.error);
    assert.ok(r.content.length > 7 * 1024 * 1024, '必须真的读到 8MB 左右');
    assert.equal(r.truncated, true);
    assert.ok(r.notice?.includes('8MB'));
  });

  await test('1.2MB 单行文件完整返回（大文件不再拒绝）', async () => {
    const r = await readWorkspaceFile(root, './oneline.json');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.lines, 1);
    assert.equal(r.truncated, false);
    assert.ok(r.content.length > 1_200_000);
  });

  await test('二进制文件识别', async () => {
    const r = await readWorkspaceFile(root, './bin.dat');
    if ('error' in r) throw new Error(r.error);
    assert.equal(r.binary, true);
  });

  await test('目录当文件读 → 报错', async () => {
    const r = await readWorkspaceFile(root, './modules');
    assert.ok('error' in r);
  });

  await test('路径穿越被拦（../../etc/passwd）', async () => {
    const a = await readWorkspaceFile(root, '../../../etc/passwd');
    assert.ok('error' in a);
    assert.equal((a as { error: string }).error, '路径越界');
    const b = await listTree(root, '../../..');
    assert.ok('error' in b);
    const c = await readWorkspaceImage(root, '../../../etc/passwd');
    assert.ok('error' in c);
  });

  await test('不存在的文件 → 报错而非崩溃', async () => {
    const r = await readWorkspaceFile(root, './nope.txt');
    assert.ok('error' in r);
  });

  await test('图片接口只放行图片扩展名', async () => {
    const r = await readWorkspaceImage(root, './small.txt');
    assert.ok('error' in r);
    await writeFile(path.join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const ok = await readWorkspaceImage(root, './pic.png');
    assert.ok(!('error' in ok));
    if ('error' in ok) return;
    assert.equal(ok.mime, 'image/png');
  });

  // 验收：IDE 右侧面板点开 mp4 能播放的主路径——后端给出流式元信息（mime/size/真实路径），
  // Range 头能解析成正确的字节切片（Safari 播放/拖进度条必须 206），非视频与越界路径拒绝。
  await test('视频预览：mp4 元信息 + Range 解析，非视频/越界拒绝', async () => {
    await writeFile(path.join(root, 'clip.mp4'), Buffer.alloc(1024, 7));
    assert.equal(isVideoFile('./render/webm/clip.webm'), true, 'webm/mov 同属视频');
    assert.equal(isVideoFile('./pic.png'), false);
    const v = await openWorkspaceVideo(root, './clip.mp4');
    assert.ok(!('error' in v), JSON.stringify(v));
    if ('error' in v) return;
    assert.equal(v.mime, 'video/mp4');
    assert.equal(v.size, 1024);
    assert.deepEqual(parseByteRange('bytes=0-', v.size), { start: 0, end: 1023 }, 'Safari 首个探测请求');
    assert.deepEqual(parseByteRange('bytes=100-199', v.size), { start: 100, end: 199 });
    assert.deepEqual(parseByteRange('bytes=-10', v.size), { start: 1014, end: 1023 }, '尾部 N 字节');
    assert.equal(parseByteRange('bytes=999999-', v.size), null, '起点超界不能给出切片');
    assert.equal(parseByteRange('not-a-range', v.size), null);
    assert.ok('error' in await openWorkspaceVideo(root, './small.txt'), '非视频扩展名拒绝');
    assert.ok('error' in await openWorkspaceVideo(root, '../../../etc/passwd'), '越界拒绝');
  });

  await test('HTML 预览资源：CSS/JS 能读，越界与非资源类型拒绝', async () => {
    await writeFile(path.join(root, 'demo.html'), '<link rel="stylesheet" href="./a.css">');
    await writeFile(path.join(root, 'a.css'), 'body{color:red}');
    const html = await readPreviewAsset(root, './demo.html');
    assert.ok(!('error' in html), JSON.stringify(html));
    if (!('error' in html)) assert.match(html.mime, /^text\/html/);
    const css = await readPreviewAsset(root, './a.css');
    assert.ok(!('error' in css));
    if (!('error' in css)) assert.equal(css.data.toString(), 'body{color:red}');
    assert.ok('error' in await readPreviewAsset(root, '../../../etc/passwd'));
    assert.ok('error' in await readPreviewAsset(root, './secret.bin'));
  });

  await test('删除文件：移入废纸篓并拒绝工作区外路径', async () => {
    await writeFile(path.join(root, 'delete-me.txt'), 'bye\n');
    const prevHome = process.env.HOME;
    process.env.HOME = path.join(root, 'fake-home');
    try {
      const ok = await deleteWorkspaceFile(root, './delete-me.txt');
      assert.ok(!('error' in ok), JSON.stringify(ok));
      await assert.rejects(() => stat(path.join(root, 'delete-me.txt')));
      const bad = await deleteWorkspaceFile(root, '../../../etc/passwd');
      assert.ok('error' in bad);
      assert.equal(bad.error, '路径越界');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  await test('删除文件夹：整目录移入废纸篓，拒绝工作区根和越界路径', async () => {
    const dir = path.join(root, 'delete-dir');
    await mkdir(path.join(dir, 'sub'), { recursive: true });
    await writeFile(path.join(dir, 'sub', 'a.txt'), 'a');
    const prevHome = process.env.HOME;
    process.env.HOME = path.join(root, 'fake-home');
    try {
      const ok = await deleteWorkspaceDir(root, './delete-dir');
      assert.ok(!('error' in ok), JSON.stringify(ok));
      assert.match(ok.message, /\.paw-trash/);
      await assert.rejects(() => stat(dir));
      assert.ok('error' in await deleteWorkspaceDir(root, '.'));
      assert.ok('error' in await deleteWorkspaceDir(root, '../../../etc'));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  await test('新建文件/文件夹、重命名与同名校验', async () => {
    const created = await createWorkspaceEntry(root, '.', 'new-file.txt', false);
    assert.ok(!('error' in created), JSON.stringify(created));
    assert.equal(await readFile(created.path, 'utf8'), '');
    const dir = await createWorkspaceEntry(root, '.', 'new-dir', true);
    assert.ok(!('error' in dir), JSON.stringify(dir));
    assert.ok((await stat(dir.path)).isDirectory());
    assert.ok('error' in await createWorkspaceEntry(root, '.', 'new-file.txt', false));
    const renamed = await renameWorkspaceEntry(root, created.path, 'renamed.txt');
    assert.ok(!('error' in renamed), JSON.stringify(renamed));
    assert.equal(renamed.path, path.join(root, 'renamed.txt'));
    assert.ok('error' in await renameWorkspaceEntry(root, renamed.path, 'new-dir'));
    assert.ok('error' in await createWorkspaceEntry(root, '.', '../escape.txt', false));
  });

  await test('工作区代码搜索复用 search_content', async () => {
    await writeFile(path.join(root, 'search-me.ts'), 'const pawMarker = 1;\n');
    const out = await searchWorkspace(root, 'pawMarker', '*.ts');
    assert.match(out, /search-me\.ts:1: const pawMarker = 1;/);
  });

  await test('工作区文件名搜索复用 search_file', async () => {
    await mkdir(path.join(root, 'name-search'), { recursive: true });
    await writeFile(path.join(root, 'name-search', 'UniqueFileName.txt'), 'x');
    const out = await searchWorkspaceNames(root, 'UniqueFileName');
    assert.match(out, /UniqueFileName\.txt$/m);
    assert.doesNotMatch(out, /search-me\.ts/);
  });

  await test('Java 包连续单子目录折叠为 com.xxx.xxx', async () => {
    const base = path.join(root, 'src/main/java/com/example/demo');
    await mkdir(path.join(base, 'api'), { recursive: true });
    await mkdir(path.join(base, 'core'), { recursive: true });
    await writeFile(path.join(base, 'api', 'Api.java'), 'class Api {}\n');
    const r = await listTree(root, 'src/main/java/com');
    assert.ok(!('error' in r), JSON.stringify(r));
    if ('error' in r) return;
    assert.equal(r.prefix, 'com.example.demo');
    assert.deepEqual(r.entries.map((e) => e.name).sort(), ['api', 'core']);
    assert.equal(r.listedRoot, base);
  });

  await test('新建文件模板覆盖 README/Java/Go/Vue/CI/gitignore', async () => {
    assert.match(templateForFile('README.md'), /# 项目说明/);
    assert.match(templateForFile('Demo.java'), /public class Demo/);
    assert.match(templateForFile('main.go'), /package main/);
    assert.match(templateForFile('App.vue'), /<script setup lang="ts">/);
    assert.match(templateForFile('.gitlab-ci.yml'), /stages:/);
    const ignore = templateForFile('.gitignore');
    assert.match(ignore, /Java \/ Maven \/ Gradle/);
    assert.match(ignore, /Go/);
    assert.match(ignore, /Node \/ Vue/);
    assert.match(ignore, /Python/);
    const created = await createWorkspaceEntry(root, '.', 'Template.java', false);
    assert.ok(!('error' in created), JSON.stringify(created));
    assert.match(await readFile(created.path, 'utf8'), /public class Template/);
    assert.match(templateForFile('My "Weird" Page.vue'), /<div class="My-Weird-Page">/);
  });

  await test('边界防护：拒绝重命名工作区根、允许仅改大小写、Java 折叠跳过 SKIP 且不折叠根', async () => {
    assert.ok('error' in await renameWorkspaceEntry(root, '.', 'hacked'));
    assert.ok('error' in await renameWorkspaceEntry(root, root, 'hacked'));
    const f = await createWorkspaceEntry(root, '.', 'casefile.txt', false);
    assert.ok(!('error' in f), JSON.stringify(f));
    const reCased = await renameWorkspaceEntry(root, f.path, 'CaseFile.txt');
    assert.ok(!('error' in reCased), JSON.stringify(reCased));
    // 工作区根位于 src/main/java/org 下时，根目录列表不应被折叠
    const nestedRoot = path.join(root, 'src/main/java/org');
    await mkdir(path.join(nestedRoot, 'only/sub'), { recursive: true });
    const rootList = await listTree(nestedRoot, '.');
    assert.ok(!('error' in rootList), JSON.stringify(rootList));
    if (!('error' in rootList)) {
      assert.equal(rootList.prefix, undefined);
      assert.deepEqual(rootList.entries.map((e) => e.name), ['only']);
    }
    // Java 包下只有 SKIP 目录（如 target）时不应折叠进包名
    const pkgWithSkip = path.join(root, 'src/main/java/skipdemo');
    await mkdir(path.join(pkgWithSkip, 'target'), { recursive: true });
    const skipList = await listTree(root, 'src/main/java/skipdemo');
    assert.ok(!('error' in skipList), JSON.stringify(skipList));
    if (!('error' in skipList)) {
      assert.equal(skipList.prefix, undefined);
      assert.deepEqual(skipList.entries, []);
    }
    // 回归：IDE 文件树展示 dist/build/out 等产物目录，不误隐藏
    const patchDir = path.join(root, 'patch-comprehensive');
    await mkdir(path.join(patchDir, 'dist/dbupdate'), { recursive: true });
    await mkdir(path.join(patchDir, 'output'), { recursive: true });
    const patchTree = await listTree(root, 'patch-comprehensive');
    assert.ok(!('error' in patchTree), JSON.stringify(patchTree));
    if (!('error' in patchTree)) {
      const names = patchTree.entries.map((e) => e.name);
      assert.ok(names.includes('dist'), `dist 应在 IDE 文件树可见，实际: ${names.join(', ')}`);
      assert.ok(names.includes('output'));
    }
    // 拒绝通过软链逃出工作区新建文件
    const outside = await mkdtemp(path.join(tmpdir(), 'paw-outside-'));
    const linkDir = path.join(root, 'escape-link');
    try {
      await symlink(outside, linkDir);
      assert.ok('error' in await createWorkspaceEntry(root, linkDir, 'pwned.txt', false));
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  await test('读写与预览接口拒绝软链逃出工作区', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'paw-outside-read-'));
    const secret = path.join(outside, 'secret.txt');
    await writeFile(secret, 'outside-content');
    const link = path.join(root, 'outside-link.txt');
    const pngLink = path.join(root, 'outside.png');
    try {
      await symlink(secret, link);
      await symlink(secret, pngLink);
      assert.ok('error' in await readWorkspaceFile(root, './outside-link.txt'));
      assert.ok('error' in await writeWorkspaceFile(root, './outside-link.txt', 'hacked'));
      assert.ok('error' in await readWorkspaceImage(root, './outside.png'));
      assert.equal(await readFile(secret, 'utf8'), 'outside-content');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  await test('git status -z 解析：分支/ahead-behind、重命名、未跟踪目录、忽略项', () => {
    const out = [
      '## feature/x...origin/feature/x [ahead 2, behind 1]',
      ' M src/a b.ts', 'A  new.ts', 'MM both.ts', '?? dir name/',
      'R  new name', 'old name', '!! ignored.log', '',
    ].join('\0');
    const r = parseGitStatusPorcelain(out, (rel) => '/repo/' + rel);
    assert.equal(r.branch, 'feature/x');
    assert.equal(r.ahead, 2);
    assert.equal(r.behind, 1);
    assert.deepEqual(r.files.map((f) => [f.path.slice('/repo/'.length), f.status, f.staged, f.unstaged]), [
      ['src/a b.ts', ' M', false, true],
      ['new.ts', 'A ', true, false],
      ['both.ts', 'MM', true, true],
      ['dir name', '??', false, false],
      ['new name', 'R ', true, false],
    ], '重命名只留新路径、原路径被消费；忽略项不出现');
  });

  await test('Git 状态：真实仓库里的修改/新增/重命名/未跟踪，路径按传入的根目录拼', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'paw-git-status-'));
    const git = (args: string[], cwd = repo) => new Promise<void>((resolve, reject) => {
      execFile('git', args, {
        cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
      }, (e, _so, se) => (e ? reject(new Error(String(se))) : resolve()));
    });
    try {
      await mkdir(path.join(repo, 'sub'));
      await writeFile(path.join(repo, 'tracked.txt'), 'v1\n');
      await writeFile(path.join(repo, 'old.ts'), 'old\n');
      await writeFile(path.join(repo, 'sub', 'f.txt'), 'v1\n');
      await git(['init', '-q']);
      await git(['add', '-A']);
      await git(['commit', '-q', '-m', 'init']);
      await writeFile(path.join(repo, 'tracked.txt'), 'v2\n');
      await writeFile(path.join(repo, 'staged.txt'), 'new\n');
      await git(['add', 'staged.txt']);
      await git(['mv', 'old.ts', 'renamed.ts']);
      await mkdir(path.join(repo, 'newdir'));
      await writeFile(path.join(repo, 'newdir', 'x.ts'), 'x\n');

      const st = await readGitStatus(repo);
      assert.equal(st.repo, true);
      assert.ok(st.branch.length > 0, '应带当前分支名');
      const byName = new Map(st.files.map((f) => [path.basename(f.path), f]));
      assert.equal(byName.get('tracked.txt')?.status, ' M');
      assert.equal(byName.get('staged.txt')?.status, 'A ');
      assert.equal(byName.get('renamed.ts')?.status, 'R ');
      assert.ok(!byName.has('old.ts'), '重命名的原路径不应再出现');
      assert.equal(byName.get('x.ts')?.status ?? byName.get('newdir')?.status, '??', '未跟踪目录内的文件或目录本身应有 ??');
      for (const f of st.files) {
        assert.ok(f.path.startsWith(repo + path.sep), `路径必须按传入的根目录拼：${f.path} 不在 ${repo} 下`);
      }

      // 根目录是仓库的子目录：路径仍以传入的子目录为基准，不能漏出仓库根的前缀
      await writeFile(path.join(repo, 'sub', 'f.txt'), 'v2\n');
      const sub = await readGitStatus(path.join(repo, 'sub'));
      assert.equal(sub.repo, true);
      assert.deepEqual(sub.files.map((f) => f.path), [path.join(repo, 'sub', 'f.txt')]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  await test('Git 状态：不是仓库 / 目录不存在时返回 repo:false 而不是报错', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'paw-no-git-'));
    try {
      assert.equal((await readGitStatus(plain)).repo, false);
      assert.equal((await readGitStatus(path.join(plain, 'missing'))).repo, false);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  // 验收：IDE 编辑器 Diff 视图的主路径——已提交文件取到 HEAD 原文，Agent 改完仍对比 HEAD，
  // 新文件整篇当新增，非仓库不报错。真实 git 仓库，不 mock。
  await test('git 原文读取（Diff 视图数据源）：HEAD 原文 / 修改后仍取 HEAD / 未跟踪 found:false / 非仓库 / 路径越界', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'paw-git-original-'));
    const git = (args: string[], cwd = repo) => new Promise<void>((resolve, reject) => {
      execFile('git', args, {
        cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
      }, (e, _so, se) => (e ? reject(new Error(String(se))) : resolve()));
    });
    try {
      await mkdir(path.join(repo, 'sub'));
      await writeFile(path.join(repo, 'a.txt'), 'v1\n');
      await writeFile(path.join(repo, 'sub', 'nested.txt'), 'deep v1\n');
      await git(['init', '-q']);
      await git(['add', '-A']);
      await git(['commit', '-q', '-m', 'init']);

      const committed = await readGitOriginal(repo, 'a.txt');
      assert.ok(!('error' in committed) && committed.repo && committed.found, '已提交文件在 HEAD 里');
      assert.equal(committed.content, 'v1\n');

      // Agent/用户改了文件：Diff 视图的基准仍是 HEAD，不是工作区当前内容
      await writeFile(path.join(repo, 'a.txt'), 'v2\n');
      const modified = await readGitOriginal(repo, 'a.txt');
      assert.ok(!('error' in modified) && modified.found && modified.content === 'v1\n', '改动后仍返回 HEAD 原文');

      // 工作区是仓库子目录：git show 的路径要换算回仓库根
      const nested = await readGitOriginal(path.join(repo, 'sub'), 'nested.txt');
      assert.ok(!('error' in nested) && nested.found && nested.content === 'deep v1\n', '子目录工作区路径换算正确');

      // 未跟踪/新建文件：HEAD 里没有，前端拿空原文整篇当新增
      await writeFile(path.join(repo, 'b.txt'), 'new\n');
      const untracked = await readGitOriginal(repo, 'b.txt');
      assert.ok(!('error' in untracked) && untracked.repo && !untracked.found && untracked.content === '');

      // 非仓库 / 路径越界：明确报错或 repo:false，不抛异常
      const plain = await mkdtemp(path.join(tmpdir(), 'paw-no-git-'));
      try {
        assert.equal((await readGitOriginal(plain, 'x.txt')).repo, false);
      } finally { await rm(plain, { recursive: true, force: true }); }
      await writeFile(path.join(root, 'outside.txt'), 'out\n');
      assert.ok('error' in (await readGitOriginal(repo, '../outside.txt')), '越界路径拒绝');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  console.log(`\n${pass}/${total} 通过`);
} finally {
  await rm(root, { recursive: true, force: true });
}