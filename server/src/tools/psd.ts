// PSD/PSB 解析、分层预览、元数据提取与图层导出工具（纯 Node 零外部依赖）。
// 使用 FileHandle 按需读取文件头、元数据、图层记录与目标像素通道，避免将几百 MB 的大 PSD 整读进内存。
// 支持 PSD (v1) / PSB (v2)、Raw / RLE (PackBits) / ZIP / ZIP+Prediction 压缩，
// 以及 RGB / Grayscale / CMYK（Adobe 反向通道）/ Indexed / Bitmap 颜色模式（8-bit / 16-bit）。
import { mkdir, open, realpath, stat, writeFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import type { ToolResult, ToolSchema } from '@paw/kernel';
import { resolveToolPath } from '../workspace.js';
import { describeImage, modelCanSeeImages, READ_IMAGE_PROMPT } from '../vision.js';
import { spillLargeOutput } from './output-guard.js';

const MAX_PSD_BYTES = 512 * 1024 * 1024;
const MAX_PREVIEW_DIM = 2048;
const DEFAULT_PREVIEW_DIM = 1280;
const MAX_LAYER_PIXELS = 120_000_000;
const MAX_EXTRACT_LAYERS = 200;
const MAX_SHEET_LAYERS = 25;
const DEFAULT_SHEET_LAYERS = 16;

const COLOR_MODE_NAMES: Record<number, string> = {
  0: 'Bitmap',
  1: 'Grayscale',
  2: 'Indexed',
  3: 'RGB',
  4: 'CMYK',
  7: 'Multichannel',
  8: 'Duotone',
  9: 'Lab',
};

const BLEND_MODE_NAMES: Record<string, string> = {
  'pass': 'pass_through',
  'norm': 'normal',
  'diss': 'dissolve',
  'dark': 'darken',
  'mul ': 'multiply',
  'idiv': 'color_burn',
  'lbrn': 'linear_burn',
  'dkCl': 'darker_color',
  'lite': 'lighten',
  'scrn': 'screen',
  'div ': 'color_dodge',
  'lddg': 'linear_dodge',
  'lgCl': 'lighter_color',
  'over': 'overlay',
  'sLit': 'soft_light',
  'hLit': 'hard_light',
  'vLit': 'vivid_light',
  'lLit': 'linear_light',
  'pLit': 'pin_light',
  'hMix': 'hard_mix',
  'diff': 'difference',
  'smud': 'exclusion',
  'fsub': 'subtract',
  'fdiv': 'divide',
  'hue ': 'hue',
  'sat ': 'saturation',
  'colr': 'color',
  'lum ': 'luminosity',
};

const ADJUSTMENT_KEYS = new Set([
  'levl', 'curv', 'expA', 'vibA', 'hue ', 'hue2', 'blnc', 'blwh', 'phfl', 'mixr',
  'clrL', 'nvrt', 'post', 'thrs', 'grdm', 'selc', 'brit',
]);

// PSB (v2) 中使用 8 字节长度的附加图层信息块 key（来自 Adobe PSD 规范）
const PSB_LONG_KEYS = new Set([
  'LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph',
  'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD',
]);

const RESOLUTION_UNITS: Record<number, string> = {
  1: 'pixels/inch',
  2: 'pixels/cm',
};

// ── Schemas ──────────────────────────────────────────────────────────────────

const PSD_INSPECT_SCHEMA: ToolSchema = {
  name: 'psd_inspect',
  description: 'Inspect a local Adobe Photoshop .psd/.psb file: header dimensions, color mode, bit depth, layer count, and hierarchical layer tree (groups, Unicode/Chinese layer names, layer ID, bounds, opacity, blend mode, visibility, text layer snippets, mask/effects flags). Fast header/metadata scan without decoding full pixel buffers. Do not read PSD files with read_file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'PSD/PSB file path, absolute or relative to workspace' },
      filter: { type: 'string', description: 'Optional case-insensitive substring filter on layer name/path/text' },
      include_hidden: { type: 'boolean', description: 'Include hidden layers in tree output (default true)' },
      max_layers: { type: 'number', description: 'Max layers to display (default 300, max 1000)' },
      summary: { type: 'string', description: '用简体中文简述查看 PSD 结构的什么，20字以内' },
    },
    required: ['path'],
  },
};

const PSD_METADATA_SCHEMA: ToolSchema = {
  name: 'psd_metadata',
  description: 'Extract detailed metadata from a local .psd/.psb file: file header, DPI resolution, Photoshop writer/reader version, color mode & bit depth, ICC profile presence/size, alpha channel names, guide count, thumbnail presence, XMP metadata highlights (plus optional raw XMP XML), and aggregated text content from text layers.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'PSD/PSB file path, absolute or relative to workspace' },
      include_xmp_raw: { type: 'boolean', description: 'Include raw XMP XML string (truncated if very large; default false)' },
      summary: { type: 'string', description: '用简体中文简述要提取的 PSD 元数据，20字以内' },
    },
    required: ['path'],
  },
};

const PSD_PREVIEW_SCHEMA: ToolSchema = {
  name: 'psd_preview',
  description: 'Render a PNG preview from a local .psd/.psb file and deliver the image directly to vision models (or describe it via fallback vision model). Modes: "merged" (default, embedded composite image), "layer" (single layer by layer_index / layer_id / layer_name), or "sheet" (labeled contact-sheet grid of multiple layers for layered preview). Optionally saves the generated PNG to `output`.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'PSD/PSB file path, absolute or relative to workspace' },
      mode: {
        type: 'string',
        enum: ['merged', 'layer', 'sheet'],
        description: 'Preview mode: merged (default) | layer | sheet (grid contact sheet of layers)',
      },
      layer_index: { type: 'number', description: 'For mode="layer": 0-based top-to-bottom layer index from psd_inspect' },
      layer_id: { type: 'number', description: 'For mode="layer": Photoshop layer ID (lyid) from psd_inspect' },
      layer_name: { type: 'string', description: 'For mode="layer": exact or unique substring match on layer name/path' },
      canvas: { type: 'boolean', description: 'For mode="layer": render on full document canvas (default false = cropped to layer bounds)' },
      filter: { type: 'string', description: 'For mode="sheet": optional substring filter on layer name/path' },
      include_hidden: { type: 'boolean', description: 'For mode="sheet": include hidden layers (default false)' },
      page: { type: 'number', description: 'For mode="sheet": 1-based page number (default 1)' },
      per_page: { type: 'number', description: 'For mode="sheet": layers per sheet (default 16, max 25)' },
      max_size: { type: 'number', description: 'Max output width/height in pixels for merged/layer preview (default 1280, max 2048)' },
      checkerboard: { type: 'boolean', description: 'Draw transparency checkerboard behind transparent pixels in preview (default true)' },
      output: { type: 'string', description: 'Optional file path to save the rendered preview PNG' },
      question: { type: 'string', description: 'Optional focus prompt when viewing/describing the preview image' },
      summary: { type: 'string', description: '用简体中文简述要预览的 PSD 内容，20字以内' },
    },
    required: ['path'],
  },
};

const PSD_EXTRACT_LAYER_SCHEMA: ToolSchema = {
  name: 'psd_extract_layer',
  description: 'Export layer(s) or the merged composite from a local .psd/.psb file as real PNG file(s) with preserved alpha transparency. Supports extracting a single layer (by layer_index / layer_id / layer_name), all matching layers (all=true with optional filter), or the merged composite (merged=true). Refuses to overwrite existing files unless overwrite=true.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'PSD/PSB file path, absolute or relative to workspace' },
      layer_index: { type: 'number', description: '0-based top-to-bottom layer index from psd_inspect' },
      layer_id: { type: 'number', description: 'Photoshop layer ID (lyid) from psd_inspect' },
      layer_name: { type: 'string', description: 'Exact or unique substring match on layer name/path' },
      merged: { type: 'boolean', description: 'Export the embedded merged composite image as PNG' },
      all: { type: 'boolean', description: 'Export all non-group pixel layers (optionally filtered by `filter`)' },
      filter: { type: 'string', description: 'Substring filter for `all=true`' },
      include_hidden: { type: 'boolean', description: 'Include hidden layers when `all=true` (default false)' },
      canvas: { type: 'boolean', description: 'Place extracted layer(s) onto full document canvas instead of trimmed layer bounds (default false)' },
      output: { type: 'string', description: 'Output PNG file path (single export) or target directory (multi-export). Defaults to <psd>_layers/' },
      overwrite: { type: 'boolean', description: 'Allow overwriting existing PNG files (default false)' },
      summary: { type: 'string', description: '用简体中文简述要导出的 PSD 图层，20字以内' },
    },
    required: ['path'],
  },
};

export const PSD_TOOL_SCHEMAS: ToolSchema[] = [
  PSD_INSPECT_SCHEMA,
  PSD_METADATA_SCHEMA,
  PSD_PREVIEW_SCHEMA,
  PSD_EXTRACT_LAYER_SCHEMA,
];

// ── Types ────────────────────────────────────────────────────────────────────

export interface PsdHeader {
  version: 1 | 2;
  format: 'PSD' | 'PSB';
  channels: number;
  width: number;
  height: number;
  depth: number;
  colorMode: number;
  colorModeName: string;
}

export interface PsdChannelInfo {
  id: number; // 0=R, 1=G, 2=B, -1=A, -2=mask, -3=realMask
  dataLength: number;
  dataOffset: number; // file offset where compression uint16 starts
}

export type PsdLayerType = 'pixel' | 'group' | 'text' | 'adjustment' | 'solid' | 'shape';

export interface PsdLayerRecord {
  /** 0-based top-to-bottom visual index (matches Photoshop panel order) */
  index: number;
  /** Original bottom-to-top record index in file */
  rawIndex: number;
  layerId?: number;
  name: string;
  /** Slash-joined group path (e.g. "UI/Buttons/Primary") */
  path: string;
  depth: number;
  type: PsdLayerType;
  sectionDivider?: number; // 0=other, 1=open folder, 2=closed folder, 3=bounding divider
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
  opacity: number; // 0..255
  fillOpacity?: number; // 0..255
  blendModeKey: string;
  blendMode: string;
  visible: boolean;
  clipping: boolean;
  transparencyProtected: boolean;
  hasMask: boolean;
  hasVectorMask: boolean;
  hasEffects: boolean;
  textContent?: string;
  channels: PsdChannelInfo[];
  totalChannelBytes: number;
}

export interface PsdResolutionInfo {
  hRes: number;
  vRes: number;
  hResUnit: string;
  vResUnit: string;
  widthUnit: number;
  heightUnit: number;
}

export interface PsdMetadata {
  resolution?: PsdResolutionInfo;
  versionInfo?: { version: number; hasRealMergedData: boolean; writerName: string; readerName: string; fileVersion: number };
  xmpRaw?: string;
  xmpSummary: Record<string, string>;
  alphaChannelNames: string[];
  hasIccProfile: boolean;
  iccProfileBytes: number;
  hasThumbnail: boolean;
  thumbnailBytes: number;
  guideCount: number;
  hasExif: boolean;
  hasIptc: boolean;
  resourceIds: number[];
}

export interface ParsedPsd {
  fileSize: number;
  header: PsdHeader;
  colorModeDataOffset: number;
  colorModeDataLength: number;
  indexedPalette?: Uint8Array; // 256*3 RGB when colorMode === 2
  metadata: PsdMetadata;
  hasAlphaInMerged: boolean;
  /** Visible layer records in top-to-bottom visual order (bounding dividers excluded) */
  layers: PsdLayerRecord[];
  /** Raw total layer record count including hidden bounding dividers */
  rawLayerRecordCount: number;
  mergedImageOffset: number;
  mergedImageLength: number;
}

interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // width * height * 4
}

// ── Binary Helpers ───────────────────────────────────────────────────────────

async function readAt(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function readUInt64Number(buf: Buffer, offset: number): number {
  const big = buf.readBigUInt64BE(offset);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('PSD/PSB 字段长度超出安全整数范围');
  }
  return Number(big);
}

function readUtf16BEString(buf: Buffer, offset: number, charCount: number): string {
  const end = Math.min(buf.length, offset + charCount * 2);
  let out = '';
  for (let i = offset; i + 1 < end; i += 2) {
    const code = buf.readUInt16BE(i);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function decodePascalString(buf: Buffer, offset: number, padTo: number): { text: string; nextOffset: number } {
  if (offset >= buf.length) return { text: '', nextOffset: buf.length };
  const len = buf[offset];
  const strStart = offset + 1;
  const strEnd = Math.min(buf.length, strStart + len);
  const raw = buf.subarray(strStart, strEnd);
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    text = raw.toString('latin1');
  }
  const total = 1 + len;
  const padded = Math.ceil(total / padTo) * padTo;
  return { text, nextOffset: offset + Math.max(padTo, padded) };
}

/** 尽力从 TySh (Type Tool Object Setting) 描述符中提取 UTF-16BE 可读文本 */
function extractTypeToolText(buf: Buffer): string | undefined {
  // Photoshop 将图层文字保存在 Descriptor 的 "Txt " 字段里：
  // 4 字节 key "Txt " + 4 字节 type "TEXT" + 4 字节 charCount (uint32 BE) + UTF-16BE bytes
  const marker = Buffer.from('Txt TEXT', 'ascii');
  const idx = buf.indexOf(marker);
  if (idx >= 0 && idx + 12 <= buf.length) {
    const charCount = buf.readUInt32BE(idx + 8);
    if (charCount > 0 && charCount < 50_000 && idx + 12 + charCount * 2 <= buf.length) {
      const txt = readUtf16BEString(buf, idx + 12, charCount).replace(/\r\n|\r/g, '\n').trim();
      if (txt) return txt;
    }
  }
  return undefined;
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${esc}[^>]*>([^<]+)</${esc}>`, 'i');
  const m = xml.match(re);
  if (m?.[1]?.trim()) return m[1].trim();
  const attrRe = new RegExp(`${esc}="([^"]+)"`, 'i');
  const am = xml.match(attrRe);
  return am?.[1]?.trim() || undefined;
}

function parseXmpSummary(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const fields: Array<[string, string]> = [
    ['creatorTool', 'xmp:CreatorTool'],
    ['createDate', 'xmp:CreateDate'],
    ['modifyDate', 'xmp:ModifyDate'],
    ['metadataDate', 'xmp:MetadataDate'],
    ['format', 'dc:format'],
    ['colorMode', 'photoshop:ColorMode'],
    ['iccProfile', 'photoshop:ICCProfile'],
    ['documentID', 'xmpMM:DocumentID'],
    ['instanceID', 'xmpMM:InstanceID'],
    ['width', 'tiff:ImageWidth'],
    ['height', 'tiff:ImageLength'],
    ['orientation', 'tiff:Orientation'],
  ];
  for (const [key, tag] of fields) {
    const val = extractXmlTag(xml, tag);
    if (val) out[key] = val;
  }
  return out;
}

// ── PSD Parser (Metadata & Layer Tree) ───────────────────────────────────────

export async function parsePsdFile(filePath: string): Promise<ParsedPsd> {
  const st = await stat(filePath).catch(() => null);
  if (!st?.isFile()) throw new Error(`PSD 文件不存在：${filePath}`);
  if (st.size === 0) throw new Error(`PSD 文件为空（0 字节）：${filePath}`);
  if (st.size < 26) throw new Error(`文件过小（${st.size} 字节），不是有效的 PSD/PSB 文件：${filePath}`);
  if (st.size > MAX_PSD_BYTES) {
    throw new Error(`PSD 文件超过 512MB 上限（${(st.size / 1024 / 1024).toFixed(1)}MB）`);
  }

  const fh = await open(filePath, 'r');
  try {
    // 1. Header (26 bytes)
    const hdrBuf = await readAt(fh, 0, 26);
    const sig = hdrBuf.toString('ascii', 0, 4);
    if (sig !== '8BPS') {
      throw new Error(`不是有效的 PSD/PSB 文件（魔数应为 8BPS，实际为 ${JSON.stringify(sig)}）`);
    }
    const version = hdrBuf.readUInt16BE(4);
    if (version !== 1 && version !== 2) {
      throw new Error(`不支持的 PSD 版本号：${version}（仅支持 PSD v1 / PSB v2）`);
    }
    const channels = hdrBuf.readUInt16BE(12);
    const height = hdrBuf.readUInt32BE(14);
    const width = hdrBuf.readUInt32BE(18);
    const depth = hdrBuf.readUInt16BE(22);
    const colorMode = hdrBuf.readUInt16BE(24);
    const header: PsdHeader = {
      version: version as 1 | 2,
      format: version === 2 ? 'PSB' : 'PSD',
      channels,
      width,
      height,
      depth,
      colorMode,
      colorModeName: COLOR_MODE_NAMES[colorMode] ?? `Unknown(${colorMode})`,
    };
    const isPsb = version === 2;
    let cursor = 26;

    // 2. Color Mode Data
    const cmLenBuf = await readAt(fh, cursor, 4);
    if (cmLenBuf.length < 4) throw new Error('PSD 文件在 Color Mode Data 段提前结束');
    const colorModeDataLength = cmLenBuf.readUInt32BE(0);
    const colorModeDataOffset = cursor + 4;
    let indexedPalette: Uint8Array | undefined;
    if (colorMode === 2 && colorModeDataLength >= 768) {
      indexedPalette = new Uint8Array(await readAt(fh, colorModeDataOffset, 768));
    }
    cursor = colorModeDataOffset + colorModeDataLength;

    // 3. Image Resources
    const metadata: PsdMetadata = {
      xmpSummary: {},
      alphaChannelNames: [],
      hasIccProfile: false,
      iccProfileBytes: 0,
      hasThumbnail: false,
      thumbnailBytes: 0,
      guideCount: 0,
      hasExif: false,
      hasIptc: false,
      resourceIds: [],
    };
    const irLenBuf = await readAt(fh, cursor, 4);
    if (irLenBuf.length < 4) throw new Error('PSD 文件在 Image Resources 段提前结束');
    const irLen = irLenBuf.readUInt32BE(0);
    const irStart = cursor + 4;
    const irEnd = Math.min(st.size, irStart + irLen);
    // 元数据段通常不大（几十 KB ~ 几 MB）；限制最大一次性读取避免恶意大块 OOM
    if (irLen > 0 && irLen <= 32 * 1024 * 1024) {
      const irBuf = await readAt(fh, irStart, irLen);
      let p = 0;
      while (p + 12 <= irBuf.length) {
        const resSig = irBuf.toString('ascii', p, p + 4);
        if (resSig !== '8BIM' && resSig !== 'MeSa' && resSig !== 'AgHg') break;
        const resId = irBuf.readUInt16BE(p + 4);
        const { nextOffset: afterName } = decodePascalString(irBuf, p + 6, 2);
        if (afterName + 4 > irBuf.length) break;
        const dataLen = irBuf.readUInt32BE(afterName);
        const dataStart = afterName + 4;
        const dataEnd = Math.min(irBuf.length, dataStart + dataLen);
        const data = irBuf.subarray(dataStart, dataEnd);
        metadata.resourceIds.push(resId);

        if (resId === 1005 && data.length >= 16) {
          metadata.resolution = {
            hRes: data.readUInt32BE(0) / 65536,
            hResUnit: RESOLUTION_UNITS[data.readUInt16BE(4)] ?? `unit(${data.readUInt16BE(4)})`,
            widthUnit: data.readUInt16BE(6),
            vRes: data.readUInt32BE(8) / 65536,
            vResUnit: RESOLUTION_UNITS[data.readUInt16BE(12)] ?? `unit(${data.readUInt16BE(12)})`,
            heightUnit: data.readUInt16BE(14),
          };
        } else if (resId === 1006 && data.length > 0) {
          let ap = 0;
          while (ap < data.length) {
            const nameLen = data[ap++];
            if (nameLen === 0 || ap + nameLen > data.length) break;
            metadata.alphaChannelNames.push(data.subarray(ap, ap + nameLen).toString('utf-8'));
            ap += nameLen;
          }
        } else if (resId === 1028) {
          metadata.hasIptc = true;
        } else if (resId === 1032 && data.length >= 16) {
          metadata.guideCount = data.readUInt32BE(12);
        } else if (resId === 1036) {
          metadata.hasThumbnail = true;
          metadata.thumbnailBytes = data.length;
        } else if (resId === 1039) {
          metadata.hasIccProfile = true;
          metadata.iccProfileBytes = data.length;
        } else if (resId === 1057 && data.length >= 17) {
          const ver = data.readUInt32BE(0);
          const hasRealMerged = data[4] !== 0;
          const writerCharLen = data.readUInt32BE(5);
          const writerName = readUtf16BEString(data, 9, writerCharLen);
          const afterWriter = 9 + writerCharLen * 2;
          let readerName = '';
          let fileVersion = 0;
          if (afterWriter + 4 <= data.length) {
            const readerCharLen = data.readUInt32BE(afterWriter);
            readerName = readUtf16BEString(data, afterWriter + 4, readerCharLen);
            const fvPos = afterWriter + 4 + readerCharLen * 2;
            if (fvPos + 4 <= data.length) fileVersion = data.readUInt32BE(fvPos);
          }
          metadata.versionInfo = { version: ver, hasRealMergedData: hasRealMerged, writerName, readerName, fileVersion };
        } else if (resId === 1058 || resId === 1059) {
          metadata.hasExif = true;
        } else if (resId === 1060 && data.length > 0) {
          const xml = data.toString('utf-8');
          metadata.xmpRaw = xml;
          metadata.xmpSummary = parseXmpSummary(xml);
        }

        // 资源块数据按 2 字节对齐
        p = dataStart + dataLen + (dataLen % 2);
      }
    }
    cursor = irEnd;

    // 4. Layer and Mask Information
    let hasAlphaInMerged = false;
    const rawRecords: PsdLayerRecord[] = [];

    const lmLenSize = isPsb ? 8 : 4;
    const lmLenBuf = await readAt(fh, cursor, lmLenSize);
    if (lmLenBuf.length === lmLenSize) {
      const lmLen = isPsb ? readUInt64Number(lmLenBuf, 0) : lmLenBuf.readUInt32BE(0);
      const lmStart = cursor + lmLenSize;
      const lmEnd = Math.min(st.size, lmStart + lmLen);

      if (lmLen > 0) {
        const liLenBuf = await readAt(fh, lmStart, lmLenSize);
        const liLen = isPsb ? readUInt64Number(liLenBuf, 0) : liLenBuf.readUInt32BE(0);
        let lp = lmStart + lmLenSize;

        if (liLen > 0 && lp + 2 <= lmEnd) {
          const cntBuf = await readAt(fh, lp, 2);
          const signedCount = cntBuf.readInt16BE(0);
          if (signedCount < 0) hasAlphaInMerged = true;
          const layerCount = Math.abs(signedCount);
          lp += 2;

          // 读取图层记录元数据（不读像素数据）
          const chLenSize = isPsb ? 8 : 4;
          for (let i = 0; i < layerCount && lp + 18 <= lmEnd; i++) {
            const fixed = await readAt(fh, lp, 18);
            const top = fixed.readInt32BE(0);
            const left = fixed.readInt32BE(4);
            const bottom = fixed.readInt32BE(8);
            const right = fixed.readInt32BE(12);
            const chCount = fixed.readUInt16BE(16);
            lp += 18;

            const chTableBytes = chCount * (2 + chLenSize);
            const chTable = await readAt(fh, lp, chTableBytes);
            if (chTable.length < chTableBytes) break;
            const channelsArr: PsdChannelInfo[] = [];
            let totalChannelBytes = 0;
            for (let c = 0; c < chCount; c++) {
              const base = c * (2 + chLenSize);
              const chId = chTable.readInt16BE(base);
              const chLen = isPsb ? readUInt64Number(chTable, base + 2) : chTable.readUInt32BE(base + 2);
              channelsArr.push({ id: chId, dataLength: chLen, dataOffset: 0 });
              totalChannelBytes += chLen;
            }
            lp += chTableBytes;

            const tail = await readAt(fh, lp, 16);
            if (tail.length < 16) break;
            const bmKey = tail.toString('ascii', 4, 8);
            const opacity = tail[8];
            const clipping = tail[9] !== 0;
            const flags = tail[10];
            // flags bit 1 (0x02) = hidden/invisible; bit 0 (0x01) = transparency protected
            const transparencyProtected = (flags & 0x01) !== 0;
            const visible = (flags & 0x02) === 0;
            const extraLen = tail.readUInt32BE(12);
            lp += 16;

            let name = `Layer ${i + 1}`;
            let layerId: number | undefined;
            let sectionDivider: number | undefined;
            let hasMask = false;
            let hasVectorMask = false;
            let hasEffects = false;
            let fillOpacity: number | undefined;
            let textContent: string | undefined;
            let isAdjustment = false;
            let isSolid = false;

            if (extraLen > 0 && extraLen <= 16 * 1024 * 1024) {
              const extraBuf = await readAt(fh, lp, extraLen);
              let ep = 0;
              // Layer mask data
              if (ep + 4 <= extraBuf.length) {
                const maskLen = extraBuf.readUInt32BE(ep);
                if (maskLen > 0) hasMask = true;
                ep += 4 + maskLen;
              }
              // Layer blending ranges
              if (ep + 4 <= extraBuf.length) {
                const blendRangeLen = extraBuf.readUInt32BE(ep);
                ep += 4 + blendRangeLen;
              }
              // Layer name (Pascal string padded to 4 bytes)
              if (ep < extraBuf.length) {
                const pascal = decodePascalString(extraBuf, ep, 4);
                if (pascal.text) name = pascal.text;
                ep = pascal.nextOffset;
              }
              // Additional Layer Information blocks
              while (ep + 12 <= extraBuf.length) {
                const aSig = extraBuf.toString('ascii', ep, ep + 4);
                if (aSig !== '8BIM' && aSig !== '8B64') break;
                const aKey = extraBuf.toString('ascii', ep + 4, ep + 8);
                const useLongLen = aSig === '8B64' || (isPsb && PSB_LONG_KEYS.has(aKey));
                const lenSize = useLongLen ? 8 : 4;
                if (ep + 8 + lenSize > extraBuf.length) break;
                const aLen = useLongLen ? readUInt64Number(extraBuf, ep + 8) : extraBuf.readUInt32BE(ep + 8);
                const aStart = ep + 8 + lenSize;
                const aEnd = Math.min(extraBuf.length, aStart + aLen);
                const aData = extraBuf.subarray(aStart, aEnd);

                if (aKey === 'luni' && aData.length >= 4) {
                  const charCount = aData.readUInt32BE(0);
                  const uni = readUtf16BEString(aData, 4, charCount);
                  if (uni) name = uni;
                } else if (aKey === 'lyid' && aData.length >= 4) {
                  layerId = aData.readUInt32BE(0);
                } else if ((aKey === 'lsct' || aKey === 'lsdk') && aData.length >= 4) {
                  sectionDivider = aData.readUInt32BE(0);
                } else if (aKey === 'iOpa' && aData.length >= 1) {
                  fillOpacity = aData[0];
                } else if (aKey === 'vmsk' || aKey === 'vsms') {
                  hasVectorMask = true;
                } else if (aKey === 'lfx2' || aKey === 'lrFX') {
                  hasEffects = true;
                } else if (aKey === 'TySh') {
                  textContent = extractTypeToolText(aData);
                } else if (aKey === 'SoCo') {
                  isSolid = true;
                } else if (ADJUSTMENT_KEYS.has(aKey)) {
                  isAdjustment = true;
                }

                // 附加块按 2 字节对齐（若为 4 字节对齐也兼容：若下一处非 8BIM/8B64 再补到 4）
                const pad2 = aStart + aLen + (aLen % 2);
                const pad4 = aStart + Math.ceil(aLen / 4) * 4;
                if (pad2 + 4 <= extraBuf.length) {
                  const peek = extraBuf.toString('ascii', pad2, pad2 + 4);
                  ep = (peek === '8BIM' || peek === '8B64') ? pad2 : pad4;
                } else {
                  ep = pad2;
                }
              }
            }
            lp += extraLen;

            let type: PsdLayerType = 'pixel';
            if (sectionDivider === 1 || sectionDivider === 2) type = 'group';
            else if (textContent !== undefined) type = 'text';
            else if (isAdjustment) type = 'adjustment';
            else if (isSolid) type = 'solid';
            else if (hasVectorMask) type = 'shape';

            rawRecords.push({
              index: 0,
              rawIndex: i,
              layerId,
              name,
              path: name,
              depth: 0,
              type,
              sectionDivider,
              top,
              left,
              bottom,
              right,
              width: Math.max(0, right - left),
              height: Math.max(0, bottom - top),
              opacity,
              fillOpacity,
              blendModeKey: bmKey,
              blendMode: BLEND_MODE_NAMES[bmKey] ?? bmKey.trim(),
              visible,
              clipping,
              transparencyProtected,
              hasMask,
              hasVectorMask,
              hasEffects,
              textContent,
              channels: channelsArr,
              totalChannelBytes,
            });
          }

          // 按顺序记录每个图层每个通道的文件偏移（不读取像素数据）
          let chCursor = lp;
          for (const rec of rawRecords) {
            for (const ch of rec.channels) {
              ch.dataOffset = chCursor;
              chCursor += ch.dataLength;
            }
          }
        }
      }
      cursor = lmEnd;
    }

    // 构建从上到下的图层树与路径
    const layers: PsdLayerRecord[] = [];
    const groupStack: string[] = [];
    for (let i = rawRecords.length - 1; i >= 0; i--) {
      const rec = rawRecords[i];
      if (rec.sectionDivider === 3) {
        groupStack.pop();
        continue;
      }
      rec.depth = groupStack.length;
      rec.path = groupStack.length ? `${groupStack.join('/')}/${rec.name}` : rec.name;
      rec.index = layers.length;
      layers.push(rec);
      if (rec.sectionDivider === 1 || rec.sectionDivider === 2) {
        groupStack.push(rec.name);
      }
    }

    const mergedImageOffset = cursor;
    const mergedImageLength = Math.max(0, st.size - mergedImageOffset);

    return {
      fileSize: st.size,
      header,
      colorModeDataOffset,
      colorModeDataLength,
      indexedPalette,
      metadata,
      hasAlphaInMerged,
      layers,
      rawLayerRecordCount: rawRecords.length,
      mergedImageOffset,
      mergedImageLength,
    };
  } finally {
    await fh.close();
  }
}

// ── Pixel Decoding (Raw / RLE PackBits / ZIP / ZIP+Prediction) ───────────────

function decodePackBitsRow(src: Buffer, srcOffset: number, srcLen: number, dst: Uint8Array, dstOffset: number, expectedBytes: number): void {
  let sp = srcOffset;
  const sEnd = Math.min(src.length, srcOffset + srcLen);
  let dp = dstOffset;
  const dEnd = dstOffset + expectedBytes;
  while (sp < sEnd && dp < dEnd) {
    const n = src.readInt8(sp++);
    if (n >= 0) {
      const count = n + 1;
      for (let i = 0; i < count && sp < sEnd && dp < dEnd; i++) dst[dp++] = src[sp++];
    } else if (n > -128) {
      const count = 1 - n;
      const val = sp < sEnd ? src[sp++] : 0;
      for (let i = 0; i < count && dp < dEnd; i++) dst[dp++] = val;
    }
    // n === -128: no-op
  }
}

function applyZipPrediction(buf: Uint8Array, width: number, height: number, bytesPerSample: number): void {
  const rowBytes = width * bytesPerSample;
  if (bytesPerSample === 1) {
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes;
      for (let x = 1; x < rowBytes && rowStart + x < buf.length; x++) {
        buf[rowStart + x] = (buf[rowStart + x] + buf[rowStart + x - 1]) & 0xff;
      }
    }
  } else if (bytesPerSample === 2) {
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowBytes;
      for (let x = 2; x + 1 < rowBytes && rowStart + x + 1 < buf.length; x += 2) {
        const prev = (buf[rowStart + x - 2] << 8) | buf[rowStart + x - 1];
        const cur = (buf[rowStart + x] << 8) | buf[rowStart + x + 1];
        const sum = (prev + cur) & 0xffff;
        buf[rowStart + x] = (sum >> 8) & 0xff;
        buf[rowStart + x + 1] = sum & 0xff;
      }
    }
  }
}

function decodeChannelPlane(
  compression: number,
  payload: Buffer,
  width: number,
  height: number,
  depth: number,
  isPsb: boolean,
): Uint8Array {
  const rowBytes = depth === 1 ? Math.ceil(width / 8) : width * Math.ceil(depth / 8);
  const totalBytes = rowBytes * height;
  const out = new Uint8Array(totalBytes);

  if (compression === 0) {
    const copyLen = Math.min(totalBytes, payload.length);
    out.set(payload.subarray(0, copyLen), 0);
    return out;
  }
  if (compression === 1) {
    const lenEntrySize = isPsb ? 4 : 2;
    const tableBytes = height * lenEntrySize;
    if (payload.length < tableBytes) return out;
    let dataPos = tableBytes;
    for (let y = 0; y < height; y++) {
      const rowLen = isPsb ? payload.readUInt32BE(y * 4) : payload.readUInt16BE(y * 2);
      decodePackBitsRow(payload, dataPos, rowLen, out, y * rowBytes, rowBytes);
      dataPos += rowLen;
    }
    return out;
  }
  if (compression === 2 || compression === 3) {
    const inflated = new Uint8Array(inflateSync(payload));
    const copyLen = Math.min(totalBytes, inflated.length);
    out.set(inflated.subarray(0, copyLen), 0);
    if (compression === 3) {
      applyZipPrediction(out, width, height, depth === 16 ? 2 : 1);
    }
    return out;
  }
  throw new Error(`不支持的 PSD 像素压缩格式：${compression}`);
}

function sampleToU8(plane: Uint8Array | undefined, pixelIdx: number, depth: number, defaultVal: number): number {
  if (!plane) return defaultVal;
  if (depth === 8) return plane[pixelIdx] ?? defaultVal;
  if (depth === 16) {
    const off = pixelIdx * 2;
    return off < plane.length ? plane[off] : defaultVal; // BE high byte
  }
  return defaultVal;
}

function planesToRgba(
  header: PsdHeader,
  width: number,
  height: number,
  channelMap: Map<number, Uint8Array>,
  indexedPalette?: Uint8Array,
): RgbaImage {
  const pixelCount = width * height;
  if (pixelCount > MAX_LAYER_PIXELS) {
    throw new Error(`图像像素数过大（${width}×${height}），超出安全渲染上限`);
  }
  const rgba = new Uint8Array(pixelCount * 4);
  const { colorMode, depth } = header;

  if (depth !== 1 && depth !== 8 && depth !== 16) {
    throw new Error(`暂不支持 ${depth}-bit 位深的 PSD 像素渲染（目前支持 1/8/16-bit）`);
  }

  if (colorMode === 3) {
    // RGB
    const r = channelMap.get(0);
    const g = channelMap.get(1);
    const b = channelMap.get(2);
    const a = channelMap.get(-1);
    for (let i = 0; i < pixelCount; i++) {
      const o = i * 4;
      rgba[o] = sampleToU8(r, i, depth, 0);
      rgba[o + 1] = sampleToU8(g, i, depth, 0);
      rgba[o + 2] = sampleToU8(b, i, depth, 0);
      rgba[o + 3] = sampleToU8(a, i, depth, 255);
    }
    return { width, height, data: rgba };
  }

  if (colorMode === 1) {
    // Grayscale
    const gray = channelMap.get(0);
    const a = channelMap.get(-1);
    for (let i = 0; i < pixelCount; i++) {
      const v = sampleToU8(gray, i, depth, 255);
      const o = i * 4;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = sampleToU8(a, i, depth, 255);
    }
    return { width, height, data: rgba };
  }

  if (colorMode === 4) {
    // CMYK (Adobe PSD stores inverted channels: 255 = 0% ink, 0 = 100% ink)
    const c = channelMap.get(0);
    const m = channelMap.get(1);
    const y = channelMap.get(2);
    const k = channelMap.get(3);
    const a = channelMap.get(-1);
    for (let i = 0; i < pixelCount; i++) {
      const cv = sampleToU8(c, i, depth, 255);
      const mv = sampleToU8(m, i, depth, 255);
      const yv = sampleToU8(y, i, depth, 255);
      const kv = sampleToU8(k, i, depth, 255);
      const o = i * 4;
      rgba[o] = Math.round((cv * kv) / 255);
      rgba[o + 1] = Math.round((mv * kv) / 255);
      rgba[o + 2] = Math.round((yv * kv) / 255);
      rgba[o + 3] = sampleToU8(a, i, depth, 255);
    }
    return { width, height, data: rgba };
  }

  if (colorMode === 2 && indexedPalette && indexedPalette.length >= 768) {
    // Indexed color (palette layout: 256 R, 256 G, 256 B)
    const idxPlane = channelMap.get(0);
    const a = channelMap.get(-1);
    for (let i = 0; i < pixelCount; i++) {
      const idx = idxPlane?.[i] ?? 0;
      const o = i * 4;
      rgba[o] = indexedPalette[idx] ?? 0;
      rgba[o + 1] = indexedPalette[256 + idx] ?? 0;
      rgba[o + 2] = indexedPalette[512 + idx] ?? 0;
      rgba[o + 3] = sampleToU8(a, i, 8, 255);
    }
    return { width, height, data: rgba };
  }

  if (colorMode === 0 && depth === 1) {
    // 1-bit Bitmap: 0=white, 1=black
    const bits = channelMap.get(0);
    const rowBytes = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = bits?.[y * rowBytes + (x >> 3)] ?? 0;
        const isBlack = (byte & (0x80 >> (x & 7))) !== 0;
        const v = isBlack ? 0 : 255;
        const o = (y * width + x) * 4;
        rgba[o] = v;
        rgba[o + 1] = v;
        rgba[o + 2] = v;
        rgba[o + 3] = 255;
      }
    }
    return { width, height, data: rgba };
  }

  throw new Error(`暂不支持 ${header.colorModeName} (${depth}-bit) 颜色模式的像素渲染；元数据与图层结构仍可用 psd_inspect / psd_metadata 查看`);
}

async function decodeMergedImage(filePath: string, psd: ParsedPsd): Promise<RgbaImage> {
  if (psd.mergedImageLength < 2) {
    throw new Error('该 PSD 文件不包含可用的合成预览图数据');
  }
  const { width, height, channels, depth, colorMode, version } = psd.header;
  if (width <= 0 || height <= 0) throw new Error('PSD 画布尺寸无效');
  if (width * height > MAX_LAYER_PIXELS) {
    throw new Error(`PSD 画布过大（${width}×${height}），超出安全渲染上限`);
  }

  const fh = await open(filePath, 'r');
  try {
    const raw = await readAt(fh, psd.mergedImageOffset, psd.mergedImageLength);
    const compression = raw.readUInt16BE(0);
    const payload = raw.subarray(2);
    const isPsb = version === 2;
    const rowBytes = depth === 1 ? Math.ceil(width / 8) : width * Math.ceil(depth / 8);
    const planeBytes = rowBytes * height;
    const channelMap = new Map<number, Uint8Array>();

    const colorChannelCount = colorMode === 4 ? 4 : (colorMode === 0 || colorMode === 1 || colorMode === 2 ? 1 : 3);
    const alphaIdx = colorChannelCount < channels && psd.hasAlphaInMerged ? colorChannelCount : -1;

    if (compression === 0) {
      for (let c = 0; c < Math.min(channels, colorChannelCount + (alphaIdx >= 0 ? 1 : 0)); c++) {
        const start = c * planeBytes;
        const plane = new Uint8Array(planeBytes);
        if (start < payload.length) {
          plane.set(payload.subarray(start, Math.min(payload.length, start + planeBytes)), 0);
        }
        channelMap.set(c === alphaIdx ? -1 : c, plane);
      }
    } else if (compression === 1) {
      const lenEntrySize = isPsb ? 4 : 2;
      const totalRows = channels * height;
      const tableBytes = totalRows * lenEntrySize;
      if (payload.length < tableBytes) throw new Error('合成图 RLE 行表数据损坏');
      let dataPos = tableBytes;
      for (let c = 0; c < channels; c++) {
        const shouldKeep = c < colorChannelCount || c === alphaIdx;
        const plane = shouldKeep ? new Uint8Array(planeBytes) : null;
        for (let y = 0; y < height; y++) {
          const rowIdx = c * height + y;
          const rowLen = isPsb ? payload.readUInt32BE(rowIdx * 4) : payload.readUInt16BE(rowIdx * 2);
          if (plane) {
            decodePackBitsRow(payload, dataPos, rowLen, plane, y * rowBytes, rowBytes);
          }
          dataPos += rowLen;
        }
        if (plane) channelMap.set(c === alphaIdx ? -1 : c, plane);
      }
    } else if (compression === 2 || compression === 3) {
      const all = new Uint8Array(inflateSync(payload));
      for (let c = 0; c < Math.min(channels, colorChannelCount + (alphaIdx >= 0 ? 1 : 0)); c++) {
        const start = c * planeBytes;
        const plane = new Uint8Array(planeBytes);
        if (start < all.length) {
          plane.set(all.subarray(start, Math.min(all.length, start + planeBytes)), 0);
        }
        if (compression === 3) applyZipPrediction(plane, width, height, depth === 16 ? 2 : 1);
        channelMap.set(c === alphaIdx ? -1 : c, plane);
      }
    } else {
      throw new Error(`不支持的合成图压缩格式：${compression}`);
    }

    return planesToRgba(psd.header, width, height, channelMap, psd.indexedPalette);
  } finally {
    await fh.close();
  }
}

async function decodeLayerImage(
  filePath: string,
  psd: ParsedPsd,
  layer: PsdLayerRecord,
  onCanvas = false,
): Promise<RgbaImage> {
  if (layer.width <= 0 || layer.height <= 0) {
    throw new Error(`图层 "${layer.name}" 没有像素区域（尺寸 ${layer.width}×${layer.height}）`);
  }
  const isPsb = psd.header.version === 2;
  const fh = await open(filePath, 'r');
  try {
    const channelMap = new Map<number, Uint8Array>();
    for (const ch of layer.channels) {
      // 只解码色彩通道与图层透明度 (-1)；跳过蒙版等附加通道以提速省内存
      if (ch.id < -1 || ch.id > 3) continue;
      if (ch.dataLength < 2) continue;
      const buf = await readAt(fh, ch.dataOffset, ch.dataLength);
      if (buf.length < 2) continue;
      const comp = buf.readUInt16BE(0);
      const plane = decodeChannelPlane(comp, buf.subarray(2), layer.width, layer.height, psd.header.depth, isPsb);
      channelMap.set(ch.id, plane);
    }
    const img = planesToRgba(psd.header, layer.width, layer.height, channelMap, psd.indexedPalette);

    // 若图层本身不透明度 < 100%，乘到 alpha 上（单图导出/预览保持所见即所得）
    if (layer.opacity < 255) {
      const factor = layer.opacity / 255;
      for (let i = 3; i < img.data.length; i += 4) {
        img.data[i] = Math.round(img.data[i] * factor);
      }
    }

    if (!onCanvas) return img;

    // 铺回完整画布尺寸
    const cw = psd.header.width;
    const ch = psd.header.height;
    if (cw * ch > MAX_LAYER_PIXELS) {
      throw new Error(`画布尺寸过大（${cw}×${ch}），请关闭 canvas=true 改为裁切导出`);
    }
    const canvas = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < img.height; y++) {
      const dy = layer.top + y;
      if (dy < 0 || dy >= ch) continue;
      for (let x = 0; x < img.width; x++) {
        const dx = layer.left + x;
        if (dx < 0 || dx >= cw) continue;
        const srcO = (y * img.width + x) * 4;
        const dstO = (dy * cw + dx) * 4;
        canvas[dstO] = img.data[srcO];
        canvas[dstO + 1] = img.data[srcO + 1];
        canvas[dstO + 2] = img.data[srcO + 2];
        canvas[dstO + 3] = img.data[srcO + 3];
      }
    }
    return { width: cw, height: ch, data: canvas };
  } finally {
    await fh.close();
  }
}

// ── PNG Encoding & Preview Compositing ───────────────────────────────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

export function encodeRgbaToPng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (1 + stride);
    raw[rowOut] = 0; // filter: None
    raw.set(data.subarray(y * stride, (y + 1) * stride), rowOut + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function resizeBilinear(img: RgbaImage, targetW: number, targetH: number): RgbaImage {
  if (img.width === targetW && img.height === targetH) return img;
  const out = new Uint8Array(targetW * targetH * 4);
  const xRatio = img.width / targetW;
  const yRatio = img.height / targetH;
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(img.height - 1, y * yRatio);
    const y0 = Math.floor(sy);
    const y1 = Math.min(img.height - 1, y0 + 1);
    const dy = sy - y0;
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(img.width - 1, x * xRatio);
      const x0 = Math.floor(sx);
      const x1 = Math.min(img.width - 1, x0 + 1);
      const dx = sx - x0;
      const o = (y * targetW + x) * 4;
      const i00 = (y0 * img.width + x0) * 4;
      const i10 = (y0 * img.width + x1) * 4;
      const i01 = (y1 * img.width + x0) * 4;
      const i11 = (y1 * img.width + x1) * 4;
      for (let c = 0; c < 4; c++) {
        const top = img.data[i00 + c] * (1 - dx) + img.data[i10 + c] * dx;
        const bot = img.data[i01 + c] * (1 - dx) + img.data[i11 + c] * dx;
        out[o + c] = Math.round(top * (1 - dy) + bot * dy);
      }
    }
  }
  return { width: targetW, height: targetH, data: out };
}

function scaleToFit(img: RgbaImage, maxDim: number): RgbaImage {
  const longest = Math.max(img.width, img.height);
  if (longest <= maxDim) return img;
  const scale = maxDim / longest;
  return resizeBilinear(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
}

function applyCheckerboard(img: RgbaImage, cellSize = 12): RgbaImage {
  const out = new Uint8Array(img.width * img.height * 4);
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 4;
      const a = img.data[o + 3] / 255;
      const checker = (((x / cellSize) | 0) + ((y / cellSize) | 0)) % 2 === 0 ? 235 : 204;
      out[o] = Math.round(img.data[o] * a + checker * (1 - a));
      out[o + 1] = Math.round(img.data[o + 1] * a + checker * (1 - a));
      out[o + 2] = Math.round(img.data[o + 2] * a + checker * (1 - a));
      out[o + 3] = 255;
    }
  }
  return { width: img.width, height: img.height, data: out };
}

function buildContactSheet(tiles: Array<{ img: RgbaImage }>, checker: boolean): RgbaImage {
  const count = tiles.length;
  const cols = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
  const rows = Math.ceil(count / cols);
  const cellW = 240;
  const cellH = 240;
  const pad = 16;
  const width = cols * cellW + (cols + 1) * pad;
  const height = rows * cellH + (rows + 1) * pad;
  const data = new Uint8Array(width * height * 4);
  // 背景填充浅灰
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = 245;
    data[o + 1] = 246;
    data[o + 2] = 248;
    data[o + 3] = 255;
  }

  for (let idx = 0; idx < count; idx++) {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x0 = pad + col * (cellW + pad);
    const y0 = pad + row * (cellH + pad);

    // 格子边框与棋盘格底纹
    for (let dy = 0; dy < cellH; dy++) {
      for (let dx = 0; dx < cellW; dx++) {
        const isBorder = dx === 0 || dy === 0 || dx === cellW - 1 || dy === cellH - 1;
        const o = ((y0 + dy) * width + (x0 + dx)) * 4;
        if (isBorder) {
          data[o] = 180; data[o + 1] = 186; data[o + 2] = 196; data[o + 3] = 255;
        } else if (checker) {
          const c = (((dx / 10) | 0) + ((dy / 10) | 0)) % 2 === 0 ? 255 : 228;
          data[o] = c; data[o + 1] = c; data[o + 2] = c; data[o + 3] = 255;
        } else {
          data[o] = 255; data[o + 1] = 255; data[o + 2] = 255; data[o + 3] = 255;
        }
      }
    }

    const fit = scaleToFit(tiles[idx].img, cellW - 12);
    const ox = x0 + Math.floor((cellW - fit.width) / 2);
    const oy = y0 + Math.floor((cellH - fit.height) / 2);
    for (let y = 0; y < fit.height; y++) {
      for (let x = 0; x < fit.width; x++) {
        const srcO = (y * fit.width + x) * 4;
        const dstO = ((oy + y) * width + (ox + x)) * 4;
        const a = fit.data[srcO + 3] / 255;
        data[dstO] = Math.round(fit.data[srcO] * a + data[dstO] * (1 - a));
        data[dstO + 1] = Math.round(fit.data[srcO + 1] * a + data[dstO + 1] * (1 - a));
        data[dstO + 2] = Math.round(fit.data[srcO + 2] * a + data[dstO + 2] * (1 - a));
        data[dstO + 3] = 255;
      }
    }
  }
  return { width, height, data };
}

// ── Layer Lookup & Formatting Helpers ────────────────────────────────────────

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').replace(/^_+|_+$/g, '');
  return (cleaned || 'layer').slice(0, 80);
}

function resolveSingleLayer(psd: ParsedPsd, args: Record<string, unknown>): PsdLayerRecord {
  if (args.layer_index !== undefined && args.layer_index !== null) {
    const idx = Number(args.layer_index);
    const hit = psd.layers.find((l) => l.index === idx);
    if (!hit) throw new Error(`未找到 layer_index=${idx} 的图层（有效范围 0..${Math.max(0, psd.layers.length - 1)}）`);
    return hit;
  }
  if (args.layer_id !== undefined && args.layer_id !== null) {
    const lid = Number(args.layer_id);
    const hit = psd.layers.find((l) => l.layerId === lid);
    if (!hit) throw new Error(`未找到 layer_id=${lid} 的图层`);
    return hit;
  }
  if (typeof args.layer_name === 'string' && args.layer_name.trim()) {
    const q = args.layer_name.trim().toLowerCase();
    const exact = psd.layers.filter((l) => l.name.toLowerCase() === q || l.path.toLowerCase() === q);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      throw new Error(`图层名 "${args.layer_name}" 匹配到多个同名图层，请改用 layer_index 或 layer_id：${exact.slice(0, 5).map((l) => `[${l.index}] ${l.path}`).join(', ')}`);
    }
    const partial = psd.layers.filter((l) => l.name.toLowerCase().includes(q) || l.path.toLowerCase().includes(q));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`图层关键字 "${args.layer_name}" 匹配到 ${partial.length} 个图层，请改用 layer_index 或更精确的名称：${partial.slice(0, 5).map((l) => `[${l.index}] ${l.path}`).join(', ')}`);
    }
    throw new Error(`未找到名称包含 "${args.layer_name}" 的图层，请先调用 psd_inspect 查看图层清单`);
  }
  throw new Error('请指定 layer_index、layer_id 或 layer_name');
}

function formatLayerLine(l: PsdLayerRecord): string {
  const indent = '  '.repeat(l.depth);
  const vis = l.visible ? '👁' : '🚫';
  const idPart = l.layerId !== undefined ? ` id=${l.layerId}` : '';
  const typeTag = l.type === 'group' ? 'group' : l.type;
  const geom = l.type === 'group' ? '' : ` ${l.width}×${l.height} @(${l.left},${l.top})`;
  const op = Math.round((l.opacity / 255) * 100);
  const flags: string[] = [];
  if (l.clipping) flags.push('clip');
  if (l.hasMask) flags.push('mask');
  if (l.hasVectorMask) flags.push('vec');
  if (l.hasEffects) flags.push('fx');
  const flagStr = flags.length ? ` [${flags.join(',')}]` : '';
  const txtStr = l.textContent ? ` text=${JSON.stringify(l.textContent.slice(0, 80))}` : '';
  return `${indent}[${l.index}] ${vis} (${typeTag}${idPart}) ${l.name}${geom} ${op}% ${l.blendMode}${flagStr}${txtStr}`;
}

async function assertNoOverwrite(targetPath: string, overwrite: boolean): Promise<void> {
  if (overwrite) return;
  const existing = await stat(targetPath).catch(() => null);
  if (existing) {
    throw new Error(`目标文件已存在（未覆盖）：${targetPath}；如需覆盖请传 overwrite=true`);
  }
}

// ── Tool Implementations ─────────────────────────────────────────────────────

export async function psdInspect(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const abs = await resolveToolPath(String(args.path), workspace);
  const psd = await parsePsdFile(abs);
  const includeHidden = args.include_hidden !== false;
  const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim().toLowerCase() : '';
  const maxLayers = Math.min(1000, Math.max(1, Math.floor(Number(args.max_layers) || 300)));

  const matched = psd.layers.filter((l) => {
    if (!includeHidden && !l.visible) return false;
    if (!filter) return true;
    return l.name.toLowerCase().includes(filter)
      || l.path.toLowerCase().includes(filter)
      || (l.textContent?.toLowerCase().includes(filter) ?? false);
  });

  const shown = matched.slice(0, maxLayers);
  const dpi = psd.metadata.resolution
    ? `${Number(psd.metadata.resolution.hRes.toFixed(2))}×${Number(psd.metadata.resolution.vRes.toFixed(2))} ${psd.metadata.resolution.hResUnit}`
    : '未记录';
  const groupCount = psd.layers.filter((l) => l.type === 'group').length;
  const textCount = psd.layers.filter((l) => l.type === 'text').length;
  const hiddenCount = psd.layers.filter((l) => !l.visible).length;

  const lines = [
    `文件: ${path.basename(abs)} (${psd.header.format}, ${formatBytes(psd.fileSize)})`,
    `画布: ${psd.header.width}×${psd.header.height}px | ${psd.header.colorModeName} ${psd.header.depth}-bit | ${psd.header.channels} 通道 | 分辨率: ${dpi}`,
    `图层: 共 ${psd.layers.length} 项（分组 ${groupCount} · 文字 ${textCount} · 隐藏 ${hiddenCount}）| 合成预览图: ${psd.mergedImageLength > 2 ? '有' : '无'}`,
    ...(psd.metadata.versionInfo?.writerName ? [`创建软件: ${psd.metadata.versionInfo.writerName}`] : []),
    '',
    `图层树（自顶向下，[index] 可直接用于 psd_preview / psd_extract_layer）${filter ? ` · 过滤="${filter}"` : ''}:`,
    ...(shown.length ? shown.map(formatLayerLine) : ['（无匹配图层）']),
  ];
  if (matched.length > shown.length) {
    lines.push(`…[共 ${matched.length} 项，已显示前 ${shown.length} 项，可加大 max_layers 或使用 filter]`);
  }
  return spillLargeOutput(lines.join('\n'), { toolName: 'psd_inspect', maxChars: 32_000 });
}

export async function psdMetadata(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const abs = await resolveToolPath(String(args.path), workspace);
  const psd = await parsePsdFile(abs);
  const m = psd.metadata;
  const includeXmpRaw = args.include_xmp_raw === true;

  const textLayers = psd.layers.filter((l) => l.textContent);
  const out: string[] = [
    `文件: ${path.basename(abs)}`,
    `路径: ${abs}`,
    `大小: ${formatBytes(psd.fileSize)} (${psd.fileSize} 字节)`,
    `格式: ${psd.header.format} (version ${psd.header.version})`,
    `画布: ${psd.header.width}×${psd.header.height} px`,
    `颜色模式: ${psd.header.colorModeName} (code=${psd.header.colorMode})`,
    `位深: ${psd.header.depth}-bit/通道`,
    `通道数: ${psd.header.channels}${psd.hasAlphaInMerged ? '（合成图含透明 Alpha 通道）' : ''}`,
    `图层总数: ${psd.layers.length}（原始记录 ${psd.rawLayerRecordCount}）`,
    `合成图段: ${psd.mergedImageLength > 2 ? `${formatBytes(psd.mergedImageLength)} @ offset ${psd.mergedImageOffset}` : '无'}`,
  ];

  if (m.resolution) {
    out.push(`分辨率: ${Number(m.resolution.hRes.toFixed(2))} × ${Number(m.resolution.vRes.toFixed(2))} ${m.resolution.hResUnit}`);
  }
  if (m.versionInfo) {
    out.push(`写入软件: ${m.versionInfo.writerName || '未知'}`);
    out.push(`兼容读取器: ${m.versionInfo.readerName || '未知'}`);
    out.push(`真实合成数据: ${m.versionInfo.hasRealMergedData ? '是' : '否'}`);
  }
  out.push(`ICC 配置文件: ${m.hasIccProfile ? `有 (${formatBytes(m.iccProfileBytes)})` : '无'}`);
  out.push(`内嵌缩略图: ${m.hasThumbnail ? `有 (${formatBytes(m.thumbnailBytes)})` : '无'}`);
  out.push(`参考线数量: ${m.guideCount}`);
  out.push(`EXIF: ${m.hasExif ? '有' : '无'} | IPTC: ${m.hasIptc ? '有' : '无'}`);
  if (m.alphaChannelNames.length) {
    out.push(`Alpha 通道名: ${m.alphaChannelNames.join(', ')}`);
  }
  if (Object.keys(m.xmpSummary).length) {
    out.push('', 'XMP 摘要:');
    for (const [k, v] of Object.entries(m.xmpSummary)) {
      out.push(`  ${k}: ${v}`);
    }
  }
  if (textLayers.length) {
    out.push('', `文字图层内容（${textLayers.length} 层）:`);
    for (const l of textLayers.slice(0, 100)) {
      out.push(`  [${l.index}] ${l.name}: ${JSON.stringify(l.textContent)}`);
    }
    if (textLayers.length > 100) out.push(`  …（其余 ${textLayers.length - 100} 层已省略）`);
  }
  if (includeXmpRaw && m.xmpRaw) {
    const truncated = m.xmpRaw.length > 16_000 ? m.xmpRaw.slice(0, 16_000) + '\n…[XMP 已截断]' : m.xmpRaw;
    out.push('', 'XMP 原文:', truncated);
  }
  return spillLargeOutput(out.join('\n'), { toolName: 'psd_metadata', maxChars: 32_000 });
}

export async function psdPreview(
  args: Record<string, unknown>,
  toolCallId: string,
  ctx: {
    workspace?: string | null;
    gateway?: { baseUrl: string; apiKey: string; model: string };
    signal?: AbortSignal;
    emit?: (event: { type: 'tool_progress'; id: string; name: string; progress: { current: number; total: number; label: string } }) => void;
  },
): Promise<ToolResult | string> {
  const abs = await resolveToolPath(String(args.path), ctx.workspace);
  const psd = await parsePsdFile(abs);
  const mode = String(args.mode || 'merged').trim();
  if (mode !== 'merged' && mode !== 'layer' && mode !== 'sheet') {
    throw new Error(`不支持的 preview mode: ${mode}（可选：merged / layer / sheet）`);
  }
  const checker = args.checkerboard !== false;
  const maxDim = Math.min(MAX_PREVIEW_DIM, Math.max(128, Math.floor(Number(args.max_size) || DEFAULT_PREVIEW_DIM)));

  let previewImg: RgbaImage;
  let receiptHeader: string;
  let label: string;

  if (mode === 'merged') {
    const raw = await decodeMergedImage(abs, psd);
    const scaled = scaleToFit(raw, maxDim);
    previewImg = checker ? applyCheckerboard(scaled) : scaled;
    label = `psd_preview: ${path.basename(abs)} (merged)`;
    receiptHeader = `已生成 PSD 合成预览图：${path.basename(abs)}（原尺寸 ${raw.width}×${raw.height}，预览 ${previewImg.width}×${previewImg.height}，${psd.header.colorModeName} ${psd.header.depth}-bit）。`;
  } else if (mode === 'layer') {
    const layer = resolveSingleLayer(psd, args);
    const raw = await decodeLayerImage(abs, psd, layer, args.canvas === true);
    const scaled = scaleToFit(raw, maxDim);
    previewImg = checker ? applyCheckerboard(scaled) : scaled;
    label = `psd_preview: ${path.basename(abs)} [${layer.index}] ${layer.name}`;
    receiptHeader = `已生成 PSD 图层预览：[${layer.index}] ${layer.path}（原尺寸 ${raw.width}×${raw.height}，预览 ${previewImg.width}×${previewImg.height}，不透明度 ${Math.round((layer.opacity / 255) * 100)}%，混合模式 ${layer.blendMode}，${layer.visible ? '可见' : '隐藏'}）。`;
  } else {
    // sheet: 分层缩略图拼版
    const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim().toLowerCase() : '';
    const includeHidden = args.include_hidden === true;
    const perPage = Math.min(MAX_SHEET_LAYERS, Math.max(1, Math.floor(Number(args.per_page) || DEFAULT_SHEET_LAYERS)));
    const page = Math.max(1, Math.floor(Number(args.page) || 1));

    const candidates = psd.layers.filter((l) => {
      if (l.type === 'group') return false;
      if (l.width <= 0 || l.height <= 0) return false;
      if (!includeHidden && !l.visible) return false;
      if (!filter) return true;
      return l.name.toLowerCase().includes(filter) || l.path.toLowerCase().includes(filter);
    });
    if (!candidates.length) {
      throw new Error('没有可生成分层预览图的像素图层（可尝试设置 include_hidden=true 或放宽 filter）');
    }
    const start = (page - 1) * perPage;
    const slice = candidates.slice(start, start + perPage);
    if (!slice.length) {
      throw new Error(`页码 page=${page} 超出范围（共 ${Math.ceil(candidates.length / perPage)} 页，总计 ${candidates.length} 个像素图层）`);
    }

    const tiles: Array<{ img: RgbaImage; layer: PsdLayerRecord; err?: string }> = [];
    for (const layer of slice) {
      try {
        const img = await decodeLayerImage(abs, psd, layer, false);
        tiles.push({ img, layer });
      } catch (e) {
        tiles.push({ img: { width: 1, height: 1, data: new Uint8Array([255, 220, 220, 255]) }, layer, err: (e as Error).message });
      }
    }
    previewImg = buildContactSheet(tiles, checker);
    const totalPages = Math.ceil(candidates.length / perPage);
    const legend = tiles.map((t, i) => {
      const l = t.layer;
      const errNote = t.err ? ` [解码失败: ${t.err}]` : '';
      return `  #${i + 1} -> [${l.index}] ${l.path} (${l.width}×${l.height}, ${Math.round((l.opacity / 255) * 100)}%, ${l.blendMode}, ${l.visible ? '可见' : '隐藏'})${errNote}`;
    });
    label = `psd_preview: ${path.basename(abs)} (sheet p${page}/${totalPages})`;
    receiptHeader = `已生成 PSD 分层预览拼版（第 ${page}/${totalPages} 页，本页 ${tiles.length} 层，从左到右、从上到下编号）：\n${legend.join('\n')}`;
  }

  const pngBuf = encodeRgbaToPng(previewImg);
  let savedNote = '';
  if (typeof args.output === 'string' && args.output.trim()) {
    const outAbs = await resolveToolPath(args.output.trim(), ctx.workspace);
    await mkdir(path.dirname(outAbs), { recursive: true });
    await writeFile(outAbs, pngBuf);
    savedNote = `\n已同步保存预览 PNG 至：${outAbs}（${formatBytes(pngBuf.length)}）`;
  }

  const focus = typeof args.question === 'string' && args.question.trim()
    ? `\n\n用户特别关注：${args.question.trim()}`
    : '';
  const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;

  // 没有网关时直接返回落盘/结构回执（便于离线单测或纯保存场景）
  if (!ctx.gateway) {
    return `${receiptHeader}${savedNote}`;
  }
  if (await modelCanSeeImages(ctx.gateway.model, ctx.gateway)) {
    return {
      tool_call_id: toolCallId,
      content: `${receiptHeader}${savedNote}\n画面紧随本条工具结果之后以 [${label}] 呈现，请直接查看画面并继续。${focus}`,
      images: [{ url: dataUrl, label }],
    };
  }
  const started = Date.now();
  const progressTimer = setInterval(() => {
    ctx.emit?.({
      type: 'tool_progress',
      id: toolCallId,
      name: 'psd_preview',
      progress: { current: Math.floor((Date.now() - started) / 1000), total: 180, label: 'PSD 预览识别中' },
    });
  }, 5000);
  progressTimer.unref?.();
  try {
    const desc = await describeImage(dataUrl, ctx.gateway, ctx.signal, {
      prompt: READ_IMAGE_PROMPT + focus,
      mainModel: ctx.gateway.model,
    });
    return `${receiptHeader}${savedNote}\n\n视觉描述：\n${desc}`;
  } finally {
    clearInterval(progressTimer);
  }
}

export async function psdExtractLayer(args: Record<string, unknown>, workspace?: string | null): Promise<string> {
  const abs = await resolveToolPath(String(args.path), workspace);
  const psd = await parsePsdFile(abs);
  const overwrite = args.overwrite === true;
  const onCanvas = args.canvas === true;
  const rawOutput = typeof args.output === 'string' && args.output.trim() ? args.output.trim() : '';

  // 1. 导出合成图
  if (args.merged === true) {
    const img = await decodeMergedImage(abs, psd);
    const png = encodeRgbaToPng(img);
    const defaultName = `${path.basename(abs, path.extname(abs))}_merged.png`;
    const target = rawOutput
      ? await resolveToolPath(rawOutput, workspace)
      : path.join(path.dirname(abs), defaultName);
    await assertNoOverwrite(target, overwrite);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, png);
    return `已导出 PSD 合成图：${target}（${img.width}×${img.height}，${formatBytes(png.length)}）`;
  }

  // 2. 批量导出图层
  if (args.all === true) {
    const includeHidden = args.include_hidden === true;
    const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim().toLowerCase() : '';
    const candidates = psd.layers.filter((l) => {
      if (l.type === 'group') return false;
      if (l.width <= 0 || l.height <= 0) return false;
      if (!includeHidden && !l.visible) return false;
      if (!filter) return true;
      return l.name.toLowerCase().includes(filter) || l.path.toLowerCase().includes(filter);
    });
    if (!candidates.length) {
      throw new Error('没有符合条件的像素图层可导出（可尝试设置 include_hidden=true 或放宽 filter）');
    }
    if (candidates.length > MAX_EXTRACT_LAYERS) {
      throw new Error(`匹配图层数 ${candidates.length} 超过单次批量导出上限 ${MAX_EXTRACT_LAYERS}，请使用 filter 分批导出`);
    }

    const targetDir = rawOutput
      ? await resolveToolPath(rawOutput, workspace)
      : path.join(path.dirname(abs), `${path.basename(abs, path.extname(abs))}_layers`);
    await mkdir(targetDir, { recursive: true });
    const realTargetDir = await realpath(targetDir);

    const exported: string[] = [];
    const failed: string[] = [];
    for (const layer of candidates) {
      const fileName = `${String(layer.index).padStart(3, '0')}_${sanitizeFilename(layer.name)}.png`;
      const outPath = path.join(realTargetDir, fileName);
      try {
        await assertNoOverwrite(outPath, overwrite);
        const img = await decodeLayerImage(abs, psd, layer, onCanvas);
        const png = encodeRgbaToPng(img);
        await writeFile(outPath, png);
        exported.push(`  [${layer.index}] ${layer.name} → ${fileName} (${img.width}×${img.height}, ${formatBytes(png.length)})`);
      } catch (e) {
        failed.push(`  [${layer.index}] ${layer.name}: ${(e as Error).message}`);
      }
    }

    const lines = [
      `已导出 ${exported.length}/${candidates.length} 个图层到目录：${realTargetDir}`,
      ...exported,
      ...(failed.length ? ['', `跳过/失败 ${failed.length} 项：`, ...failed] : []),
    ];
    return spillLargeOutput(lines.join('\n'), { toolName: 'psd_extract_layer', maxChars: 32_000 });
  }

  // 3. 导出单个图层
  const layer = resolveSingleLayer(psd, args);
  const img = await decodeLayerImage(abs, psd, layer, onCanvas);
  const png = encodeRgbaToPng(img);
  const defaultFileName = `${String(layer.index).padStart(3, '0')}_${sanitizeFilename(layer.name)}.png`;
  const target = rawOutput
    ? await resolveToolPath(rawOutput, workspace)
    : path.join(path.dirname(abs), `${path.basename(abs, path.extname(abs))}_layers`, defaultFileName);
  await assertNoOverwrite(target, overwrite);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, png);
  return `已导出 PSD 图层 [${layer.index}] ${layer.path} → ${target}（${img.width}×${img.height}，${onCanvas ? '完整画布' : '图层边界裁切'}，${formatBytes(png.length)}）`;
}

export async function executePsdTool(
  name: string,
  args: Record<string, unknown>,
  toolCallId: string,
  ctx: {
    workspace?: string | null;
    gateway?: { baseUrl: string; apiKey: string; model: string };
    signal?: AbortSignal;
    emit?: (event: { type: 'tool_progress'; id: string; name: string; progress: { current: number; total: number; label: string } }) => void;
  },
): Promise<ToolResult | string> {
  if (name === 'psd_inspect') return psdInspect(args, ctx.workspace);
  if (name === 'psd_metadata') return psdMetadata(args, ctx.workspace);
  if (name === 'psd_preview') return psdPreview(args, toolCallId, ctx);
  if (name === 'psd_extract_layer') return psdExtractLayer(args, ctx.workspace);
  throw new Error(`未知 PSD 工具：${name}`);
}
