'use strict';

/**
 * Blur detection for library photos.
 *
 * A small grayscale copy (the cached 384 px thumbnail) is scored with the
 * variance of the 4-neighbour Laplacian. Sharp photos have strong local
 * contrast everywhere, so their Laplacian variance is high; out-of-focus or
 * motion-blurred photos have mostly smooth gradients and score low.
 *
 * The score is intentionally threshold-based rather than absolute: a sharp
 * photo of a clear sky can score low too, so the UI offers three sensitivity
 * presets and only the current view is scanned.
 */
const fsp = require('node:fs/promises');
const sharp = require('sharp');

const { safeJoin } = require('./util');

const ANALYSIS_EDGE = 384;
const BLUR_THRESHOLDS = {
  lenient: 10,
  balanced: 25,
  strict: 60,
};
const DEFAULT_SENSITIVITY = 'balanced';

function normalizeThreshold(value, sensitivity) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  return BLUR_THRESHOLDS[sensitivity] ?? BLUR_THRESHOLDS[DEFAULT_SENSITIVITY];
}

/** Variance of the 4-neighbour Laplacian over an 8-bit grayscale buffer. */
function laplacianVariance(gray, width, height, rect = null) {
  if (!gray || width < 3 || height < 3) return 0;
  let x0 = 1;
  let y0 = 1;
  let x1 = width - 1;
  let y1 = height - 1;
  if (rect) {
    x0 = Math.max(1, Math.floor(rect.x0 ?? 0));
    y0 = Math.max(1, Math.floor(rect.y0 ?? 0));
    x1 = Math.min(width - 1, Math.ceil(rect.x1 ?? width));
    y1 = Math.min(height - 1, Math.ceil(rect.y1 ?? height));
  }
  if (x1 <= x0 || y1 <= y0) return 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const i = row + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  const variance = sumSq / n - mean * mean;
  return Math.max(0, variance);
}

const SUBJECT_CELL = 16;
const CENTER_SQUARE = 0.6;

function centerSquare(width, height) {
  const side = Math.max(3, Math.floor(Math.min(width, height) * CENTER_SQUARE));
  const x0 = Math.max(0, Math.floor((width - side) / 2));
  const y0 = Math.max(0, Math.floor((height - side) / 2));
  return { x0, y0, x1: Math.min(width, x0 + side), y1: Math.min(height, y0 + side) };
}

/**
 * Pick where to measure focus:
 *   - sparse high-detail cells (subject on a mostly empty background) -> subject box
 *   - detail spread across the frame (fully filled image) -> center square
 */
function detectFocusRegion(gray, width, height) {
  const fallback = { mode: 'center', rect: centerSquare(width, height) };
  if (width < 16 || height < 16) return fallback;
  const cols = Math.ceil(width / SUBJECT_CELL);
  const rows = Math.ceil(height / SUBJECT_CELL);
  const cells = [];
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const xa = Math.max(1, cx * SUBJECT_CELL);
      const xb = Math.min(width - 1, (cx + 1) * SUBJECT_CELL);
      const ya = Math.max(1, cy * SUBJECT_CELL);
      const yb = Math.min(height - 1, (cy + 1) * SUBJECT_CELL);
      let sum = 0;
      let n = 0;
      for (let y = ya; y < yb; y++) {
        for (let x = xa; x < xb; x++) {
          const i = y * width + x;
          const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
          sum += lap * lap;
          n++;
        }
      }
      cells.push({ cx, cy, energy: n ? sum / n : 0 });
    }
  }
  const sorted = cells.map((c) => c.energy).sort((a, b) => a - b);
  const quantile = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  const median = quantile(0.5);
  const p98 = quantile(0.98);
  const threshold = median + Math.max(1, 0.12 * (p98 - median));
  let highCount = 0;
  let minCx = cols;
  let maxCx = -1;
  let minCy = rows;
  let maxCy = -1;
  for (const cell of cells) {
    if (cell.energy < threshold || cell.energy <= 1) continue;
    highCount++;
    if (cell.cx < minCx) minCx = cell.cx;
    if (cell.cx > maxCx) maxCx = cell.cx;
    if (cell.cy < minCy) minCy = cell.cy;
    if (cell.cy > maxCy) maxCy = cell.cy;
  }
  if (!highCount || highCount / cells.length > 0.45) return fallback;
  minCx = Math.max(0, minCx - 1);
  minCy = Math.max(0, minCy - 1);
  maxCx = Math.min(cols - 1, maxCx + 1);
  maxCy = Math.min(rows - 1, maxCy + 1);
  const rect = {
    x0: minCx * SUBJECT_CELL,
    y0: minCy * SUBJECT_CELL,
    x1: Math.min(width, (maxCx + 1) * SUBJECT_CELL),
    y1: Math.min(height, (maxCy + 1) * SUBJECT_CELL),
  };
  if (rect.x1 - rect.x0 < 12 || rect.y1 - rect.y0 < 12) return fallback;
  return { mode: 'subject', rect };
}

/**
 * Compute a sharpness score for an image file/buffer.
 * Higher is sharper; blurry images fall below the threshold. The score is
 * measured over the detected subject box, or the center square when detail
 * spans the frame, so empty backgrounds don't dilute the result.
 */
async function sharpnessScore(input, { size = ANALYSIS_EDGE } = {}) {
  const { data, info } = await sharp(input, { failOn: 'none' })
    .rotate()
    .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const focus = detectFocusRegion(data, info.width, info.height);
  return {
    score: laplacianVariance(data, info.width, info.height, focus.rect),
    globalScore: laplacianVariance(data, info.width, info.height),
    focus: focus.mode,
    region: focus.rect,
    width: info.width,
    height: info.height,
  };
}

async function analyzeImage(input, threshold, opts = {}) {
  const th = normalizeThreshold(threshold, opts.sensitivity);
  const metrics = await sharpnessScore(input, opts);
  return { ...metrics, blurry: metrics.score < th, threshold: th };
}

function progressPayload(summary, current = null) {
  return {
    done: summary.processed,
    total: summary.total,
    scanned: summary.scanned,
    blurry: summary.blurry,
    flagged: summary.flagged,
    alreadyRejected: summary.alreadyRejected,
    skippedPicked: summary.skippedPicked,
    skipped: summary.skipped,
    failed: summary.failed,
    cancelled: summary.cancelled,
    threshold: summary.threshold,
    current,
  };
}

/**
 * Analyze `rels` in the library and mark blurry photos as rejected.
 * Reuses/creates the cached 384 px thumbnails so grid thumbnails are not
 * duplicated and RAW files only read their embedded JPEG preview.
 */
async function findBlurryPhotos({
  library,
  thumbs,
  rels,
  threshold,
  sensitivity,
  skipPicked = true,
  concurrency = 2,
  onProgress,
  isCancelled,
  saveEvery = 25,
} = {}) {
  const th = normalizeThreshold(threshold, sensitivity);
  const list = Array.from(new Set((rels || []).filter((r) => typeof r === 'string' && r)));
  const summary = {
    total: list.length,
    processed: 0,
    scanned: 0,
    blurry: 0,
    flagged: 0,
    alreadyRejected: 0,
    skippedPicked: 0,
    skipped: 0,
    failed: 0,
    cancelled: false,
    reset: 0,
    threshold: th,
    results: [],
  };
  if (!library || !thumbs || !list.length) return summary;

  const emit = (current = null) => {
    if (!onProgress) return;
    try {
      onProgress(progressPayload(summary, current));
    } catch (err) {
      console.warn('[blur] progress listener failed', err.message);
    }
  };

  const cancelled = () => {
    if (summary.cancelled) return true;
    let stop = false;
    try {
      stop = !!(isCancelled && isCancelled());
    } catch {
      stop = false;
    }
    if (stop) summary.cancelled = true;
    return stop;
  };

  let cursor = 0;
  let unsaved = 0;
  const flush = async () => {
    if (!unsaved) return;
    unsaved = 0;
    try {
      await library.catalog.save();
    } catch (err) {
      console.warn('[blur] catalog save failed', err.message);
    }
  };

  // A repeat scan of the same view replaces previous blur-based rejections.
  // Entries tagged by this detector are cleared, as are legacy rejects written
  // before blurRejected existed (undefined marker). Rejects explicitly marked
  // as manual (blurRejected === false) are preserved.
  for (const rel of list) {
    const entry = library.catalog.get(rel);
    if (!entry) continue;
    const legacyBlurReject = entry.flag === 'rejected' && entry.blurRejected === undefined;
    if (!entry.blurRejected && !legacyBlurReject) continue;
    const patch = { blurRejected: false };
    if (entry.flag === 'rejected') patch.flag = null;
    await library.update(rel, patch, { persist: false });
    summary.reset++;
    unsaved++;
    if (unsaved >= saveEvery) await flush();
  }

  emit();
  const worker = async () => {
    while (!cancelled()) {
      const idx = cursor++;
      if (idx >= list.length) return;
      const rel = list[idx];
      let currentRel = rel;
      try {
        const entry = library.catalog.get(rel);
        if (!entry || entry.missing) {
          summary.skipped++;
          continue;
        }
        if (skipPicked && entry.flag === 'picked') {
          summary.skippedPicked++;
          continue;
        }
        const abs = safeJoin(library.root, rel);
        const st = await fsp.stat(abs);
        const thumb = await thumbs.get(
          { file: abs, mtimeMs: st.mtimeMs, size: st.size, raw: !!entry.isRaw },
          ANALYSIS_EDGE,
        );
        const res = await sharpnessScore(thumb.path);
        summary.scanned++;
        if (res.score < th) {
          summary.blurry++;
          if (entry.flag === 'rejected') {
            summary.alreadyRejected++;
          } else {
            await library.update(rel, { flag: 'rejected', blurRejected: true }, { persist: false });
            summary.flagged++;
            unsaved++;
            if (unsaved >= saveEvery) await flush();
          }
          summary.results.push({
            rel,
            score: Math.round(res.score * 10) / 10,
            width: res.width,
            height: res.height,
          });
        }
      } catch (err) {
        summary.failed++;
        console.warn('[blur] failed to analyze', currentRel, err.message);
      } finally {
        summary.processed++;
        emit(currentRel);
      }
    }
  };

  const workerCount = Math.max(1, Math.min(4, Number(concurrency) || 2, list.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (cancelled()) summary.cancelled = true;
  await flush();
  emit();
  return summary;
}

module.exports = {
  ANALYSIS_EDGE,
  BLUR_THRESHOLDS,
  DEFAULT_SENSITIVITY,
  normalizeThreshold,
  laplacianVariance,
  detectFocusRegion,
  sharpnessScore,
  analyzeImage,
  findBlurryPhotos,
};
