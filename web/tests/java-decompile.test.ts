import assert from 'node:assert/strict';
import {
  parseJavaDecompileOutput,
  tokenizeJavaLine,
} from '../src/lib/java-decompile.js';

let pass = 0;
let total = 0;
const test = (label: string, fn: () => void) => {
  total++;
  try { fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

test('回归：javap 字节码输出拆出类/方法签名并结构化折叠 Code 指令块', () => {
  const raw = [
    'jar 内 class 反汇编: /Users/bollo/Workspaces/02-midware/fastdweb.jar ! com.inspur.fastdweb.mgrlist.handler.ListPageRequestHandler',
    'Compiled from "ListPageRequestHandler.java"',
    'public class com.inspur.fastdweb.mgrlist.handler.ListPageRequestHandler extends com.inspur.fastdweb.mgrlist.handler.BaseRequestHandler {',
    '  public com.inspur.fastdweb.mgrlist.handler.ListPageRequestHandler();',
    '    Code:',
    '       0: aload_0',
    '       1: invokespecial #1                  // Method com/inspur/BaseRequestHandler."<init>":()V',
    '       4: return',
    '',
    '  public void beforeHandler(com.inspur.fastdweb.mgrlist.request.ListRequest);',
    '    Code:',
    '       0: aload_1',
    '       1: return',
    '}',
    '（共 120 行，继续读用 offset=400）',
  ].join('\n');

  const res = parseJavaDecompileOutput(raw);
  assert.ok(res);
  assert.equal(res.kind, 'bytecode');
  assert.equal(res.fileLabel, 'fastdweb.jar');
  assert.equal(res.simpleName, 'ListPageRequestHandler');
  assert.equal(res.packageName, 'com.inspur.fastdweb.mgrlist.handler');
  assert.equal(res.bytecodeBlockCount, 2);
  assert.equal(res.notes.length, 1);

  const blocks = (res.bytecodeItems || []).filter((x) => x.kind === 'code_block');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].instructions.length, 3);
  assert.equal(blocks[0].instructions[1].opcode, 'invokespecial');
  assert.equal(blocks[0].instructions[1].operand, '#1');
  assert.equal(blocks[0].instructions[1].comment, 'Method com/inspur/BaseRequestHandler."<init>":()V');
});

test('CFR Java 源码反编译剥离顶部 CFR banner 并保留准确起始行号', () => {
  const raw = [
    'jar 内 class 源码反编译：/opt/libs/demo.jar ! com.demo.Hello',
    '/*',
    ' * Decompiled with CFR 0.152.',
    ' */',
    'package com.demo;',
    '',
    'public class Hello {',
    '    public String hi() { return "ok"; }',
    '}',
  ].join('\n');

  const res = parseJavaDecompileOutput(raw, { offset: 0 });
  assert.ok(res);
  assert.equal(res.kind, 'source');
  assert.equal(res.simpleName, 'Hello');
  assert.equal(res.packageName, 'com.demo');
  assert.equal(res.cfrBanner, 'Decompiled with CFR 0.152.');
  assert.equal(res.startLine, 4);
  assert.equal(res.sourceLines?.[0], 'package com.demo;');
});

test('JAR 条目列表解析包名与类名', () => {
  const raw = [
    'jar 条目：/opt/libs/fastdweb.jar（匹配 2 项；要反编译某个类，再传 class=com/a/Foo.class）',
    'com/inspur/fastdweb/handler/ListPageRequestHandler.class',
    'META-INF/MANIFEST.MF',
  ].join('\n');

  const res = parseJavaDecompileOutput(raw);
  assert.ok(res);
  assert.equal(res.kind, 'jar_list');
  assert.equal(res.jarSummary, '匹配 2 项');
  assert.equal(res.jarEntries?.length, 2);
  assert.equal(res.jarEntries?.[0].pkg, 'com.inspur.fastdweb.handler');
  assert.equal(res.jarEntries?.[0].name, 'ListPageRequestHandler.class');
  assert.equal(res.jarEntries?.[0].isClass, true);
  assert.equal(res.jarEntries?.[1].isClass, false);
});

test('tokenizeJavaLine 识别关键字、类型、注解、字符串与注释', () => {
  const tokens = tokenizeJavaLine('@Override public String hi() { return "ok"; } // note');
  assert.ok(tokens.some((t) => t.type === 'ann' && t.text === '@Override'));
  assert.ok(tokens.some((t) => t.type === 'kw' && t.text === 'public'));
  assert.ok(tokens.some((t) => t.type === 'type' && t.text === 'String'));
  assert.ok(tokens.some((t) => t.type === 'str' && t.text === '"ok"'));
  assert.ok(tokens.some((t) => t.type === 'cmt' && t.text === '// note'));
});

console.log(`\n${pass}/${total} 通过`);
