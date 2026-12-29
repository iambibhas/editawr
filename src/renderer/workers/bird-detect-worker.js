/**
 * Bird detection worker.
 *
 * Runs a COCO-trained YOLO11n ONNX model with onnxruntime-web (WASM). The
 * image is decoded in the worker, split into overlapping ~1200px tiles so
 * small birds are not lost to the 640x640 model input, and boxes are returned
 * in normalized source coordinates (0..1) for drawing by the viewer.
 */
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

const INPUT = 640;
const BIRD_CLASS = 14; // COCO class index for "bird"
const CONF_THRESHOLD = 0.15;
const NMS_IOU = 0.6;

ort.env.wasm.wasmPaths = new URL('../vendor/ort/', import.meta.url).href;
ort.env.wasm.numThreads = 1; // no cross-origin isolation, so no wasm threads
ort.env.logLevel = 'error';

let sessionPromise = null;

function getSession() {
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    const modelUrl = new URL('../vendor/detector/yolo11n.onnx', import.meta.url);
    const res = await fetch(modelUrl);
    if (!res.ok) throw new Error(`Bird detection model unavailable (HTTP ${res.status}). Run "npm run vendor".`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
  })().catch((err) => {
    sessionPromise = null;
    throw err;
  });
  return sessionPromise;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function axisStarts(count, size) {
  if (count <= 1) return [0];
  const max = 1 - size;
  return Array.from({ length: count }, (_, i) => (max * i) / (count - 1));
}

function tileGrid(width, height) {
  // Small tiles keep small birds large enough for the 640px model input.
  let cols = clamp(Math.ceil(width / 1200), 1, 8);
  let rows = clamp(Math.ceil(height / 1200), 1, 8);
  while (cols * rows > 36) {
    if (cols >= rows) cols--;
    else rows--;
  }
  const fracW = cols === 1 ? 1 : Math.min(1, 1.2 / cols);
  const fracH = rows === 1 ? 1 : Math.min(1, 1.2 / rows);
  const tiles = [];
  for (const fy of axisStarts(rows, fracH)) {
    for (const fx of axisStarts(cols, fracW)) tiles.push({ fx, fy, fw: fracW, fh: fracH });
  }
  return tiles;
}

function overlap(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (!inter) return { iou: 0, contain: 0 };
  const areaA = a.w * a.h;
  const areaB = b.w * b.h;
  return {
    iou: inter / (areaA + areaB - inter),
    contain: inter / Math.min(areaA, areaB),
  };
}

function nms(boxes, iouThreshold) {
  const sorted = boxes.slice().sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of sorted) {
    const duplicate = kept.some((k) => {
      const o = overlap(k, box);
      // Also drop nested boxes: the same bird can produce a tight high-score
      // box and a looser lower-score one from overlapping tiles.
      return o.iou > iouThreshold || o.contain > 0.9;
    });
    if (!duplicate) kept.push(box);
  }
  return kept;
}

/**
 * Decode YOLOv8 output [1, 84, N] for one tile into full-image normalized boxes.
 * The tile was drawn into the 640x640 letterbox at (dx, dy) with scale `scale`.
 */
function decodeTile(output, dims, tile, imageW, imageH) {
  const [, channels, count] = dims;
  const data = output;
  const scoreOffset = (4 + BIRD_CLASS) * count;
  const sx = tile.fx * imageW;
  const sy = tile.fy * imageH;
  const sw = tile.fw * imageW;
  const sh = tile.fh * imageH;
  const { dx, dy, scale } = tile.letterbox;
  const boxes = [];

  for (let j = 0; j < count; j++) {
    const score = data[scoreOffset + j];
    if (!(score >= CONF_THRESHOLD)) continue;
    const cx = data[j];
    const cy = data[count + j];
    const bw = data[2 * count + j];
    const bh = data[3 * count + j];
    const x1 = sx + (cx - bw / 2 - dx) / scale;
    const y1 = sy + (cy - bh / 2 - dy) / scale;
    const x2 = sx + (cx + bw / 2 - dx) / scale;
    const y2 = sy + (cy + bh / 2 - dy) / scale;
    const clippedX1 = clamp(Math.min(x1, x2), sx, sx + sw);
    const clippedY1 = clamp(Math.min(y1, y2), sy, sy + sh);
    const clippedX2 = clamp(Math.max(x1, x2), sx, sx + sw);
    const clippedY2 = clamp(Math.max(y1, y2), sy, sy + sh);
    const w = clippedX2 - clippedX1;
    const h = clippedY2 - clippedY1;
    if (w < 1 || h < 1) continue;
    boxes.push({
      x: clippedX1 / imageW,
      y: clippedY1 / imageH,
      w: w / imageW,
      h: h / imageH,
      score: Math.min(1, score),
    });
  }
  return boxes;
}

async function detect(id, url) {
  const session = await getSession();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load image for detection (HTTP ${res.status})`);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const width = bitmap.width;
  const height = bitmap.height;
  const tiles = tileGrid(width, height);

  const canvas = new OffscreenCanvas(INPUT, INPUT);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const inputName = session.inputNames[0];
  const boxes = [];

  try {
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      self.postMessage({ id, type: 'progress', done: i, total: tiles.length });
      const sx = tile.fx * width;
      const sy = tile.fy * height;
      const sw = tile.fw * width;
      const sh = tile.fh * height;
      const scale = Math.min(INPUT / sw, INPUT / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      const dx = (INPUT - dw) / 2;
      const dy = (INPUT - dh) / 2;

      ctx.fillStyle = 'rgb(114,114,114)';
      ctx.fillRect(0, 0, INPUT, INPUT);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, sx, sy, sw, sh, dx, dy, dw, dh);
      const rgba = ctx.getImageData(0, 0, INPUT, INPUT).data;

      const tensorData = new Float32Array(3 * INPUT * INPUT);
      const plane = INPUT * INPUT;
      for (let p = 0, q = 0; p < plane; p++, q += 4) {
        tensorData[p] = rgba[q] / 255;
        tensorData[plane + p] = rgba[q + 1] / 255;
        tensorData[2 * plane + p] = rgba[q + 2] / 255;
      }

      const feeds = { [inputName]: new ort.Tensor('float32', tensorData, [1, 3, INPUT, INPUT]) };
      const outputs = await session.run(feeds);
      const out = outputs[session.outputNames[0]];
      tile.letterbox = { dx, dy, scale };
      boxes.push(...decodeTile(out.data, out.dims, tile, width, height));
    }
  } finally {
    bitmap.close?.();
  }

  const kept = nms(boxes, NMS_IOU).map((b) => ({
    x: b.x,
    y: b.y,
    w: b.w,
    h: b.h,
    score: b.score,
  }));
  self.postMessage({ id, ok: true, boxes: kept, width, height, tiles: tiles.length });
}

let queue = Promise.resolve();

self.onmessage = (event) => {
  const msg = event.data || {};
  if (!msg.id || msg.type !== 'detect') return;
  queue = queue
    .then(() => detect(msg.id, msg.url))
    .catch((err) => {
      console.warn('[bird-detect] failed:', err?.message || err);
      self.postMessage({ id: msg.id, ok: false, error: err?.message || String(err) });
    });
};
