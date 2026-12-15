'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const {
  BLUR_THRESHOLDS,
  normalizeThreshold,
  laplacianVariance,
  sharpnessScore,
  analyzeImage,
  findBlurryPhotos,
} = require('../src/main/blur');
const { Library } = require('../src/main/library');
const { Thumbs } = require('../src/main/thumbs');

function checkerBuffer(width = 600, height = 450, cell = 5) {
  const buf = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const on = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 === 0;
      const v = on ? 245 : 15;
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
    }
  }
  return buf;
}

async function makeSharpAndBlurry() {
  const raw = checkerBuffer();
  const sharpBuf = await sharp(raw, { raw: { width: 600, height: 450, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const blurryBuf = await sharp(sharpBuf).blur(4).jpeg({ quality: 95 }).toBuffer();
  return { sharpBuf, blurryBuf };
}

test('blur: laplacianVariance is zero on flat images and high on edges', () => {
  const flat = Buffer.alloc(20 * 20, 128);
  assert.equal(laplacianVariance(flat, 20, 20), 0);
  const grid = Buffer.alloc(20 * 20);
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 20; x++) grid[y * 20 + x] = (x + y) % 2 ? 255 : 0;
  }
  assert.ok(laplacianVariance(grid, 20, 20) > 1000);
});

test('blur: sensitivity presets map to thresholds', () => {
  assert.equal(normalizeThreshold(undefined, 'lenient'), BLUR_THRESHOLDS.lenient);
  assert.equal(normalizeThreshold(undefined, 'strict'), BLUR_THRESHOLDS.strict);
  assert.equal(normalizeThreshold(42, 'lenient'), 42);
  assert.equal(normalizeThreshold(undefined, 'unknown'), BLUR_THRESHOLDS.balanced);
});

test('blur: sharpnessScore separates sharp from blurred images', async () => {
  const { sharpBuf, blurryBuf } = await makeSharpAndBlurry();
  const sharpScore = await sharpnessScore(sharpBuf);
  const blurryScore = await sharpnessScore(blurryBuf);
  assert.ok(sharpScore.score > blurryScore.score * 5, `sharp ${sharpScore.score} vs blurry ${blurryScore.score}`);
  assert.ok((await analyzeImage(sharpBuf, BLUR_THRESHOLDS.balanced)).blurry === false);
  assert.ok((await analyzeImage(blurryBuf, BLUR_THRESHOLDS.balanced)).blurry === true);
});

test('blur: focuses on a subject on a mostly empty background', async () => {
  const bg = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#8a9aa8' } })
    .jpeg()
    .toBuffer();
  const subject = await sharp(checkerBuffer(200, 160, 5), { raw: { width: 200, height: 160, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const subjectBlur = await sharp(subject).blur(4).jpeg({ quality: 95 }).toBuffer();
  const sharpComposite = await sharp(bg).composite([{ input: subject, left: 500, top: 80 }]).jpeg({ quality: 95 }).toBuffer();
  const blurComposite = await sharp(bg).composite([{ input: subjectBlur, left: 500, top: 80 }]).jpeg({ quality: 95 }).toBuffer();

  const sharpAnalysis = await analyzeImage(sharpComposite, BLUR_THRESHOLDS.balanced);
  const blurAnalysis = await analyzeImage(blurComposite, BLUR_THRESHOLDS.balanced);
  assert.equal(sharpAnalysis.focus, 'subject');
  assert.equal(sharpAnalysis.blurry, false);
  assert.equal(blurAnalysis.blurry, true);
  assert.ok(sharpAnalysis.score > blurAnalysis.score * 5, `sharp ${sharpAnalysis.score} vs blurry ${blurAnalysis.score}`);
  assert.ok(sharpAnalysis.score > sharpAnalysis.globalScore * 2, 'subject score should not be diluted by the empty background');
});

test('blur: uses a center square when detail fills the frame', async () => {
  const raw = checkerBuffer(800, 600, 5);
  const fullSharp = await sharp(raw, { raw: { width: 800, height: 600, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const fullBlur = await sharp(fullSharp).blur(4).jpeg({ quality: 95 }).toBuffer();
  const sharpAnalysis = await analyzeImage(fullSharp, BLUR_THRESHOLDS.balanced);
  const blurAnalysis = await analyzeImage(fullBlur, BLUR_THRESHOLDS.balanced);
  assert.equal(sharpAnalysis.focus, 'center');
  assert.equal(sharpAnalysis.blurry, false);
  assert.equal(blurAnalysis.blurry, true);
  assert.ok(sharpAnalysis.score > blurAnalysis.score * 5, `sharp ${sharpAnalysis.score} vs blurry ${blurAnalysis.score}`);
});

test('blur: findBlurryPhotos flags blurry photos and skips picks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editawr-blur-'));
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const { sharpBuf, blurryBuf } = await makeSharpAndBlurry();
  fs.writeFileSync(path.join(libDir, 'sharp.jpg'), sharpBuf);
  fs.writeFileSync(path.join(libDir, 'blurry.jpg'), blurryBuf);
  fs.writeFileSync(path.join(libDir, 'picked-blurry.jpg'), blurryBuf);

  const thumbs = new Thumbs({ thumbDir: path.join(dir, 't'), previewDir: path.join(dir, 'p') });
  const lib = new Library({
    root: libDir,
    userDataDir: path.join(dir, 'data'),
    thumbs,
    lazyThumbs: true,
    scanSubfolders: true,
  });
  await lib.open();
  await lib.scan();
  await lib.update('picked-blurry.jpg', { flag: 'picked' });

  const summary = await findBlurryPhotos({
    library: lib,
    thumbs,
    rels: ['sharp.jpg', 'blurry.jpg', 'picked-blurry.jpg'],
    threshold: BLUR_THRESHOLDS.balanced,
    skipPicked: true,
    concurrency: 2,
  });

  assert.equal(summary.total, 3);
  assert.equal(summary.scanned, 2);
  assert.equal(summary.blurry, 1);
  assert.equal(summary.flagged, 1);
  assert.equal(summary.skippedPicked, 1);
  assert.equal(summary.failed, 0);
  assert.equal(lib.catalog.get('sharp.jpg').flag, undefined);
  assert.equal(lib.catalog.get('blurry.jpg').flag, 'rejected');
  assert.equal(lib.catalog.get('picked-blurry.jpg').flag, 'picked');
  await lib.close();

  const lib2 = new Library({
    root: libDir,
    userDataDir: path.join(dir, 'data'),
    thumbs,
    lazyThumbs: true,
    scanSubfolders: true,
  });
  await lib2.open();
  assert.equal(lib2.catalog.get('blurry.jpg').flag, 'rejected');
  await lib2.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
});

test('blur: repeat scan resets previous blur rejects but keeps manual flags', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editawr-blur-rerun-'));
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const { sharpBuf, blurryBuf } = await makeSharpAndBlurry();
  fs.writeFileSync(path.join(libDir, 'sharp.jpg'), sharpBuf);
  fs.writeFileSync(path.join(libDir, 'blurry.jpg'), blurryBuf);
  fs.writeFileSync(path.join(libDir, 'manual.jpg'), blurryBuf);
  const thumbs = new Thumbs({ thumbDir: path.join(dir, 't'), previewDir: path.join(dir, 'p') });
  const lib = new Library({
    root: libDir,
    userDataDir: path.join(dir, 'data'),
    thumbs,
    lazyThumbs: true,
  });
  await lib.open();
  await lib.scan();
  await lib.update('manual.jpg', { flag: 'rejected' });

  const rels = ['sharp.jpg', 'blurry.jpg', 'manual.jpg'];
  // First pass flags everything sharp and blurry alike.
  const first = await findBlurryPhotos({ library: lib, thumbs, rels, threshold: 1e9 });
  assert.equal(first.flagged, 2);
  assert.equal(first.reset, 0);
  assert.equal(lib.catalog.get('sharp.jpg').flag, 'rejected');
  assert.equal(lib.catalog.get('sharp.jpg').blurRejected, true);
  assert.equal(lib.catalog.get('manual.jpg').blurRejected, false);

  // Second pass with a stricter threshold clears only the prior blur-based reject.
  const second = await findBlurryPhotos({ library: lib, thumbs, rels, threshold: BLUR_THRESHOLDS.balanced });
  assert.equal(second.reset, 2);
  assert.equal(second.flagged, 1);
  assert.equal(second.alreadyRejected, 1);
  assert.equal(lib.catalog.get('sharp.jpg').flag, null);
  assert.equal(lib.catalog.get('sharp.jpg').blurRejected, false);
  assert.equal(lib.catalog.get('blurry.jpg').flag, 'rejected');
  assert.equal(lib.catalog.get('blurry.jpg').blurRejected, true);
  assert.equal(lib.catalog.get('manual.jpg').flag, 'rejected');
  assert.equal(lib.catalog.get('manual.jpg').blurRejected, false);
  await lib.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
});

test('blur: repeat scan resets legacy rejects written before blurRejected existed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editawr-blur-legacy-'));
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const { sharpBuf, blurryBuf } = await makeSharpAndBlurry();
  fs.writeFileSync(path.join(libDir, 'sharp.jpg'), sharpBuf);
  fs.writeFileSync(path.join(libDir, 'blurry.jpg'), blurryBuf);
  const thumbs = new Thumbs({ thumbDir: path.join(dir, 't'), previewDir: path.join(dir, 'p') });
  const lib = new Library({
    root: libDir,
    userDataDir: path.join(dir, 'data'),
    thumbs,
    lazyThumbs: true,
  });
  await lib.open();
  await lib.scan();
  // Simulate catalog entries from the pre-marker implementation.
  for (const rel of ['sharp.jpg', 'blurry.jpg']) {
    lib.catalog.patch(rel, { flag: 'rejected' });
    delete lib.catalog.get(rel).blurRejected;
  }
  const summary = await findBlurryPhotos({
    library: lib,
    thumbs,
    rels: ['sharp.jpg', 'blurry.jpg'],
    threshold: BLUR_THRESHOLDS.balanced,
  });
  assert.equal(summary.reset, 2);
  assert.equal(summary.flagged, 1);
  assert.equal(lib.catalog.get('sharp.jpg').flag, null);
  assert.equal(lib.catalog.get('sharp.jpg').blurRejected, false);
  assert.equal(lib.catalog.get('blurry.jpg').flag, 'rejected');
  assert.equal(lib.catalog.get('blurry.jpg').blurRejected, true);
  await lib.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
});

test('blur: findBlurryPhotos counts already rejected photos without rewriting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editawr-blur-rej-'));
  const libDir = path.join(dir, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const { blurryBuf } = await makeSharpAndBlurry();
  fs.writeFileSync(path.join(libDir, 'blurry.jpg'), blurryBuf);
  const thumbs = new Thumbs({ thumbDir: path.join(dir, 't'), previewDir: path.join(dir, 'p') });
  const lib = new Library({
    root: libDir,
    userDataDir: path.join(dir, 'data'),
    thumbs,
    lazyThumbs: true,
  });
  await lib.open();
  await lib.scan();
  await lib.update('blurry.jpg', { flag: 'rejected' });
  const summary = await findBlurryPhotos({
    library: lib,
    thumbs,
    rels: ['blurry.jpg'],
    threshold: BLUR_THRESHOLDS.balanced,
  });
  assert.equal(summary.blurry, 1);
  assert.equal(summary.flagged, 0);
  assert.equal(summary.alreadyRejected, 1);
  await lib.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
});
