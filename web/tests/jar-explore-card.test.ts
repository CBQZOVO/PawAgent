// jar_explore 专属卡片解析与 UI 接线测试：
// 覆盖 outline / find / class / method / strings / refs / hierarchy / resource 的结构化解析与折叠证据分离。
// 运行：pnpm --filter @paw/web test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toolStepSummary } from '@paw/shared';
import {
  formatJvmMethodDescriptor,
  parseCanonicalSymbol,
  parseJarExploreOutput,
  summarizeFidelity,
} from '../src/lib/jar-explore.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('主路径：outline 输出解析为指标胶囊、包结构列表，并把分页与证据 JSON 分离', () => {
  const sample = [
    'outline：8 个包｜容器 1 个（嵌套 0 个）；class 4060 个；MANIFEST demo-data.jar[demo-data 1.0-SNAPSHOT]；scope=app（业务代码）',
    'com.example.demo.annotation (1 classes)',
    'com.example.demo.argument (2065 classes)',
    'com.example.demo.response (1542 classes)',
    '（共 8 条，显示 0-7）',
    '证据：{"containers":[{"alias":"demo-data.jar","entries":4081}],"scope":"app（业务代码）"}',
  ].join('\n');

  const parsed = parseJarExploreOutput(sample, { action: 'outline' });
  assert.ok(parsed);
  assert.equal(parsed.action, 'outline');
  assert.equal(parsed.actionLabel, '包结构');
  assert.equal(parsed.countBadge, '8 个包');
  assert.equal(parsed.outlinePackages?.length, 3);
  assert.deepEqual(parsed.outlinePackages?.[1], {
    fullName: 'com.example.demo.argument',
    prefix: 'com.example.demo.',
    leaf: 'argument',
    classCount: 2065,
  });
  assert.equal(parsed.pagination, '共 8 条，显示 0-7');
  assert.ok(parsed.evidencePretty?.includes('"demo-data.jar"'));
  assert.ok(parsed.chips.some((c) => c.label === 'JAR' && c.value === 'demo-data.jar'));
  assert.ok(parsed.chips.some((c) => c.label === '类' && c.value === '4060'));
});

test('主路径：find 输出去掉冗余 jar:// 前缀与末尾重复 jar 名，高亮主类名与内部类', () => {
  const sample = [
    'find「order_calc」：命中 2 项（kind=class/method/field/package）；未扫描依赖条目 15290 个（scope=app（业务代码））',
    'jar://demo-data.jar!/com.example.demo.response.OrderResponse$Item（demo-data.jar）',
    'jar://demo-data.jar!/com.example.demo.service.OrderService#calc(I)V (demo-data.jar)',
    '（共 2 条，显示 0-1）',
  ].join('\n');

  const parsed = parseJarExploreOutput(sample, { action: 'find' });
  assert.ok(parsed);
  assert.equal(parsed.action, 'find');
  assert.equal(parsed.countBadge, '命中 2 项');
  assert.equal(parsed.findHits?.length, 2);
  assert.deepEqual(parsed.findHits?.[0], {
    raw: 'jar://demo-data.jar!/com.example.demo.response.OrderResponse$Item（demo-data.jar）',
    jar: 'demo-data.jar',
    pkg: 'com.example.demo.response',
    className: 'OrderResponse',
    innerClass: 'Item',
  });
  assert.equal(parsed.findHits?.[1].member, 'calc(I)V');
});

test('支持 class / method / strings / refs / hierarchy / resource 各类输出解析', () => {
  const cls = parseJarExploreOutput([
    'jar://cfr.jar!/org.benf.cfr.reader.api.CfrDriver — public interface abstract org.benf.cfr.reader.api.CfrDriver（字段 0，方法 1）',
    'public abstract void analyse(java.util.List)  [jar://cfr.jar!/org.benf.cfr.reader.api.CfrDriver#analyse(Ljava/util/List;)V]（无字节码）',
  ].join('\n'));
  assert.equal(cls?.action, 'class');
  assert.equal(cls?.classHeader?.className, 'CfrDriver');
  assert.equal(cls?.classMembers?.[0].signature, 'public abstract void analyse(java.util.List)');
  assert.equal(cls?.classMembers?.[0].note, '无字节码');

  const method = parseJarExploreOutput('method：org.benf.cfr.reader.Main（fidelity=goto-fallback）\n// main\n    return;');
  assert.equal(method?.action, 'method');
  assert.equal(method?.codeLines?.length, 2);

  const refs = parseJarExploreOutput('refs（both）CfrDriver：1 条引用\norg/a/Main#main pc=1 —[call]→ org/a/Driver.run()');
  assert.equal(refs?.action, 'refs');
  assert.equal(refs?.refEdges?.[0].relation, 'call');

  const hier = parseJarExploreOutput('hierarchy（both）CfrDriver：1 项\nsubtype org.a.CfrDriverImpl（cfr.jar）');
  assert.equal(hier?.action, 'hierarchy');
  assert.equal(hier?.hierarchyItems?.[0].role, 'subtype');

  const res = parseJarExploreOutput('resource：1 个非 class 条目\nres://cfr.jar!/META-INF/MANIFEST.MF (314 字节)');
  assert.equal(res?.action, 'resource');
  assert.deepEqual(res?.resources?.[0], {
    jar: 'cfr.jar',
    dir: 'META-INF/',
    name: 'MANIFEST.MF',
    size: '314 字节',
    raw: 'res://cfr.jar!/META-INF/MANIFEST.MF (314 字节)',
  });

  const sym = parseCanonicalSymbol('jar://app.jar!/com.foo.Bar$Baz#run()V');
  assert.equal(sym.jar, 'app.jar');
  assert.equal(sym.pkg, 'com.foo');
  assert.equal(sym.className, 'Bar');
  assert.equal(sym.innerClass, 'Baz');
  assert.equal(sym.member, 'run()V');
});

test('UI 接线与摘要：JarExploreCard 自动注册且 toolStepSummary / MessageRow 已覆盖 jar_explore', () => {
  assert.equal(toolStepSummary('jar_explore', { action: 'outline' }), '查看 JAR 包结构');
  assert.equal(toolStepSummary('jar_explore', { action: 'find', query: 'Order' }), '搜索 JAR 符号 Order');

  const cardSrc = readFileSync(fileURLToPath(new URL('../src/components/tool-cards/JarExploreCard.tsx', import.meta.url)), 'utf-8');
  const cssSrc = readFileSync(fileURLToPath(new URL('../src/styles.css', import.meta.url)), 'utf-8');
  const rowSrc = readFileSync(fileURLToPath(new URL('../src/components/MessageRow.tsx', import.meta.url)), 'utf-8');
  const execSrc = readFileSync(fileURLToPath(new URL('../src/lib/tool-execution.ts', import.meta.url)), 'utf-8');
  assert.match(cardSrc, /toolNames:\s*\['jar_explore'\]/);
  assert.match(cardSrc, /je-evidence-toggle/);
  assert.match(cssSrc, /\.je-pkg-bar\s*\{/);
  assert.match(cssSrc, /\.je-find-row\s*\{/);
  assert.match(cssSrc, /\.je-method-block\s*\{[^}]*flex:\s*0 0 auto/, '回归：纵向 flex 滚动容器中的 .je-method-block 必须禁止压缩，避免多方法被压扁成细线');
  assert.match(rowSrc, /groupExecutionBlocks/);
  assert.match(execSrc, /'jar_explore'/);
});

test('回归：method 多方法输出应汇总 fidelity、拆成独立方法块，并把尾部分页/证据/[warning]彻底剥离出代码区', () => {
  const sample = [
    'method：com.example.LeqiUtils（fidelity=structured,structured,goto-fallback）',
    '// <init>(Ljava/util/List;)V',
    '// 结构化源码（控制流已还原为 if/while/switch）',
    '    this.<init>();',
    '    return;',
    '// invoke(Lcom/example/Arg;)Lcom/example/Resp;',
    '// 部分结构化：不可规约区域保留 label/goto',
    '    return null;',
    '（共 2 条，显示 0-1）',
    '证据：{"container":"demo.jar","entry":"com/example/LeqiUtils.class"}',
    '[warning] 方法引用 com.example.LeqiUtils::lambda$1 因带捕获变量展开为显式调用',
    '[warning] 方法引用 com.example.LeqiUtils::lambda$2 因带捕获变量展开为显式调用',
  ].join('\n');

  const parsed = parseJarExploreOutput(sample, { action: 'method' });
  assert.ok(parsed);
  assert.equal(summarizeFidelity('structured,structured,structured'), '全部结构化 (3)');
  assert.equal(summarizeFidelity('structured,structured,goto-fallback'), '结构化 2 · goto 回退 1');
  assert.ok(parsed.chips.some((c) => c.label === '还原' && c.value === '结构化 2 · goto 回退 1'));

  assert.equal(parsed.methodBlocks?.length, 2);
  assert.equal(parsed.methodBlocks?.[0].displaySig, '<init>(List)');
  assert.equal(parsed.methodBlocks?.[0].fidelity, 'structured');
  assert.deepEqual(parsed.methodBlocks?.[0].lines, ['    this.<init>();', '    return;']);
  assert.equal(parsed.methodBlocks?.[1].displaySig, 'Resp invoke(Arg)');
  assert.equal(parsed.methodBlocks?.[1].fidelity, 'goto-fallback');
  assert.deepEqual(parsed.methodBlocks?.[1].lines, ['    return null;']);

  // 分页、证据与 [warning] 必须彻底从代码行剥离
  assert.equal(parsed.pagination, '共 2 条，显示 0-1');
  assert.ok(parsed.evidencePretty?.includes('"demo.jar"'));
  assert.equal(parsed.warnings?.length, 2);
  assert.match(parsed.warnings![0], /lambda\$1/);

  assert.deepEqual(formatJvmMethodDescriptor('main([Ljava/lang/String;)V'), {
    name: 'main',
    displaySig: 'void main(String[])',
  });
});

console.log(`\n${pass}/${total} 通过`);
