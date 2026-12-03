import { CMD_PINYIN, fuzzyHas } from '../src/lib/slash-search';

let passed = 0;
function check(name: string, cond: boolean) {
  if (!cond) { console.error(`✗ ${name}`); process.exitCode = 1; return; }
  passed++;
  console.log(`✓ ${name}`);
}

const hay = (cmd: string) => ['/compact', '压缩当前会话上下文', CMD_PINYIN[cmd]?.py || '', CMD_PINYIN[cmd]?.initials || ''].join(' ');

check('描述搜索：压缩', fuzzyHas(hay('/compact'), '压缩'));
check('拼音搜索：yasuo', fuzzyHas(hay('/compact'), 'yasuo'));
check('首字母搜索：ys', fuzzyHas(hay('/compact'), 'ys'));
check('拼音搜索：jiaojie 命中 handoff', fuzzyHas(hay('/handoff'), 'jiaojie'));
check('无关词不命中', !fuzzyHas(hay('/compact'), 'zzzz'));
check('空查询放行', fuzzyHas(hay('/btw'), ''));

console.log(`${passed}/6 passed`);
