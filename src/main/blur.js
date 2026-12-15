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
function laplacianVariance(gray, width, height) {
  if (!gray || width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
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

/**
 * Compute a sharpness score for an image file/buffer.
 * Higher is sharper; blurry images fall below the threshold.
 */
async function sharpnessScore(input, { size = ANALYSIS_EDGE } = {}) {
  const { data, info } = await sharp(input, { failOn: 'none' })
    .rotate()
    .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    score: laplacianVariance(data, info.width, info.height),
    width: info.width,
    height: info.height,
  };
}

async function analyzeImage(input, threshold, opts = {}) {
  const th = normalizeThreshold(threshold, opts.sensitivity);
  const { score, width, height } = await sharpnessScore(input, opts);
  return { score, width, height, blurry: score < th, threshold: th };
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
  sharpnessScore,
  analyzeImage,
  findBlurryPhotos,
};
