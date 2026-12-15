#!/usr/bin/env node
'use strict';

/**
 * Checks whether Nikon HE/HE* NEF decoding support has reached LibRaw and/or
 * libraw-wasm yet. EditAWr currently falls back to the embedded JPEG preview
 * for these files; this script tells us when a real RAW decode path is
 * available so the fallback can be revisited.
 *
 * Used by .github/workflows/he-support-check.yml (daily + manual) and can be
 * run locally with `npm run check:he-support`.
 *
 * Network failures are reported but never fail the run: this is a monitoring
 * check, not a build gate.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const LIBRAW_WASM_REPO = 'https://raw.githubusercontent.com/ybouane/LibRaw-Wasm';
const LIBRAW_REPO = 'https://raw.githubusercontent.com/LibRaw/LibRaw';
const LIBRAW_RELEASES_API = 'https://api.github.com/repos/LibRaw/LibRaw/releases/latest';
const NPM_LATEST_API = 'https://registry.npmjs.org/libraw-wasm/latest';

const warnings = [];

async function fetchText(url, { allow404 = false } = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'editawr-he-support-check' },
  });
  if (res.status === 404 && allow404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function tryFetchText(url, opts) {
  try {
    return await fetchText(url, opts);
  } catch (err) {
    warnings.push(`${url}: ${err.message}`);
    return null;
  }
}

async function librawHasHe(tag) {
  const text = await tryFetchText(`${LIBRAW_REPO}/${tag}/src/decoders/nikonhe.cpp`, {
    allow404: true,
  });
  return text !== null;
}

/** Extract the LibRaw ref (`git clone --branch <ref>`) from a libraw-wasm ref. */
async function librawPinForRef(ref) {
  const script = await tryFetchText(`${LIBRAW_WASM_REPO}/${ref}/compileLibraw.sh`, {
    allow404: true,
  });
  if (!script) return null;
  const match = script.match(
    /git clone[^\n]*--branch\s+([^\s]+)[^\n]*https:\/\/github\.com\/LibRaw\/LibRaw(?:\.git)?/,
  );
  return match ? match[1] : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function bundledLibrawWasmVersion() {
  const rootPkg = readJson(path.join(root, 'package.json'));
  const spec = rootPkg?.dependencies?.['libraw-wasm'] || '';
  const lock = readJson(path.join(root, 'package-lock.json'));
  const fromLock =
    lock?.packages?.['node_modules/libraw-wasm']?.version ||
    lock?.dependencies?.['libraw-wasm']?.version;
  if (fromLock) return fromLock;
  const installed = readJson(path.join(root, 'node_modules/libraw-wasm/package.json'));
  if (installed?.version) return installed.version;
  const cleaned = spec.replace(/^[\^~>=<\s]+/, '');
  return cleaned || null;
}

async function checkLibrawWasmVersion(version, label) {
  const result = {
    label,
    version,
    pin: null,
    hasHe: false,
  };
  if (!version) return result;
  const pin = await librawPinForRef(`v${version}`);
  const resolvedPin = pin || (await librawPinForRef(version));
  result.pin = resolvedPin;
  if (resolvedPin) result.hasHe = await librawHasHe(resolvedPin);
  return result;
}

async function main() {
  const bundledVersion = bundledLibrawWasmVersion();

  let npmLatestVersion = null;
  try {
    const latest = JSON.parse(await fetchText(NPM_LATEST_API));
    npmLatestVersion = latest?.version || null;
  } catch (err) {
    warnings.push(`${NPM_LATEST_API}: ${err.message}`);
  }

  let latestLibrawRelease = null;
  try {
    const latest = JSON.parse(await fetchText(LIBRAW_RELEASES_API));
    latestLibrawRelease = latest?.tag_name || null;
  } catch (err) {
    warnings.push(`${LIBRAW_RELEASES_API}: ${err.message}`);
  }

  const bundled = await checkLibrawWasmVersion(bundledVersion, 'Bundled libraw-wasm');
  const latestPackage = npmLatestVersion
    ? await checkLibrawWasmVersion(npmLatestVersion, 'Latest npm libraw-wasm')
    : null;

  const mainPin = await librawPinForRef('main');
  const wasmMain = {
    label: 'libraw-wasm main',
    pin: mainPin,
    hasHe: mainPin ? await librawHasHe(mainPin) : false,
  };

  const latestReleaseHasHe = latestLibrawRelease
    ? await librawHasHe(latestLibrawRelease)
    : false;
  const masterHasHe = await librawHasHe('master');

  // Actionable = a published LibRaw release or a libraw-wasm build (npm or
  // main) already contains the HE decoder. LibRaw master alone is reported as
  // "in progress" because no WASM package can consume it yet.
  const available =
    bundled.hasHe ||
    latestReleaseHasHe ||
    !!latestPackage?.hasHe ||
    wasmMain.hasHe;

  const yesNo = (v) => (v ? 'yes' : 'no');
  const versions = {
    bundled_libraw_wasm: bundled.version || 'unknown',
    bundled_libraw_pin: bundled.pin || 'unknown',
    latest_npm_libraw_wasm: latestPackage?.version || 'unknown',
    latest_npm_libraw_pin: latestPackage?.pin || 'unknown',
    libraw_wasm_main_pin: wasmMain.pin || 'unknown',
    latest_libraw_release: latestLibrawRelease || 'unknown',
    libraw_master: 'yes',
  };

  const lines = [];
  lines.push(`# LibRaw HE/HE* support check — ${new Date().toISOString().slice(0, 10)}`);
  lines.push('');
  lines.push(
    `- **Bundled libraw-wasm**: ${versions.bundled_libraw_wasm} (pins LibRaw ${versions.bundled_libraw_pin}) → HE decode: **${yesNo(bundled.hasHe)}**`,
  );
  if (latestPackage) {
    lines.push(
      `- **Latest npm libraw-wasm**: ${latestPackage.version} (pins LibRaw ${latestPackage.pin || 'unknown'}) → HE decode: **${yesNo(latestPackage.hasHe)}**`,
    );
  } else {
    lines.push('- **Latest npm libraw-wasm**: could not determine');
  }
  lines.push(
    `- **libraw-wasm main**: pins LibRaw ${versions.libraw_wasm_main_pin} → HE decode: **${yesNo(wasmMain.hasHe)}**`,
  );
  lines.push(
    `- **Latest LibRaw release**: ${latestLibrawRelease || 'unknown'} → HE decode: **${yesNo(latestReleaseHasHe)}**`,
  );
  lines.push(`- **LibRaw master**: HE decode: **${yesNo(masterHasHe)}**`);
  lines.push('');

  if (available) {
    lines.push(
      '**HE/HE* decoding support is available in a shipped build.** Upgrade libraw-wasm, run `npm run vendor`, and revisit the `HE_COMPRESSION` fail-fast in `src/renderer/workers/raw-worker.js`.',
    );
  } else if (masterHasHe) {
    lines.push(
      '**Waiting:** LibRaw master has the HE/HE* decoder, but it has not reached a LibRaw release or a libraw-wasm build yet.',
    );
  } else {
    lines.push('**Waiting:** no LibRaw release or libraw-wasm build contains HE/HE* decoding yet.');
  }

  if (warnings.length) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of warnings) lines.push(`- ${w}`);
  }

  const report = `${lines.join('\n')}\n`;
  process.stdout.write(report);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (process.env.HE_REPORT_PATH) {
    fs.writeFileSync(process.env.HE_REPORT_PATH, report);
  }
  if (process.env.GITHUB_OUTPUT) {
    const outputs = {
      available: String(available),
      bundled_has_he: String(bundled.hasHe),
      master_has_he: String(masterHasHe),
      latest_release_has_he: String(latestReleaseHasHe),
      ...versions,
    };
    const text = Object.entries(outputs)
      .map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`)
      .join('\n');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${text}\n`);
  }
}

main().catch((err) => {
  console.error(`[check-he-support] ${err.stack || err.message}`);
  process.exitCode = 1;
});
