# Project rules

## Nikon HE/HE* support tracking

Nikon HE/HE* NEFs currently fall back to the embedded JPEG preview because the
bundled LibRaw/libraw-wasm cannot decode them. Upstream LibRaw added a decoder
in master (post-0.22.3), so this may change.

- **When working in this repo, run `npm run check:he-support` at least once per
  session (or whenever convenient if you are not working daily).** It reports
  whether the bundled build, the latest npm `libraw-wasm`, `libraw-wasm` main,
  the latest LibRaw release, or LibRaw master has real HE/HE* decoding.
- A scheduled GitHub Actions workflow
  (`.github/workflows/he-support-check.yml`) runs the same check daily and
  opens an issue when a shipped build supports HE/HE*.
- Do not implement or enable HE/HE* RAW decoding until the check reports
  support in a shipped build (`available=true`).
- Once support ships: bump/rebuild `libraw-wasm`, run `npm run vendor`, relax
  the `HE_COMPRESSION` fail-fast in `src/renderer/workers/raw-worker.js`,
  update the README/badge/messages, and rerun the HE e2e coverage.
