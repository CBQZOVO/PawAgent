// PSD/PSB 解析、元数据、分层预览与图层导出测试。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { parsePsdFile, psdExtractLayer, psdInspect, psdMetadata, psdPreview } from '../src/tools/psd.js';

let pass = 0;
let total = 0;
const test = async (label: string, fn: () => Promise<void> | void) => {
  total++;
  try { await fn(); pass++; console.log('✓', label); }
  catch (e) { console.error('✗', label, '\n  ', (e as Error).message); process.exitCode = 1; }
};

function pascalBuf(str: string, padTo: number): Buffer {
  const s = Buffer.from(str, 'utf8');
  const totalLen = Math.max(padTo, Math.ceil((1 + s.length) / padTo) * padTo);
  const b = Buffer.alloc(totalLen);
  b[0] = s.length;
  s.copy(b, 1);
  return b;
}

function encodeUtf16BE(str: string): Buffer {
  const b = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i++) b.writeUInt16BE(str.charCodeAt(i), i * 2);
  return b;
}

function makeAddlBlock(key: string, data: Buffer): Buffer {
  const head = Buffer.alloc(12);
  head.write('8BIM', 0, 4, 'ascii');
  head.write(key, 4, 4, 'ascii');
  head.writeUInt32BE(data.length, 8);
  const pad = data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([head, data, pad]);
}

function makeResourceBlock(id: number, data: Buffer, name = ''): Buffer {
  const idBuf = Buffer.alloc(6);
  idBuf.write('8BIM', 0, 4, 'ascii');
  idBuf.writeUInt16BE(id, 4);
  const nameBuf = pascalBuf(name, 2);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const pad = data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([idBuf, nameBuf, lenBuf, data, pad]);
}

function makePackBitsRow(row: Uint8Array): Buffer {
  // 简单 PackBits 编码：直接按 literal 块写入（每块最多 128 字节）
  const chunks: Buffer[] = [];
  for (let i = 0; i < row.length; i += 128) {
    const slice = row.subarray(i, Math.min(row.length, i + 128));
    const header = Buffer.from([slice.length - 1]);
    chunks.push(header, Buffer.from(slice));
  }
  return Buffer.concat(chunks);
}

interface SynthLayer {
  name: string;
  uniName?: string;
  id?: number;
  top: number;
  left: number;
  bottom: number;
  right: number;
  opacity?: number;
  blendKey?: string;
  hidden?: boolean;
  sectionDivider?: number;
  textContent?: string;
  compression?: 0 | 1 | 2 | 3;
  color?: [number, number, number, number]; // RGBA or CMYK fill
}

function buildSynthPsd(opts: {
  width: number;
  height: number;
  colorMode?: number; // 1=Grayscale, 3=RGB, 4=CMYK
  version?: 1 | 2;
  negativeLayerCount?: boolean;
  mergedCompression?: 0 | 1 | 2;
  layers?: SynthLayer[];
  resources?: Buffer[];
}): Buffer {
  const version = opts.version ?? 1;
  const isPsb = version === 2;
  const colorMode = opts.colorMode ?? 3;
  const colorChannels = colorMode === 4 ? 4 : colorMode === 1 ? 1 : 3;
  const hasAlphaMerged = opts.negativeLayerCount === true;
  const totalMergedChannels = colorChannels + (hasAlphaMerged ? 1 : 0);

  // Header (26 bytes)
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 4, 'ascii');
  header.writeUInt16BE(version, 4);
  header.writeUInt16BE(totalMergedChannels, 12);
  header.writeUInt32BE(opts.height, 14);
  header.writeUInt32BE(opts.width, 18);
  header.writeUInt16BE(8, 22);
  header.writeUInt16BE(colorMode, 24);

  // Color Mode Data (empty)
  const cmData = Buffer.alloc(4);

  // Image Resources
  const resBody = opts.resources?.length ? Buffer.concat(opts.resources) : Buffer.alloc(0);
  const resLen = Buffer.alloc(4);
  resLen.writeUInt32BE(resBody.length, 0);
  const irSection = Buffer.concat([resLen, resBody]);

  // Layer & Mask Info
  const layers = opts.layers ?? [];
  const layerRecords: Buffer[] = [];
  const channelDataParts: Buffer[] = [];
  const chLenSize = isPsb ? 8 : 4;

  for (const l of layers) {
    const w = Math.max(0, l.right - l.left);
    const h = Math.max(0, l.bottom - l.top);
    const comp = l.compression ?? 0;
    const fill = l.color ?? [255, 0, 0, 255];
    const chIds = colorMode === 4 ? [0, 1, 2, 3, -1] : colorMode === 1 ? [0, -1] : [0, 1, 2, -1];
    const encodedChannels: Array<{ id: number; buf: Buffer }> = [];

    for (const id of chIds) {
      if (w === 0 || h === 0) {
        const empty = Buffer.alloc(2);
        encodedChannels.push({ id, buf: empty });
        continue;
      }
      const val = id === -1 ? fill[3] : fill[id] ?? 0;
      const plane = new Uint8Array(w * h);
      plane.fill(val);

      let body: Buffer;
      if (comp === 0) {
        body = Buffer.from(plane);
      } else if (comp === 1) {
        const rows: Buffer[] = [];
        const lenTable = Buffer.alloc(h * (isPsb ? 4 : 2));
        for (let y = 0; y < h; y++) {
          const r = makePackBitsRow(plane.subarray(y * w, (y + 1) * w));
          if (isPsb) lenTable.writeUInt32BE(r.length, y * 4);
          else lenTable.writeUInt16BE(r.length, y * 2);
          rows.push(r);
        }
        body = Buffer.concat([lenTable, ...rows]);
      } else if (comp === 2) {
        body = deflateSync(Buffer.from(plane));
      } else {
        // ZIP with horizontal prediction
        const pred = Buffer.alloc(w * h);
        for (let y = 0; y < h; y++) {
          pred[y * w] = plane[y * w];
          for (let x = 1; x < w; x++) {
            pred[y * w + x] = (plane[y * w + x] - plane[y * w + x - 1]) & 0xff;
          }
        }
        body = deflateSync(pred);
      }
      const compHead = Buffer.alloc(2);
      compHead.writeUInt16BE(comp, 0);
      encodedChannels.push({ id, buf: Buffer.concat([compHead, body]) });
    }

    const fixed = Buffer.alloc(18);
    fixed.writeInt32BE(l.top, 0);
    fixed.writeInt32BE(l.left, 4);
    fixed.writeInt32BE(l.bottom, 8);
    fixed.writeInt32BE(l.right, 12);
    fixed.writeUInt16BE(encodedChannels.length, 16);

    const chTable = Buffer.alloc(encodedChannels.length * (2 + chLenSize));
    encodedChannels.forEach((ec, idx) => {
      const base = idx * (2 + chLenSize);
      chTable.writeInt16BE(ec.id, base);
      if (isPsb) chTable.writeBigUInt64BE(BigInt(ec.buf.length), base + 2);
      else chTable.writeUInt32BE(ec.buf.length, base + 2);
      channelDataParts.push(ec.buf);
    });

    const addls: Buffer[] = [];
    if (l.uniName) {
      const u = encodeUtf16BE(l.uniName);
      const d = Buffer.alloc(4 + u.length);
      d.writeUInt32BE(l.uniName.length, 0);
      u.copy(d, 4);
      addls.push(makeAddlBlock('luni', d));
    }
    if (l.id !== undefined) {
      const d = Buffer.alloc(4);
      d.writeUInt32BE(l.id, 0);
      addls.push(makeAddlBlock('lyid', d));
    }
    if (l.sectionDivider !== undefined) {
      const d = Buffer.alloc(4);
      d.writeUInt32BE(l.sectionDivider, 0);
      addls.push(makeAddlBlock('lsct', d));
    }
    if (l.textContent) {
      const marker = Buffer.from('Txt TEXT', 'ascii');
      const u = encodeUtf16BE(l.textContent);
      const len = Buffer.alloc(4);
      len.writeUInt32BE(l.textContent.length, 0);
      addls.push(makeAddlBlock('TySh', Buffer.concat([marker, len, u])));
    }

    const maskLen = Buffer.alloc(4);
    const blendLen = Buffer.alloc(4);
    const pName = pascalBuf(l.name, 4);
    const extraBody = Buffer.concat([maskLen, blendLen, pName, ...addls]);

    const tail = Buffer.alloc(16);
    tail.write('8BIM', 0, 4, 'ascii');
    tail.write((l.blendKey ?? 'norm').padEnd(4, ' ').slice(0, 4), 4, 4, 'ascii');
    tail[8] = l.opacity ?? 255;
    tail[9] = 0;
    tail[10] = l.hidden ? 0x02 : 0x00;
    tail[11] = 0;
    tail.writeUInt32BE(extraBody.length, 12);

    layerRecords.push(Buffer.concat([fixed, chTable, tail, extraBody]));
  }

  let lmSection: Buffer;
  if (layers.length === 0) {
    lmSection = Buffer.alloc(isPsb ? 8 : 4);
  } else {
    const cnt = Buffer.alloc(2);
    cnt.writeInt16BE(hasAlphaMerged ? -layers.length : layers.length, 0);
    const liBody = Buffer.concat([cnt, ...layerRecords, ...channelDataParts]);
    const liLen = Buffer.alloc(isPsb ? 8 : 4);
    if (isPsb) liLen.writeBigUInt64BE(BigInt(liBody.length), 0);
    else liLen.writeUInt32BE(liBody.length, 0);
    const lmBody = Buffer.concat([liLen, liBody]);
    const lmLen = Buffer.alloc(isPsb ? 8 : 4);
    if (isPsb) lmLen.writeBigUInt64BE(BigInt(lmBody.length), 0);
    else lmLen.writeUInt32BE(lmBody.length, 0);
    lmSection = Buffer.concat([lmLen, lmBody]);
  }

  // Merged image data
  const mComp = opts.mergedCompression ?? 0;
  const planeSize = opts.width * opts.height;
  const mergedPlanes: Uint8Array[] = [];
  for (let c = 0; c < totalMergedChannels; c++) {
    const p = new Uint8Array(planeSize);
    if (colorMode === 4) {
      // Adobe CMYK inverted: pure blue-ish fill (C=200, M=100, Y=50, K=255)
      p.fill(c === 0 ? 200 : c === 1 ? 100 : c === 2 ? 50 : 255);
    } else if (colorMode === 1) {
      p.fill(c === 0 ? 128 : 255);
    } else {
      // RGB: (20, 120, 220, 255)
      p.fill(c === 0 ? 20 : c === 1 ? 120 : c === 2 ? 220 : 255);
    }
    mergedPlanes.push(p);
  }
  const mCompBuf = Buffer.alloc(2);
  mCompBuf.writeUInt16BE(mComp, 0);
  let mPayload: Buffer;
  if (mComp === 0) {
    mPayload = Buffer.concat(mergedPlanes.map((p) => Buffer.from(p)));
  } else if (mComp === 1) {
    const rows: Buffer[] = [];
    const totalRows = totalMergedChannels * opts.height;
    const lenTable = Buffer.alloc(totalRows * (isPsb ? 4 : 2));
    for (let c = 0; c < totalMergedChannels; c++) {
      for (let y = 0; y < opts.height; y++) {
        const r = makePackBitsRow(mergedPlanes[c].subarray(y * opts.width, (y + 1) * opts.width));
        const rIdx = c * opts.height + y;
        if (isPsb) lenTable.writeUInt32BE(r.length, rIdx * 4);
        else lenTable.writeUInt16BE(r.length, rIdx * 2);
        rows.push(r);
      }
    }
    mPayload = Buffer.concat([lenTable, ...rows]);
  } else {
    mPayload = deflateSync(Buffer.concat(mergedPlanes.map((p) => Buffer.from(p))));
  }

  return Buffer.concat([header, cmData, irSection, lmSection, mCompBuf, mPayload]);
}

function readPngInfo(buf: Buffer): { width: number; height: number; firstPixel: [number, number, number, number] } {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature mismatch');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  // 扫描 IDAT chunk 解出首像素 RGBA（测试用 encodeRgbaToPng 产出的 filter=0 PNG）
  const idats: Buffer[] = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') idats.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  return { width, height, firstPixel: [raw[1], raw[2], raw[3], raw[4]] };
}

async function main() {
  const root = await mkdtemp(path.join(tmpdir(), 'paw-psd-'));
  try {
    // Resolution info (144 DPI)
    const res1005 = Buffer.alloc(16);
    res1005.writeUInt32BE(144 * 65536, 0);
    res1005.writeUInt16BE(1, 4);
    res1005.writeUInt16BE(1, 6);
    res1005.writeUInt32BE(144 * 65536, 8);
    res1005.writeUInt16BE(1, 12);
    res1005.writeUInt16BE(1, 14);

    // Version info
    const writer = encodeUtf16BE('Adobe Photoshop 2026');
    const reader = encodeUtf16BE('Adobe Photoshop 2026');
    const wLen = Buffer.alloc(4); wLen.writeUInt32BE(writer.length / 2, 0);
    const rLen = Buffer.alloc(4); rLen.writeUInt32BE(reader.length / 2, 0);
    const fv = Buffer.alloc(4); fv.writeUInt32BE(1, 0);
    const res1057 = Buffer.concat([Buffer.from([0, 0, 0, 1, 1]), wLen, writer, rLen, reader, fv]);

    // XMP
    const xmpXml = '<x:xmpmeta><rdf:RDF><rdf:Description><xmp:CreatorTool>Adobe Photoshop CC 2026</xmp:CreatorTool><xmp:CreateDate>2026-12-01T10:00:00+08:00</xmp:CreateDate></rdf:Description></rdf:RDF></x:xmpmeta>';
    const res1060 = Buffer.from(xmpXml, 'utf8');

    // Alpha channel name
    const res1006 = Buffer.concat([Buffer.from([5]), Buffer.from('Alpha', 'utf8')]);

    // Bottom-to-top layers:
    //   [raw 0] BG pixel (raw)
    //   [raw 1] bounding divider for group "UI组"
    //   [raw 2] hidden red layer inside group (RLE)
    //   [raw 3] Chinese text layer inside group (ZIP)
    //   [raw 4] group header "UI组" (open)
    const samplePsd = buildSynthPsd({
      width: 20,
      height: 16,
      mergedCompression: 1,
      resources: [
        makeResourceBlock(1005, res1005),
        makeResourceBlock(1057, res1057),
        makeResourceBlock(1060, res1060),
        makeResourceBlock(1006, res1006),
        makeResourceBlock(1039, Buffer.alloc(128)),
      ],
      layers: [
        { name: 'bg', id: 1, top: 0, left: 0, bottom: 16, right: 20, compression: 0, color: [10, 20, 30, 255] },
        { name: '</Layer group>', top: 0, left: 0, bottom: 0, right: 0, sectionDivider: 3 },
        { name: 'hidden_badge', uniName: '隐藏徽标', id: 2, top: 2, left: 2, bottom: 8, right: 10, hidden: true, compression: 1, color: [255, 0, 0, 255] },
        { name: 'title', uniName: '主标题', id: 3, top: 4, left: 5, bottom: 12, right: 15, opacity: 128, blendKey: 'mul ', textContent: '你好世界', compression: 3, color: [0, 255, 0, 255] },
        { name: 'UI', uniName: 'UI分组', id: 4, top: 0, left: 0, bottom: 0, right: 0, sectionDivider: 1 },
      ],
    });
    const psdPath = path.join(root, 'demo.psd');
    await writeFile(psdPath, samplePsd);

    await test('psd_inspect 读取头信息、分层树、中文 Unicode 名称与文字图层', async () => {
      const out = await psdInspect({ path: psdPath }, root);
      assert.match(out, /20×16px/);
      assert.match(out, /RGB 8-bit/);
      assert.match(out, /144×144 pixels\/inch/);
      assert.match(out, /UI分组/);
      assert.match(out, /主标题/);
      assert.match(out, /隐藏徽标/);
      assert.match(out, /"你好世界"/);
      assert.match(out, /multiply/);
    });

    await test('psd_metadata 提取 DPI、版本、XMP 摘要、ICC、Alpha 通道与文字汇总', async () => {
      const out = await psdMetadata({ path: psdPath, include_xmp_raw: true }, root);
      assert.match(out, /144 × 144 pixels\/inch/);
      assert.match(out, /Adobe Photoshop 2026/);
      assert.match(out, /creatorTool: Adobe Photoshop CC 2026/);
      assert.match(out, /Alpha 通道名: Alpha/);
      assert.match(out, /ICC 配置文件: 有 \(128B\)/);
      assert.match(out, /你好世界/);
      assert.match(out, /<x:xmpmeta>/);
    });

    await test('psd_extract_layer 单层裁切、完整画布、合成图导出与防覆盖', async () => {
      const outCrop = path.join(root, 'title-crop.png');
      await psdExtractLayer({ path: psdPath, layer_name: '主标题', output: outCrop }, root);
      const cropInfo = readPngInfo(await readFile(outCrop));
      assert.equal(cropInfo.width, 10);
      assert.equal(cropInfo.height, 8);
      assert.deepEqual(cropInfo.firstPixel, [0, 255, 0, 128]); // opacity 128/255 生效

      // 默认拒绝覆盖
      await assert.rejects(
        psdExtractLayer({ path: psdPath, layer_name: '主标题', output: outCrop }, root),
        /已存在/,
      );

      // 完整画布导出
      const outCanvas = path.join(root, 'title-canvas.png');
      await psdExtractLayer({ path: psdPath, layer_id: 3, canvas: true, output: outCanvas }, root);
      const canvasInfo = readPngInfo(await readFile(outCanvas));
      assert.equal(canvasInfo.width, 20);
      assert.equal(canvasInfo.height, 16);
      assert.deepEqual(canvasInfo.firstPixel, [0, 0, 0, 0]); // (0,0) 在图层外应全透明

      // 导出合成图
      const outMerged = path.join(root, 'merged.png');
      await psdExtractLayer({ path: psdPath, merged: true, output: outMerged }, root);
      const mergedInfo = readPngInfo(await readFile(outMerged));
      assert.equal(mergedInfo.width, 20);
      assert.equal(mergedInfo.height, 16);
      assert.deepEqual(mergedInfo.firstPixel, [20, 120, 220, 255]);
    });

    await test('psd_extract_layer 批量导出默认跳过隐藏层，include_hidden=true 时包含', async () => {
      const dir1 = path.join(root, 'layers-visible');
      const r1 = await psdExtractLayer({ path: psdPath, all: true, output: dir1 }, root);
      assert.match(r1, /已导出 2\/2/);

      const dir2 = path.join(root, 'layers-all');
      const r2 = await psdExtractLayer({ path: psdPath, all: true, include_hidden: true, output: dir2 }, root);
      assert.match(r2, /已导出 3\/3/);
    });

    await test('psd_preview 支持合成图、单层与分层拼版（sheet）并可落盘 PNG', async () => {
      const pMerged = path.join(root, 'prev-merged.png');
      const rMerged = await psdPreview({ path: psdPath, mode: 'merged', output: pMerged }, 'tc1', { workspace: root });
      assert.match(String(rMerged), /已生成 PSD 合成预览图/);
      assert.equal(readPngInfo(await readFile(pMerged)).width, 20);

      const pLayer = path.join(root, 'prev-layer.png');
      const rLayer = await psdPreview({ path: psdPath, mode: 'layer', layer_name: 'bg', output: pLayer }, 'tc2', { workspace: root });
      assert.match(String(rLayer), /已生成 PSD 图层预览/);
      assert.equal(readPngInfo(await readFile(pLayer)).width, 20);

      const pSheet = path.join(root, 'prev-sheet.png');
      const rSheet = await psdPreview({ path: psdPath, mode: 'sheet', include_hidden: true, output: pSheet }, 'tc3', { workspace: root });
      assert.match(String(rSheet), /分层预览拼版/);
      assert.match(String(rSheet), /#1 ->/);
      assert.match(String(rSheet), /主标题/);
      const sheetInfo = readPngInfo(await readFile(pSheet));
      assert.ok(sheetInfo.width > 200 && sheetInfo.height > 200);
    });

    await test('CMYK 颜色模式（Adobe 反向通道）与 Grayscale 正确解码导出', async () => {
      const cmykPath = path.join(root, 'cmyk.psd');
      await writeFile(cmykPath, buildSynthPsd({ width: 4, height: 4, colorMode: 4, mergedCompression: 0 }));
      const outCmyk = path.join(root, 'cmyk.png');
      await psdExtractLayer({ path: cmykPath, merged: true, output: outCmyk }, root);
      const cInfo = readPngInfo(await readFile(outCmyk));
      // Adobe CMYK (200, 100, 50, 255) -> RGB (200, 100, 50, 255)
      assert.deepEqual(cInfo.firstPixel, [200, 100, 50, 255]);

      const grayPath = path.join(root, 'gray.psd');
      await writeFile(grayPath, buildSynthPsd({ width: 4, height: 4, colorMode: 1, mergedCompression: 2 }));
      const outGray = path.join(root, 'gray.png');
      await psdExtractLayer({ path: grayPath, merged: true, output: outGray }, root);
      const gInfo = readPngInfo(await readFile(outGray));
      assert.deepEqual(gInfo.firstPixel, [128, 128, 128, 255]);
    });

    await test('回归：PSB v2 与负图层数（含透明合成通道）及 4 字节对齐 Pascal 名称正确解析', async () => {
      const psbPath = path.join(root, 'large.psb');
      await writeFile(psbPath, buildSynthPsd({
        width: 8,
        height: 6,
        version: 2,
        negativeLayerCount: true,
        mergedCompression: 1,
        layers: [
          { name: 'ab', id: 10, top: 0, left: 0, bottom: 6, right: 8, compression: 1, color: [55, 66, 77, 255] },
        ],
      }));
      const parsed = await parsePsdFile(psbPath);
      assert.equal(parsed.header.format, 'PSB');
      assert.equal(parsed.hasAlphaInMerged, true);
      assert.equal(parsed.layers.length, 1);
      assert.equal(parsed.layers[0].name, 'ab');

      const outPng = path.join(root, 'psb-layer.png');
      await psdExtractLayer({ path: psbPath, layer_index: 0, output: outPng }, root);
      assert.deepEqual(readPngInfo(await readFile(outPng)).firstPixel, [55, 66, 77, 255]);
    });

    await test('非 PSD / 空文件 / 缺失图层返回明确中文错误', async () => {
      const badPath = path.join(root, 'fake.psd');
      await writeFile(badPath, Buffer.from('NOT_A_PSD_FILE_1234567890_PADDING'));
      await assert.rejects(psdInspect({ path: badPath }, root), /8BPS/);

      const emptyPath = path.join(root, 'empty.psd');
      await writeFile(emptyPath, Buffer.alloc(0));
      await assert.rejects(psdInspect({ path: emptyPath }, root), /空/);

      await assert.rejects(
        psdExtractLayer({ path: psdPath, layer_name: '不存在的图层' }, root),
        /未找到/,
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log(`\n${pass}/${total} passed`);
}

main();
