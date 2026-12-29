'use strict';

/**
 * Copies third-party browser assets from node_modules into src/renderer/vendor
 * so they can be served by the app:// protocol (and shipped in a packaged app).
 * Also downloads the bird-detection model (pinned by SHA-256).
 * Run automatically on npm install and before `npm start`.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');

// Directory copies: [from, to, optional allowlist of filenames]
const copies = [
  ['node_modules/libraw-wasm/dist', 'src/renderer/vendor/libraw'],
  [
    'node_modules/onnxruntime-web/dist',
    'src/renderer/vendor/ort',
    ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'],
  ],
];

// Remote model assets: { url, to, sha256 }
const downloads = [
  {
    url: 'https://huggingface.co/aaurelions/yolo11n.onnx/resolve/main/yolo11n.onnx',
    to: 'src/renderer/vendor/detector/yolo11n.onnx',
    sha256: '5ad2aa77f7f678c06880f024444cb02f5eb53f991b4a64c819805c6c701fc9b8',
  },
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let changed = 0;
for (const [from, to, allow] of copies) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  if (!fs.existsSync(src)) {
    console.warn(`[vendor] missing ${from} — run npm install`);
    continue;
  }
  fs.mkdirSync(dst, { recursive: true });
  const names = allow || fs.readdirSync(src);
  for (const name of names) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (!fs.existsSync(s) || !fs.statSync(s).isFile()) continue;
    const a = fs.statSync(s);
    const b = fs.existsSync(d) ? fs.statSync(d) : null;
    if (b && b.size === a.size && b.mtimeMs >= a.mtimeMs) continue;
    fs.copyFileSync(s, d);
    changed++;
  }
}

(async () => {
  // Remove retired model files so they do not linger in packaged builds.
  for (const stale of ['src/renderer/vendor/detector/yolov8n.onnx']) {
    fs.rmSync(path.join(root, stale), { force: true });
  }
  for (const item of downloads) {
    const dst = path.join(root, item.to);
    if (fs.existsSync(dst)) {
      const existing = fs.readFileSync(dst);
      if (sha256(existing) === item.sha256) continue;
      console.warn(`[vendor] ${item.to} checksum mismatch — re-downloading`);
      fs.rmSync(dst, { force: true });
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const res = await fetch(item.url, { headers: { 'user-agent': 'editawr-vendor' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (sha256(buf) !== item.sha256) throw new Error('checksum mismatch');
      const tmp = `${dst}.download`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dst);
      changed++;
      console.log(`[vendor] downloaded ${item.to} (${(buf.length / 1048576).toFixed(1)} MB)`);
    } catch (err) {
      console.warn(`[vendor] could not download ${item.to}: ${err.message}`);
    }
  }
  console.log(`[vendor] synced ${copies.length} package(s), ${changed} file(s) updated`);
})();
