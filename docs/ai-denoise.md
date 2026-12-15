# AI denoise (NAFNet) — deferred plan and notes

> **Status (Dec 2026): removed from the app; deferred until LibRaw supports
> Nikon HE/HE\* demosaicing.** All Z50II NEFs in the current library are
> HE/HE\*, so edits operate on the embedded JPEG preview rather than raw data.
> Comparing denoisers on that preview is not representative of RAW denoising.
> The implementation described below (NAFNet worker, ORT WebGPU runtime,
> `aiDenoise` slider, vendored model/ORT assets, and the earlier classical
> wavelet denoise) has been deleted from the codebase and `onnxruntime-web`
> uninstalled. `scripts/check-he-support.js` / the scheduled workflow track
> when a shipped LibRaw build supports HE/HE\*. Restore this plan from git
> history when that happens, and prioritize raw-domain denoising (before
> demosaic/tone mapping) over preview JPEG cleanup.

This document records the first AI-denoise integration, what was measured, and
the fallback plan for when denoise is revisited on real RAW data.

## Previous integration (removed — kept as reference)

- **Model**: NAFNet-SIDD-width32 (MIT) exported to ONNX, fixed input
  `1×3×256×256` float32 RGB in `[0,1]` (sRGB display values), output
  `1×3×256×256`. We use the OpenVINO/LiteRT ONNX export:
  `mlboydaisuke/NAFNet-SIDD-width32-OpenVINO/nafnet_sidd_width32_fp16.onnx`
  (118 MB, SHA-256 `a9ca2668…dc069a`). License chain: NAFNet MIT →
  `litert-community/NAFNet-SIDD-width32-LiteRT` MIT → HF export MIT.
- **Runtime**: `onnxruntime-web@1.31.1` WebGPU bundle
  (`ort.webgpu.min.mjs` + `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`,
  ~27 MB wasm). `scripts/vendor.js` copies those files and downloads the model
  into `src/renderer/vendor/ort/` (git-ignored). The packaged app excludes the
  full `onnxruntime-web` npm package (`electron-builder.yml`).
- **Worker**: `src/renderer/workers/ai-denoise-worker.js` owns the ORT session
  and tile loop; client wrapper `src/renderer/js/ai.js`.
  - Tries the `webgpu` execution provider, falls back to `wasm` (single thread,
    since the app is not cross-origin isolated).
  - Tiles at the model's 256 px, stride 224 (32 px overlap) with a 16 px
    feathered blend, clamped border sampling, and coalesced accumulate buffer.
  - Progress messages per tile; newest job wins (older jobs cancelled between
    tiles).
- **Pipeline hook**: `GLPipeline` (`src/renderer/js/gl.js`) gained an offscreen
  pass-1 snapshot (`renderPointPass` / `readTargetPixels`) and an AI texture
  (`setAiPixels`). Pass 2 samples `uAiTex` and blends `mix(original, ai,
  aiDenoise/100)`, then runs clarity/texture/sharpening as usual. The old
  classical wavelet/chroma denoiser (and its `Denoise`, `Denoise Detail` and
  `Color Noise` sliders) was removed when NAFNet landed; old saved edits with
  those keys are ignored by `normalizeEdits`.
- **Editor**: `aiDenoise` (0–100, Detail panel, tag `NAFNet`) triggers
  inference on the current developed preview after edits settle (debounced).
  Any pass-1 edit (WB, exposure, tone, colour), crop/rotation, zoom/pan, canvas
  resize, or source change invalidates the cache key and recomputes. While
  dragging, the preview stays undenoised; the AI result is applied when ready.
  Export runs the same path at export resolution with progress in the loading
  overlay.
- **UX copy**: the Detail panel now has a single `AI Denoise` slider (tag
  `NAFNet`); the detail-panel hint and in-app help describe NAFNet. If the model
  file is missing, the status line says so and the rest of the editor works.

## Measured performance (dev machine)

Apple A18 Pro (Metal 4), Electron 45 / Chromium 156, WebGPU EP, single job:

| Step | Time |
|---|---|
| Worker ORT init + model load (first use) | ~1.2–1.8 s |
| First 256×256 tile (warm-up) | ~300 ms |
| Subsequent 256×256 tile | ~170 ms |
| Preview at ~2.6 MP (fit view, ~48–63 tiles) | ~8–11 s |
| 24 MP export (~330 tiles) | ~55–60 s |

Per-tile cost dominates; tiling overlap adds ~15–25%. On a desktop dGPU this
should be substantially faster (Qualcomm's table reports ~12–50 ms/tile for
width32/width64 on various NPUs/GPUs), but the current model is not
interactive-class on integrated GPUs. This is the main risk for v1.

## Known limitations

- Runs on the **developed sRGB** image (pass 1), not on raw sensor/Bayer data.
  High-ISO noise is amplified by tone mapping before the model sees it, and RAW
  highlight headroom is already compressed. Lightroom-style raw-domain denoise
  is not achieved yet.
- Model is **SIDD smartphone sRGB** trained; DSLR/mirrorless high-ISO luma
  grain may be out of distribution (grain size and noise statistics differ).
- Fixed 256×256 tile, no dynamic shape; model is **fp32** 118 MB (the HF file
  is named `fp16` because it comes from a LiteRT fp16 source, but tf2onnx
  exported fp32 weights). App/installer grows ~145 MB with ORT wasm.
- Recomputes on every pass-1 edit / pan / zoom; preview waits seconds on
  integrated GPUs.
- No cancellation feedback beyond "adjusting"; no side-by-side preview toggle
  other than the `AI Denoise` slider blend and Before/After.

## Evaluation notes (first real test, Dec 2026)

Tested with a real Nikon HE/HE* NEF (`5568×3712`, editing the embedded JPEG
preview) and synthetic noise, on Apple A18 Pro WebGPU:

- Wiring is correct: preview reached `NAFNet · 100%`, `aiKey` stayed valid, and
  the exported image matched direct ONNX inference on the same 256 crop
  (mean abs difference 0.56 levels). Moving only the AI Denoise slider after a
  result is ready blends live without recomputing.
- Effect on synthetic Gaussian grain is strong (high-frequency energy 0.06–0.24×
  input). Effect on the real high-ISO HE preview is weak:
  - fit preview (3× downscaled proxy): HF 0.78× (22% reduction)
  - 100% zoom preview: HF 0.83× (17% reduction)
  - full-res export: HF 0.69× globally, ~0.62× in the centre crop
  - saved edit had `aiDenoise: 70` (30% original blended back in)
- Quick comparison on the same 256 crop: SCUNet `color_real_psnr` gave
  0.63× vs NAFNet 0.68×; running NAFNet twice gave 0.62×. Marginal gains for
  much higher cost (SCUNet ~77 MB, ~1.3 s/tile CPU).
- Export at 5568×3712 (425 tiles) took ~143 s (~337 ms/tile) on this machine.
- For HE/HE* files LibRaw cannot demosaic, so we are denoising the
  camera-processed embedded JPEG preview; its grain is already partly
  smoothed/sharpened and is out of domain for the SIDD-trained model.

Conclusion: NAFNet-SIDD-width32 is not strong enough for this case. Before
shipping more models, decide whether to (a) try a stronger model variant/gain
(SCUNet `real_gan`, NAFNet width64, SwinIR) and accept size/speed, (b) add a
classical residual cleanup pass after AI, or (c) target real high-ISO JPEG/RAW
noise with fine-tuning/VST. For non-HE RAW files, raw-domain denoise remains
the larger quality lever.

## If NAFNet is not good enough — fallback plan

Work through these in order; each is independent and can be evaluated on a
small set of real high-ISO files before committing to UI polish.

### 1. Evaluate quality first (do this before changing models)

Create a small review set (2–3 high-ISO RAWs/JPEGs, 100% crops of shadow
grain, skin, fine texture) and compare:

1. input / NAFNet at 50% and 100% blend (the classical denoise sliders were removed).
2. measure luma noise std in flat patches, and check for waxy skin, lost
   texture, colour shifts, dark flat-area artefacts (NAFNet/SIDD can fail on
   large near-black flat tiles), seam artefacts at tile boundaries.
3. record per-tile time on the target GPUs (macOS Apple silicon, Windows
   dGPU/iGPU, Linux).

Decision: if artefacts or texture loss dominate, try #2–#4; if noise is merely
under-reduced, try a stronger model (#3) or raw-domain denoising (#4);
if performance is the issue, try #5–#6.

### 2. Smaller / faster NAFNet variants and quantisation

- Convert the ONNX to **fp16** (~59 MB) with `onnxconverter-common` or
  `onnxruntime.transformers.float16`; test WebGPU accuracy and speed. Check
  that WebGPU EP supports all ops in fp16 (fallback to Cast nodes if not).
- Static **int8 weight quantisation** (`onnxruntime.quantization` QDQ per
  channel, calibrate on a few noisy crops) → ~30 MB, maybe 1.5–2× faster on
  WebGPU/wasm; watch for banding/artefacts in shadows. Keep fp32 as fallback.
- Try `NAFNet-SIDD-width16` / a pruned width32 (e.g. `GavGuile`-style
  structured pruning, but that repo is width64/390 MB; better to prune width32
  ourselves or find a smaller export).
- Consider **dynamic H/W** export (NAFNet is fully convolutional) to reduce
  per-tile overhead: bigger tiles (512/1024) mean fewer session runs, though
  memory grows; test whether ORT WebGPU handles dynamic shapes.
- Reduce preview cost: run AI on a proxy (e.g. long edge ~1280) for preview and
  full-res only on export, or expose an explicit "Apply AI Denoise" button
  (Lightroom-style) that computes once and disables recompute until requested.

### 3. Alternative open models (same runtime)

- **SCUNet** (Swin-Conv-UNet, blind real-world denoise): often better on
  mixed/real camera noise; heavier (needs tiling, ~17M–30M params). Check for
  ONNX exports or export from the official PyTorch weights (MIT? verify).
- **NAFNet-SIDD-width64**: better quality (~40.3 dB SIDD vs ~39.9 for width32?
  measure on our set), 4× compute and 465 MB fp32 (390 MB pruned) — only as an
  export-only option after quantisation.
- **Restormer** (denoising): strong quality, large/slow; export-only candidate.
- **DRUNet** (non-blind, takes noise σ map): can adapt strength per image,
  but 32M params and AWGN-leaning.
- **FFDNet / DnCNN**: tiny/fast (~2–4 MB) with noise-level input, good for a
  cheap interactive preview pass, weaker final quality; could pair as
  preview proxy + NAFNet final.
- Always record license + SHA-256 + input layout/normalisation for any new
  model in a `docs/` table and pin it in `scripts/vendor.js`.

### 4. Domain adaptation (biggest quality lever for high-ISO RAW)

The SIDD model expects sRGB smartphone noise. For DSLR/mirrorless high ISO:

- **Variance-stabilising transform** (Anscombe / sqrt) before classical or
  neural denoise, plus a signal-dependent noise model for thresholds.
- **Raw-domain denoise**: integrate denoise into the RAW worker path so the
  network (or classical algorithm) sees linear Bayer/16-bit data before
  demosaic/tone mapping; then convert back and feed the existing linear pipeline
  as a denoised source. Options:
  - LibRaw built-in `threshold` (wavelet) / `med_passes` (median) parameters in
    `raw-worker.js` (`fbddNoiserd` / `threshold` options) — cheap experiment,
    may improve base decode before any post pass.
  - Train/find a raw-domain denoiser (e.g. models trained on paired low/high-ISO
    RAW or SIDD+noise synthesis) and export to ONNX; needs a custom synthetic
    noise pipeline for training/fine-tuning NAFNet. More work, but matches
    Lightroom's advantage.
- **Fine-tune NAFNet** on synthetic high-ISO grain matched to user cameras
  (Poisson-Gaussian noise + demosaic + tone curve), on paired clean/noisy
  images. Even a light LoRA/full fine-tune on a few hundred crops can shift the
  domain; export back to ONNX.

### 5. Classical non-AI fallbacks (if runtime/model size is a blocker)

These are already understood and need no model download:

- **Reintroduce an improved wavelet denoiser** (the old `denoiseColor` was
  removed from `gl.js` with its sliders): 3–4 scales, shadow-weighted
  signal-dependent thresholds, grain-immune structure mask (use low-pass/chroma
  guide, not raw `d2`), VST, and separate luma/chroma thresholds. This addresses
  high-ISO grain with zero app-size cost and could be a live preview fallback
  while NAFNet runs.
- **Non-local means (patch-based)** in GLSL (the UI previously mislabelled the
  wavelet as this): strong on uniform fine grain, moderate cost; can be a
  final/export pass with bounded search radius.
- **Guided/bilateral filter** as a cheap second stage; **BM3D** as export-only
  (heavy, multi-pass) if classical quality needs to approach NAFNet.
- **RAW-domain LibRaw threshold/median** (see above) combined with the
  improved wavelet pass.

### 6. Packaging / UX follow-ups

- Model delivery: current `vendor` download is 118 MB on top of 27 MB ORT
  wasm. If size matters, offer an in-app "Download AI model" action using a
  main-process downloader to `userData` (keep CSP strict, no remote fetch from
  renderer), or ship fp16/int8 by default. Keep the SHA-256 check.
- Cache UI: show model/runtime info ("NAFNet width32 · WebGPU") and allow
  choosing the execution provider; surface first-use model load separately from
  tile progress.
- Persist nothing extra in edits beyond `aiDenoise`; intermediate textures are
  derived and recomputed. If inference becomes too costly, consider storing a
  cached denoised proxy per photo under the thumbs/preview cache keyed by edit
  hash (careful with disk usage).
- Add a small e2e test that only runs when the model is vendored (skip
  otherwise): create a noisy synthetic image, enable `aiDenoise`, assert the
  status reaches ready and the canvas pixel variance drops in a flat region.

## File map

| File | Role |
|---|---|
| `src/renderer/workers/ai-denoise-worker.js` | *(removed)* ORT session, tiling, feather blend, queue/cancel |
| `src/renderer/js/ai.js` | *(removed)* Worker client (`AiDenoiser`) |
| `src/renderer/js/gl.js` | Pass-1 snapshot/readback and AI texture were removed |
| `src/renderer/js/edits.js` | `aiDenoise` default + slider (`tag: 'NAFNet'`) |
| `src/renderer/js/editor.js` | Scheduling, cache keys, status UI, export path |
| `scripts/vendor.js` | ORT copy / pinned model download were removed |
| `electron-builder.yml` | `onnxruntime-web` exclusion removed with the dependency |
