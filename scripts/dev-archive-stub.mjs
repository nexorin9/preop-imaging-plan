#!/usr/bin/env node
/**
 * 本机演示用归档替身（dev only）——**不是产品的对接面**。
 *
 * 用途：让没有真实 PACS 的机器也能把工作台跑起来看一眼：起这个替身，
 * 把 `DICOMWEB_BASE_URL` 指向它，服务就会按 WADO-RS 的路径来取像素。
 *
 * 纪律：
 * 1. **只造合成数据**：512×512 灰度图，几何形状是算出来的，没有任何患者信息；
 * 2. **只在本机跑**：默认只监听 127.0.0.1；
 * 3. **不是默认启动路径**：真实部署用 `DICOMWEB_BASE_URL` + `DICOMWEB_TOKEN`
 *    指向院内 PACS，这个替身只用于本机演示与截图取证。
 *
 * 用法：
 *   node scripts/dev-archive-stub.mjs [--port 8799]
 *   DICOMWEB_BASE_URL=http://127.0.0.1:8799/dicom-web npm start
 *
 * 故障注入（截图取证与失败路径演练用，**只对本替身有效**）：
 *   --status <code>   检索类请求一律回该状态码（例：--status 401 模拟归档未授权）
 *   --delay-ms <n>    所有请求先挂 n 毫秒再回（例：--delay-ms 20000 模拟归档很慢）
 *
 * 这两个开关存在的意义：让**产品真的走一次出站调用**拿到 401 或真的等下去，
 * 而不是在前端把响应改掉——那样截出来的错态与加载态是假的。
 */

import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';

const args = process.argv.slice(2);
let port = 8799;
/** 故障注入：状态码（非 0 时检索类请求一律回它）与延迟毫秒。 */
let failStatus = 0;
let delayMs = 0;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--port' && args[index + 1]) {
    port = Number.parseInt(args[index + 1], 10);
  }
  if (args[index] === '--status' && args[index + 1]) {
    failStatus = Number.parseInt(args[index + 1], 10);
  }
  if (args[index] === '--delay-ms' && args[index + 1]) {
    delayMs = Number.parseInt(args[index + 1], 10);
  }
}

const STUDY_UID = '1.2.840.113619.2.55.3.604688435.782.1750000001';
const SERIES_UID = `${STUDY_UID}.1`;
const FRAMES = 5;
const SIZE = 512;

/* -------------------------------------------------------------------------- */
/* 最小 PNG 编码器                                                              */
/* -------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/** 8 位灰度 PNG。 */
function encodeGrayPng(pixels, width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // color type: grayscale
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      raw[y * (width + 1) + 1 + x] = pixels[y * width + x];
    }
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* -------------------------------------------------------------------------- */
/* 合成影像                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 造一张合成灰度图：背景噪点 + 两个「骨性」椭圆 + 一个深色病灶。
 *
 * 形状是算出来的，不含任何真实影像内容。
 */
function synthSlice(frameNumber) {
  const pixels = Buffer.alloc(SIZE * SIZE);
  const cx = SIZE / 2 + Math.sin(frameNumber / 2) * 18;
  const cy = SIZE / 2;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const dx = (x - cx) / 150;
      const dy = (y - cy) / 230;
      let value = 24 + ((x * 7 + y * 13) % 11);
      if (dx * dx + dy * dy <= 1) {
        value = 210 - Math.round(40 * (dx * dx + dy * dy));
      }
      // 病灶：偏心的一个暗区（量测时长度与 ROI 会落在它边上）。
      const lx = (x - (cx + 55)) / 42;
      const ly = (y - (cy - 30)) / 30;
      if (lx * lx + ly * ly <= 1) {
        value = 30;
      }
      pixels[y * SIZE + x] = Math.max(0, Math.min(255, value));
    }
  }
  return pixels;
}

/* -------------------------------------------------------------------------- */
/* DICOMweb 路由                                                                */
/* -------------------------------------------------------------------------- */

const pngCache = new Map();

function pngFor(frameNumber) {
  if (!pngCache.has(frameNumber)) {
    pngCache.set(frameNumber, encodeGrayPng(synthSlice(frameNumber), SIZE, SIZE));
  }
  return pngCache.get(frameNumber);
}

function instanceMetadata(frameNumber) {
  return {
    sopInstanceUid: `${SERIES_UID}.${frameNumber}`,
    seriesInstanceUid: SERIES_UID,
    studyInstanceUid: STUDY_UID,
    instanceNumber: frameNumber,
    frameNumber,
    rows: SIZE,
    columns: SIZE,
    pixelSpacing: '0.5\\0.5',
    sliceThickness: '1.0',
    windowCenter: '50',
    windowWidth: '400',
    bitsAllocated: 16,
    modality: 'CT',
    seriesDescription: '左股骨颈 CT 定位',
  };
}

const server = createServer((req, res) => {
  const url = req.url ?? '';
  const json = (payload, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/dicom+json' });
    res.end(JSON.stringify(payload));
  };

  // 故障注入：延迟（先挂着，等够了再回）与状态码（检索类一律回它）。
  if (delayMs > 0) {
    setTimeout(() => handleRequest(req, res, url, json), delayMs);
    return;
  }
  handleRequest(req, res, url, json);
});

function handleRequest(req, res, url, json) {
  if (failStatus > 0 && url.startsWith('/dicom-web/')) {
    res.writeHead(failStatus, { 'content-type': 'application/json' });
    res.end(`{"error":"injected failure","status":${failStatus}}`);
    return;
  }

  if (url.startsWith('/dicom-web/studies?')) {
    json([{ studyInstanceUid: STUDY_UID, modality: 'CT', studyDescription: '左股骨颈 CT' }]);
    return;
  }
  if (url === `/dicom-web/studies/${STUDY_UID}/series`) {
    json([
      {
        seriesInstanceUid: SERIES_UID,
        studyInstanceUid: STUDY_UID,
        modality: 'CT',
        seriesDescription: '左股骨颈 CT 定位',
        numberOfInstances: FRAMES,
        rows: SIZE,
        columns: SIZE,
        pixelSpacing: '0.5\\0.5',
        sliceThickness: '1.0',
        bitsAllocated: 16,
      },
    ]);
    return;
  }
  if (url === `/dicom-web/studies/${STUDY_UID}/series/${SERIES_UID}/instances`) {
    json(
      Array.from({ length: FRAMES }, (_unused, index) => instanceMetadata(index + 1)),
    );
    return;
  }

  const instanceMatch = new RegExp(
    `^/dicom-web/studies/${STUDY_UID}/series/${SERIES_UID}/instances/([^/]+)$`,
  ).exec(url);
  if (instanceMatch) {
    const frameNumber = Number.parseInt((instanceMatch[1] ?? '').split('.').pop() ?? '1', 10);
    json(instanceMetadata(Number.isFinite(frameNumber) ? frameNumber : 1));
    return;
  }

  const renderedMatch = new RegExp(
    `^/dicom-web/studies/${STUDY_UID}/series/${SERIES_UID}/instances/([^/]+)/rendered$`,
  ).exec(url);
  if (renderedMatch) {
    const frameNumber = Number.parseInt((renderedMatch[1] ?? '').split('.').pop() ?? '1', 10);
    const png = pngFor(Number.isFinite(frameNumber) ? frameNumber : 1);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
    res.end(png);
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
}

server.listen(port, '127.0.0.1', () => {
  console.log(`本机演示归档替身已启动：http://127.0.0.1:${port}/dicom-web（合成数据，非真实 PACS）`);
  if (failStatus > 0) console.log(`  故障注入：检索类请求一律回 ${failStatus}`);
  if (delayMs > 0) console.log(`  故障注入：所有请求先挂 ${delayMs} ms`);
});
