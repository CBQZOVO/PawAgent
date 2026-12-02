import assert from 'node:assert/strict';
import { buildEntryPathFormats, relativeFromWorkspace } from '../src/lib/copy-paths.js';

let pass = 0;
function test(name: string, fn: () => void) {
  fn();
  pass++;
  console.log(`✓ ${name}`);
}

test('Java 类文件输出完整路径、相对工作区、相对源码根、包路径、完整类名与 import', () => {
  const f = buildEntryPathFormats(
    '/ws/erp',
    '/ws/erp/erp-order/src/main/java/com/inspures/erp/OrderService.java',
    false,
  );
  assert.equal(f.absolute, '/ws/erp/erp-order/src/main/java/com/inspures/erp/OrderService.java');
  assert.equal(f.relative, 'erp-order/src/main/java/com/inspures/erp/OrderService.java');
  assert.equal(f.sourceRootRelative, 'com/inspures/erp/OrderService.java');
  assert.equal(f.javaPackage, 'com.inspures.erp');
  assert.equal(f.javaFqn, 'com.inspures.erp.OrderService');
  assert.equal(f.javaImport, 'import com.inspures.erp.OrderService;');
  assert.equal(f.name, 'OrderService.java');
  assert.equal(f.stem, 'OrderService');
  assert.equal(f.fileUri, 'file:///ws/erp/erp-order/src/main/java/com/inspures/erp/OrderService.java');
});

test('Java 包目录输出包路径（不含类名和 import）', () => {
  const f = buildEntryPathFormats(
    '/ws/erp',
    '/ws/erp/src/test/java/com/inspures/demo',
    true,
  );
  assert.equal(f.relative, 'src/test/java/com/inspures/demo');
  assert.equal(f.sourceRootRelative, 'com/inspures/demo');
  assert.equal(f.javaPackage, 'com.inspures.demo');
  assert.equal(f.javaFqn, undefined);
  assert.equal(f.javaImport, undefined);
  assert.equal(f.name, 'demo');
  assert.equal(f.stem, undefined);
});

test('Java 资源目录与源码根目录本身不误出包路径', () => {
  const res = buildEntryPathFormats('/ws/app', '/ws/app/src/main/resources/mapper/OrderMapper.xml', false);
  assert.equal(res.sourceRootRelative, 'mapper/OrderMapper.xml');
  assert.equal(res.javaPackage, undefined);
  assert.equal(res.javaFqn, undefined);

  const srcRoot = buildEntryPathFormats('/ws/app', '/ws/app/src/main/java', true);
  assert.equal(srcRoot.sourceRootRelative, undefined);
  assert.equal(srcRoot.javaPackage, undefined);

  const metaInf = buildEntryPathFormats('/ws/app', '/ws/app/src/main/java/META-INF/services', true);
  assert.equal(metaInf.javaPackage, undefined);
});

test('非 Java 项目文件不显示包路径，但保留相对源码根与普通名称格式', () => {
  const f = buildEntryPathFormats('/ws/paw', '/ws/paw/web/src/components/IdePanel.tsx', false);
  assert.equal(f.relative, 'web/src/components/IdePanel.tsx');
  assert.equal(f.sourceRootRelative, 'components/IdePanel.tsx');
  assert.equal(f.javaPackage, undefined);
  assert.equal(f.javaFqn, undefined);
  assert.equal(f.name, 'IdePanel.tsx');
  assert.equal(f.stem, 'IdePanel');

  const dot = buildEntryPathFormats('/ws/paw', '/ws/paw/.gitignore', false);
  assert.equal(dot.name, '.gitignore');
  assert.equal(dot.stem, undefined);
});

test('Windows 路径支持反斜杠、POSIX 绝对路径与编码后的 file URI', () => {
  const f = buildEntryPathFormats(
    'C:\\work\\my app',
    'C:\\work\\my app\\src\\main\\java\\com\\demo\\App.java',
    false,
  );
  assert.equal(f.relative, 'src/main/java/com/demo/App.java');
  assert.equal(f.sourceRootRelative, 'com/demo/App.java');
  assert.equal(f.javaPackage, 'com.demo');
  assert.equal(f.javaFqn, 'com.demo.App');
  assert.equal(f.posixAbsolute, 'C:/work/my app/src/main/java/com/demo/App.java');
  assert.equal(f.fileUri, 'file:///C:/work/my%20app/src/main/java/com/demo/App.java');
  assert.equal(relativeFromWorkspace('C:\\work\\my app', 'C:\\work\\my app'), '.');
});

console.log(`\ncopy-paths.test: ${pass}/5 passed`);
