/**
 * jar_explore 工具输出的结构化解析器（纯函数，可在 Node 单测中直接验证）：
 * 将 outline / find / class / method / bytecode / strings / annotations / refs / hierarchy / resource
 * 各类纯文本输出解析为结构化视图，去掉重复 jar:// 前缀，并把尾部「证据: {...}」分离折叠。
 */

export type JarExploreAction =
  | 'outline'
  | 'find'
  | 'class'
  | 'method'
  | 'bytecode'
  | 'strings'
  | 'annotations'
  | 'refs'
  | 'hierarchy'
  | 'resource'
  | 'unknown';

export interface JarExploreMetaChip {
  label: string;
  value: string;
  tone?: 'brand' | 'muted' | 'accent';
}

export interface OutlinePkgItem {
  fullName: string;
  prefix: string;
  leaf: string;
  classCount: number;
}

export interface FindHitItem {
  raw: string;
  jar: string;
  pkg: string;
  className: string;
  innerClass?: string;
  member?: string;
}

export interface ClassMemberItem {
  signature: string;
  canonicalId?: string;
  note?: string;
}

export interface StringHitItem {
  jar: string;
  pkg: string;
  className: string;
  literal: string;
  raw: string;
}

export interface RefEdgeItem {
  source: string;
  relation: string;
  target: string;
  raw: string;
}

export interface HierarchyItem {
  role: string;
  name: string;
  source: string;
  raw: string;
}

export interface ResourceItem {
  jar: string;
  dir: string;
  name: string;
  size: string;
  raw: string;
}

export interface MethodSourceBlock {
  name: string;
  displaySig: string;
  rawHeader: string;
  fidelity?: 'structured' | 'goto-fallback' | 'other';
  fidelityLabel?: string;
  lines: string[];
}

export interface ParsedJarExplore {
  action: JarExploreAction;
  actionLabel: string;
  headline: string;
  countBadge?: string;
  chips: JarExploreMetaChip[];
  pagination?: string;
  evidenceRaw?: string;
  evidencePretty?: string;
  warnings?: string[];
  outlinePackages?: OutlinePkgItem[];
  findHits?: FindHitItem[];
  classHeader?: {
    jar: string;
    pkg: string;
    className: string;
    declaration: string;
    stats?: string;
  };
  classMembers?: ClassMemberItem[];
  methodBlocks?: MethodSourceBlock[];
  codeLines?: string[];
  stringHits?: StringHitItem[];
  refEdges?: RefEdgeItem[];
  hierarchyItems?: HierarchyItem[];
  resources?: ResourceItem[];
  plainLines?: string[];
}

const ACTION_LABELS: Record<JarExploreAction, string> = {
  outline: '包结构',
  find: '符号搜索',
  class: '类签名',
  method: '方法源码',
  bytecode: '字节码',
  strings: '字面量',
  annotations: '注解',
  refs: '引用关系',
  hierarchy: '继承树',
  resource: '资源',
  unknown: 'JAR 探查',
};

/** 拆解 `jar://foo.jar!/com.a.b.Foo$Bar#baz(I)V` 或全限定类名 */
export function parseCanonicalSymbol(raw: string): {
  jar: string;
  pkg: string;
  className: string;
  innerClass?: string;
  member?: string;
} {
  let jar = '';
  let rest = raw.trim();
  const jarMatch = /^(?:jar|res):\/\/([^!]+)!\/(.+)$/.exec(rest);
  if (jarMatch) {
    jar = jarMatch[1];
    rest = jarMatch[2];
  }
  let member: string | undefined;
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    member = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }
  const normalized = rest.replace(/\//g, '.');
  const dotIdx = normalized.lastIndexOf('.');
  const pkg = dotIdx >= 0 ? normalized.slice(0, dotIdx) : '';
  const tail = dotIdx >= 0 ? normalized.slice(dotIdx + 1) : normalized;
  const dollarIdx = tail.indexOf('$');
  const className = dollarIdx >= 0 ? tail.slice(0, dollarIdx) : tail;
  const innerClass = dollarIdx >= 0 ? tail.slice(dollarIdx + 1) : undefined;
  return { jar, pkg, className, ...(innerClass ? { innerClass } : {}), ...(member ? { member } : {}) };
}

function splitPkgLeaf(fullName: string): { prefix: string; leaf: string } {
  const idx = fullName.lastIndexOf('.');
  if (idx < 0) return { prefix: '', leaf: fullName };
  return { prefix: fullName.slice(0, idx + 1), leaf: fullName.slice(idx + 1) };
}

function detectAction(header: string, args?: Record<string, unknown>): JarExploreAction {
  const argAction = typeof args?.action === 'string' ? args.action.trim() : '';
  if (argAction && argAction in ACTION_LABELS) return argAction as JarExploreAction;
  const h = header.trim();
  if (/^outline[：:]/.test(h)) return 'outline';
  if (/^find[「\s：:]/.test(h)) return 'find';
  if (/^method[：:]/.test(h)) return 'method';
  if (/^bytecode[：:]/.test(h)) return 'bytecode';
  if (/^strings[「\s：:]/.test(h)) return 'strings';
  if (/^annotations[「\s：:]/.test(h)) return 'annotations';
  if (/^refs[（(\s：:]/.test(h)) return 'refs';
  if (/^hierarchy[（(\s：:]/.test(h)) return 'hierarchy';
  if (/^resource[：:]/.test(h)) return 'resource';
  if (/^(?:jar|res):\/\/.+—/.test(h)) return 'class';
  return 'unknown';
}

function extractFooter(lines: string[]): {
  bodyLines: string[];
  pagination?: string;
  evidenceRaw?: string;
  evidencePretty?: string;
  warnings?: string[];
} {
  let end = lines.length;
  let evidenceRaw: string | undefined;
  let evidencePretty: string | undefined;
  let pagination: string | undefined;
  const warnings: string[] = [];

  // 尾部可能依次出现：分页行 → 证据 JSON → 若干 [warning] 行（顺序也可能微调），循环剥离干净
  let changed = true;
  while (changed && end > 0) {
    changed = false;
    while (end > 0 && !lines[end - 1].trim()) end--;
    if (end <= 0) break;
    const last = lines[end - 1].trim();
    if (/^\[warning\]\s*/i.test(last)) {
      warnings.unshift(last.replace(/^\[warning\]\s*/i, '').trim());
      end--;
      changed = true;
    } else if (!evidenceRaw && /^证据[：:]\s*/.test(last)) {
      const raw = last.replace(/^证据[：:]\s*/, '');
      evidenceRaw = raw;
      try {
        evidencePretty = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        evidencePretty = raw;
      }
      end--;
      changed = true;
    } else if (!pagination && /^[（(]共\s*\d+\s*条/.test(last)) {
      pagination = last.replace(/^[（(]/, '').replace(/[）)]$/, '');
      end--;
      changed = true;
    }
  }

  return {
    bodyLines: lines.slice(0, end),
    pagination,
    evidenceRaw,
    evidencePretty,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** 把单个 JVM 类型描述符转成简短 Java 类型名，如 `[Ljava/lang/String;` → `String[]` */
function decodeJvmType(desc: string, start: number): { type: string; next: number } {
  let i = start;
  let dims = 0;
  while (desc[i] === '[') { dims++; i++; }
  const suffix = '[]'.repeat(dims);
  const ch = desc[i];
  const primitives: Record<string, string> = {
    V: 'void', Z: 'boolean', B: 'byte', C: 'char', S: 'short', I: 'int', J: 'long', F: 'float', D: 'double',
  };
  if (ch && ch in primitives) return { type: primitives[ch] + suffix, next: i + 1 };
  if (ch === 'L') {
    const semi = desc.indexOf(';', i + 1);
    if (semi > i) {
      const full = desc.slice(i + 1, semi);
      const simple = full.slice(full.lastIndexOf('/') + 1);
      return { type: simple + suffix, next: semi + 1 };
    }
  }
  return { type: desc.slice(start), next: desc.length };
}

/** 把 `invoke(Lcom/a/Foo;I)Lcom/b/Bar;` 格式化为可读签名 `Bar invoke(Foo, int)` */
export function formatJvmMethodDescriptor(raw: string): { name: string; displaySig: string } | null {
  const m = /^([^\s(]+)\(([^)]*)\)(.+)$/.exec(raw.trim());
  if (!m) return null;
  const [, name, paramsRaw, retRaw] = m;
  const params: string[] = [];
  let idx = 0;
  while (idx < paramsRaw.length) {
    const decoded = decodeJvmType(paramsRaw, idx);
    params.push(decoded.type);
    if (decoded.next <= idx) break;
    idx = decoded.next;
  }
  const ret = decodeJvmType(retRaw, 0).type;
  const displaySig = name === '<init>' || name === '<clinit>'
    ? `${name}(${params.join(', ')})`
    : `${ret} ${name}(${params.join(', ')})`;
  return { name, displaySig };
}

/** 汇总逗号分隔的 fidelity 列表，如 `structured,structured,goto-fallback` → `结构化 2 · goto 1` */
export function summarizeFidelity(raw: string): string {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return raw;
  const counts = new Map<string, number>();
  for (const p of parts) counts.set(p, (counts.get(p) || 0) + 1);
  const labelOf = (k: string) => (k === 'structured' ? '结构化' : k === 'goto-fallback' ? 'goto 回退' : k);
  if (counts.size === 1) {
    const [[only, n]] = [...counts.entries()];
    return n > 1 ? `全部${labelOf(only)} (${n})` : labelOf(only);
  }
  return [...counts.entries()].map(([k, n]) => `${labelOf(k)} ${n}`).join(' · ');
}

function parseMethodBlocks(bodyLines: string[]): MethodSourceBlock[] | null {
  const blocks: MethodSourceBlock[] = [];
  let cur: MethodSourceBlock | null = null;
  for (const line of bodyLines) {
    const trimmed = line.trim();
    const hdrM = /^\/\/\s*([^\s(]+\([^)]*\)\S*)\s*$/.exec(trimmed);
    if (hdrM) {
      const formatted = formatJvmMethodDescriptor(hdrM[1]);
      if (formatted) {
        cur = {
          name: formatted.name,
          displaySig: formatted.displaySig,
          rawHeader: hdrM[1],
          lines: [],
        };
        blocks.push(cur);
        continue;
      }
    }
    if (cur && cur.lines.length === 0 && !cur.fidelity) {
      if (/^\/\/\s*结构化源码/.test(trimmed)) {
        cur.fidelity = 'structured';
        cur.fidelityLabel = '结构化';
        continue;
      }
      if (/^\/\/\s*部分结构化/.test(trimmed)) {
        cur.fidelity = 'goto-fallback';
        cur.fidelityLabel = 'goto 回退';
        continue;
      }
    }
    if (cur) {
      cur.lines.push(line);
    } else if (trimmed) {
      // 前置无方法头的内容，放弃拆分回退整段代码
      return null;
    }
  }
  return blocks.length > 0 ? blocks : null;
}

function parseOutlineHeader(header: string): { chips: JarExploreMetaChip[]; countBadge?: string } {
  const chips: JarExploreMetaChip[] = [];
  let countBadge: string | undefined;
  const pkgM = /(\d+)\s*个包/.exec(header);
  if (pkgM) {
    countBadge = `${pkgM[1]} 个包`;
    chips.push({ label: '包', value: pkgM[1], tone: 'brand' });
  }
  const clsM = /class\s+(\d+)\s*个/i.exec(header);
  if (clsM) chips.push({ label: '类', value: clsM[1], tone: 'accent' });
  const containerM = /容器\s*(\d+)\s*个(?:[（(]嵌套\s*(\d+)\s*个[）)])?/.exec(header);
  if (containerM) {
    const nested = containerM[2] && containerM[2] !== '0' ? ` · 嵌套 ${containerM[2]}` : '';
    chips.push({ label: '容器', value: `${containerM[1]}${nested}` });
  }
  const manifestM = /MANIFEST\s+([^\s;；\[]+)(?:\[([^\]]+)\])?/.exec(header);
  if (manifestM) {
    chips.push({ label: 'JAR', value: manifestM[1], tone: 'brand' });
    if (manifestM[2]) {
      const ver = manifestM[2].replace(/\s+main=\S+/, '').trim();
      if (ver) chips.push({ label: '版本', value: ver, tone: 'muted' });
    }
  }
  const scopeM = /scope=([^;；\n]+)/.exec(header);
  if (scopeM) chips.push({ label: '范围', value: scopeM[1].trim(), tone: 'muted' });
  return { chips, countBadge };
}

function parseFindHeader(header: string): { chips: JarExploreMetaChip[]; countBadge?: string } {
  const chips: JarExploreMetaChip[] = [];
  let countBadge: string | undefined;
  const qM = /「([^」]+)」/.exec(header);
  if (qM) chips.push({ label: '关键词', value: qM[1], tone: 'brand' });
  const hitM = /命中\s*(\d+)\s*[项处条]/.exec(header);
  if (hitM) {
    countBadge = `命中 ${hitM[1]} 项`;
    chips.push({ label: '命中', value: hitM[1], tone: 'accent' });
  }
  const skipM = /未扫描依赖条目\s*(\d+)\s*个/.exec(header);
  if (skipM) chips.push({ label: '跳过依赖', value: skipM[1], tone: 'muted' });
  const scopeM = /scope=([^;；)）\n]+)/.exec(header);
  if (scopeM) chips.push({ label: '范围', value: scopeM[1].trim(), tone: 'muted' });
  return { chips, countBadge };
}

export function parseJarExploreOutput(
  output: string,
  args?: Record<string, unknown>,
): ParsedJarExplore | null {
  const text = (output || '').trim();
  if (!text) return null;
  const rawLines = text.split(/\r?\n/);
  const header = rawLines[0].trim();
  const action = detectAction(header, args);
  if (action === 'unknown') return null;

  const { bodyLines, pagination, evidenceRaw, evidencePretty, warnings } = extractFooter(rawLines.slice(1));
  const actionLabel = ACTION_LABELS[action];

  if (action === 'outline') {
    const { chips, countBadge } = parseOutlineHeader(header);
    const outlinePackages: OutlinePkgItem[] = [];
    for (const line of bodyLines) {
      const m = /^(\S+)\s+\((\d+)\s+classes?\)$/.exec(line.trim());
      if (m) {
        const { prefix, leaf } = splitPkgLeaf(m[1]);
        outlinePackages.push({ fullName: m[1], prefix, leaf, classCount: Number(m[2]) });
      }
    }
    if (!outlinePackages.length && !chips.length) return null;
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, outlinePackages,
    };
  }

  if (action === 'find') {
    const { chips, countBadge } = parseFindHeader(header);
    const findHits: FindHitItem[] = [];
    for (const line of bodyLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // 去掉末尾重复的 （xxx.jar）或 (xxx.jar)
      const tailJarM = /\s*[（(]([^()（）]+\.(?:jar|war|ear|class|zip))[）)]$/.exec(trimmed);
      const withoutTail = tailJarM ? trimmed.slice(0, tailJarM.index).trim() : trimmed;
      const sym = parseCanonicalSymbol(withoutTail);
      findHits.push({
        raw: trimmed,
        jar: sym.jar || tailJarM?.[1] || '',
        pkg: sym.pkg,
        className: sym.className,
        ...(sym.innerClass ? { innerClass: sym.innerClass } : {}),
        ...(sym.member ? { member: sym.member } : {}),
      });
    }
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, findHits,
    };
  }

  if (action === 'class') {
    const sepIdx = header.indexOf(' — ');
    const symPart = sepIdx >= 0 ? header.slice(0, sepIdx) : header;
    const declPart = sepIdx >= 0 ? header.slice(sepIdx + 3) : '';
    const statsM = /[（(](字段\s*\d+[^)）]*)[）)]$/.exec(declPart);
    const declaration = statsM ? declPart.slice(0, statsM.index).trim() : declPart.trim();
    const stats = statsM?.[1];
    const sym = parseCanonicalSymbol(symPart);
    const chips: JarExploreMetaChip[] = [];
    if (sym.jar) chips.push({ label: 'JAR', value: sym.jar, tone: 'brand' });
    if (stats) chips.push({ label: '成员', value: stats, tone: 'accent' });
    const classMembers: ClassMemberItem[] = [];
    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const idM = /\s+\[((?:jar|res):\/\/[^\]]+)\](.*)$/.exec(t);
      if (idM) {
        classMembers.push({
          signature: t.slice(0, idM.index).trim(),
          canonicalId: idM[1],
          note: idM[2].trim().replace(/^[（(]/, '').replace(/[）)]$/, '') || undefined,
        });
      } else {
        classMembers.push({ signature: t });
      }
    }
    return {
      action, actionLabel, headline: header,
      countBadge: stats,
      chips, pagination, evidenceRaw, evidencePretty,
      classHeader: {
        jar: sym.jar, pkg: sym.pkg,
        className: sym.innerClass ? `${sym.className}$${sym.innerClass}` : sym.className,
        declaration, stats,
      },
      classMembers,
    };
  }

  if (action === 'method' || action === 'bytecode') {
    const chips: JarExploreMetaChip[] = [];
    const targetM = /^(?:method|bytecode)[：:]\s*([^\s（(]+)/.exec(header);
    if (targetM) {
      const sym = parseCanonicalSymbol(targetM[1]);
      chips.push({ label: '类', value: sym.className, tone: 'brand' });
      if (sym.pkg) chips.push({ label: '包', value: sym.pkg, tone: 'muted' });
    }
    const fidM = /fidelity=([^)）\s]+)/.exec(header);
    if (fidM) chips.push({ label: '还原', value: summarizeFidelity(fidM[1]), tone: 'muted' });
    const methodBlocks = action === 'method' ? parseMethodBlocks(bodyLines) : null;
    const cntM = /共\s*(\d+)\s*个方法/.exec(header);
    const countBadge = cntM
      ? `${cntM[1]} 个方法`
      : methodBlocks && methodBlocks.length > 0
        ? `${methodBlocks.length} 个方法`
        : undefined;
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, warnings,
      ...(methodBlocks ? { methodBlocks } : { codeLines: bodyLines }),
    };
  }

  if (action === 'strings') {
    const { chips, countBadge } = parseFindHeader(header);
    const stringHits: StringHitItem[] = [];
    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const sep = t.indexOf(' — ');
      if (sep >= 0) {
        const sym = parseCanonicalSymbol(t.slice(0, sep));
        stringHits.push({
          jar: sym.jar, pkg: sym.pkg,
          className: sym.innerClass ? `${sym.className}$${sym.innerClass}` : sym.className,
          literal: t.slice(sep + 3).trim(),
          raw: t,
        });
      } else {
        stringHits.push({ jar: '', pkg: '', className: '', literal: t, raw: t });
      }
    }
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, stringHits,
    };
  }

  if (action === 'refs') {
    const chips: JarExploreMetaChip[] = [];
    const cntM = /(\d+)\s*条引用/.exec(header);
    const countBadge = cntM ? `${cntM[1]} 条引用` : undefined;
    const scopeM = /scope=([^;；\n]+)/.exec(header);
    if (scopeM) chips.push({ label: '范围', value: scopeM[1].trim(), tone: 'muted' });
    const refEdges: RefEdgeItem[] = [];
    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const m = /^(.+?)\s+—\[([^\]]+)\]→\s+(.+)$/.exec(t);
      if (m) {
        refEdges.push({ source: m[1].replace(/\//g, '.'), relation: m[2], target: m[3].replace(/\//g, '.'), raw: t });
      } else {
        refEdges.push({ source: t, relation: 'ref', target: '', raw: t });
      }
    }
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, refEdges,
    };
  }

  if (action === 'hierarchy') {
    const cntM = /(\d+)\s*项/.exec(header);
    const countBadge = cntM ? `${cntM[1]} 项` : undefined;
    const hierarchyItems: HierarchyItem[] = [];
    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const m = /^(supertype|subtype|interface|impl)\s+(\S+)(?:\s+[（(]([^()（）]+)[）)])?$/.exec(t);
      if (m) {
        hierarchyItems.push({ role: m[1], name: m[2], source: m[3] || '', raw: t });
      } else {
        hierarchyItems.push({ role: 'type', name: t, source: '', raw: t });
      }
    }
    return {
      action, actionLabel, headline: header, countBadge, chips: [],
      pagination, evidenceRaw, evidencePretty, hierarchyItems,
    };
  }

  if (action === 'resource') {
    const chips: JarExploreMetaChip[] = [];
    const cntM = /(\d+)\s*个/.exec(header);
    const countBadge = cntM ? `${cntM[1]} 个资源` : undefined;
    const scopeM = /scope=([^;；\n]+)/.exec(header);
    if (scopeM) chips.push({ label: '范围', value: scopeM[1].trim(), tone: 'muted' });
    const resources: ResourceItem[] = [];
    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const sizeM = /\s+[（(]([^()（）]+)[）)]$/.exec(t);
      const size = sizeM?.[1] || '';
      const pathPart = sizeM ? t.slice(0, sizeM.index).trim() : t;
      const resM = /^(?:res|jar):\/\/([^!]+)!\/(.+)$/.exec(pathPart);
      const jar = resM?.[1] || '';
      const fullPath = resM?.[2] || pathPart;
      const slashIdx = fullPath.lastIndexOf('/');
      const dir = slashIdx >= 0 ? fullPath.slice(0, slashIdx + 1) : '';
      const name = slashIdx >= 0 ? fullPath.slice(slashIdx + 1) : fullPath;
      resources.push({ jar, dir, name, size, raw: t });
    }
    return {
      action, actionLabel, headline: header, countBadge, chips,
      pagination, evidenceRaw, evidencePretty, resources,
    };
  }

  // annotations 或其他兜底结构化
  return {
    action, actionLabel, headline: header, chips: [],
    pagination, evidenceRaw, evidencePretty,
    plainLines: bodyLines,
  };
}
