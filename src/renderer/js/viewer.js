/** Full-screen viewer: renders the JPEG/embedded preview, with zoom, pan and filmstrip. */
import { state, getPhoto, patchPhotoLocal, visiblePhotos, groupForRel } from './state.js';
import { toast, showContextMenu } from './ui.js';
import { metaLine, extOf } from './format.js';
import { BirdDetector } from './bird.js';

const MAX_PREVIEW_PIXELS = 2_600_000;
const LOUPE_ZOOM = 1;
const FILM_W = 78;
const FILM_GAP = 6;
const FILM_ITEM = FILM_W + FILM_GAP;

export class Viewer {
  constructor() {
    this.el = {
      view: document.getElementById('viewer-view'),
      canvas: document.getElementById('viewer-canvas'),
      wrap: document.getElementById('viewer-canvas-wrap'),
      loading: document.getElementById('viewer-loading'),
      loadingText: document.getElementById('viewer-loading-text'),
      badge: document.getElementById('viewer-badge'),
      zoomLabel: document.getElementById('viewer-zoom-label'),
      filename: document.getElementById('viewer-filename'),
      meta: document.getElementById('viewer-meta'),
      pick: document.getElementById('viewer-pick'),
      reject: document.getElementById('viewer-reject'),
      back: document.getElementById('viewer-back'),
      edit: document.getElementById('viewer-edit'),
      openWith: document.getElementById('viewer-open-with'),
      deleteBtn: document.getElementById('viewer-delete'),
      filmstrip: document.getElementById('viewer-filmstrip'),
      filmstripWrap: document.getElementById('viewer-filmstrip-wrap'),
      loupeCanvas: document.getElementById('viewer-loupe-canvas'),
      loupeEmpty: document.getElementById('viewer-loupe-empty'),
      detectBirds: document.getElementById('viewer-detect-birds'),
      toggleBirds: document.getElementById('viewer-toggle-birds'),
      birdStatus: document.getElementById('viewer-bird-status'),
    };

    this.rel = null; // file currently rendered (JPEG companion or preview source)
    this.groupRel = null; // canonical group rel (raw rel for paired shots)
    this.editRel = null; // raw rel when available, otherwise jpeg/self
    this.entry = null;
    this.bitmap = null;
    this.srcW = 0;
    this.srcH = 0;
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.loading = false;
    this.openSeq = 0;
    this.raf = null;
    this.onEdit = null;
    this.onDelete = null;
    this.onClose = null;
    this._openWithToken = 0;

    this.ctx = this.el.canvas.getContext('2d');
    this.loupeCtx = this.el.loupeCanvas?.getContext('2d') || null;
    this._loupePoint = null;
    this._viewRect = null;

    this.imageUrl = null;
    this._birdBoxes = [];
    this._birdBusy = false;
    this._birdsVisible = true;
    this._birdJob = 0;
    this.birdDetector = new BirdDetector();

    this._filmList = [];
    this._filmRange = null;
    this._filmRaf = null;
    this._filmPending = new Set();
    this._filmRequested = new Set();
    this._filmScrollKey = null;

    this._bind();
    new ResizeObserver(() => {
      if (!this.rel) return;
      this._applyCanvasSize();
      this.requestRender();
    }).observe(this.el.wrap);
    if (this.el.filmstripWrap) {
      new ResizeObserver(() => {
        if (this.rel) this._scheduleFilmRender();
      }).observe(this.el.filmstripWrap);
    }
    if (this.el.loupeCanvas) {
      new ResizeObserver(() => {
        if (!this.rel) return;
        this._applyLoupeCanvasSize();
        this._renderLoupe();
      }).observe(this.el.loupeCanvas);
    }
  }

  get isOpen() {
    return !this.el.view.hidden && !!this.rel;
  }

  /* ------------------------------- bind -------------------------------- */

  _bind() {
    this.el.back.addEventListener('click', () => this.close(true));
    this.el.edit.addEventListener('click', () => {
      if (!this.editRel) return;
      this.onEdit?.(this.editRel);
    });
    this.el.deleteBtn?.addEventListener('click', () => {
      if (!this.groupRel) return;
      this.onDelete?.();
    });
    this.el.openWith?.addEventListener('click', () => {
      const rect = this.el.openWith.getBoundingClientRect();
      showContextMenu(
        [{ label: 'Lightroom Classic', action: () => this.openWithLightroom() }],
        { x: rect.left, y: rect.bottom + 4 },
      );
    });
    this.el.pick.addEventListener('click', () => this.toggleFlag('picked'));
    this.el.reject.addEventListener('click', () => this.toggleFlag('rejected'));
    this.el.detectBirds?.addEventListener('click', () => this.detectBirds());
    this.el.toggleBirds?.addEventListener('click', () => this.toggleBirdBoxes());

    document.getElementById('viewer-zoom-in').addEventListener('click', () => this.zoomBy(1.4));
    document.getElementById('viewer-zoom-out').addEventListener('click', () => this.zoomBy(1 / 1.4));
    document.getElementById('viewer-zoom-fit').addEventListener('click', () => this.zoomToFit());
    document.getElementById('viewer-zoom-100').addEventListener('click', () => this.zoomToActual());

    if (this.el.filmstripWrap) {
      this.el.filmstripWrap.addEventListener('scroll', () => this._onFilmScroll(), { passive: true });
    }

    const canvas = this.el.canvas;
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('dragging');
      this._drag = { x: e.clientX, y: e.clientY, pan: { ...this.pan } };
    });
    canvas.addEventListener('pointermove', (e) => {
      this._updateLoupePoint(e);
      if (!this._drag) return;
      const fit = this._fitSize();
      const viewW = 1 / this.zoom;
      const viewH = 1 / this.zoom;
      const dx = (e.clientX - this._drag.x) / Math.max(1, fit.w);
      const dy = (e.clientY - this._drag.y) / Math.max(1, fit.h);
      this.pan.x = this._drag.pan.x - dx * viewW;
      this.pan.y = this._drag.pan.y - dy * viewH;
      this.requestRender();
    });
    canvas.addEventListener('pointerleave', () => {
      if (this._drag) return;
      this._loupePoint = null;
      this._renderLoupe();
    });
    const endDrag = () => {
      if (!this._drag) return;
      this._drag = null;
      canvas.classList.remove('dragging');
      this.requestRender();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('dblclick', () => {
      if (this.zoom > 1.05) this.zoomToFit();
      else this.zoomToActual();
    });
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const fx = (e.clientX - rect.left) / Math.max(1, rect.width);
        const fy = (e.clientY - rect.top) / Math.max(1, rect.height);
        const viewW0 = 1 / this.zoom;
        const uvx = this._clamp01(0.5 - viewW0 / 2 + this.pan.x + fx * viewW0);
        const uvy = this._clamp01(0.5 - viewW0 / 2 + this.pan.y + fy * viewW0);
        const factor = Math.exp(-e.deltaY * 0.0016);
        this.zoom = this._clamp(this.zoom * factor, 1, this._maxZoom());
        const viewW1 = 1 / this.zoom;
        this.pan.x = uvx - fx * viewW1 - (0.5 - viewW1 / 2);
        this.pan.y = uvy - fy * viewW1 - (0.5 - viewW1 / 2);
        this.requestRender();
      },
      { passive: false },
    );
  }

  /* ------------------------------ open/close --------------------------- */

  async open(rel) {
    const group = groupForRel(rel);
    const groupRel = group?.rel || rel;
    // Viewer always shows the JPEG view: the companion JPEG when paired,
    // otherwise the original image or the RAW's embedded JPEG preview.
    const displayRel = group?.paired ? group.jpegRel : group?.jpegRel || group?.rawRel || rel;
    const editRel = group?.rawRel || group?.jpegRel || rel;
    const entry = getPhoto(groupRel) || getPhoto(displayRel);
    if (!entry) return;

    this.entry = entry;
    this.groupRel = groupRel;
    this.editRel = editRel;
    this.rel = displayRel;
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this._loupePoint = null;
    this._viewRect = null;
    this._resetBirdDetection();
    this._closeBitmap();
    this._renderLoupe();
    this.el.view.hidden = false;
    this._syncHeader();
    this.renderFilmstrip();
    this.setLoading(true, 'Loading photo…');
    const seq = ++this.openSeq;

    try {
      const info = await window.api.photo.open(displayRel);
      if (seq !== this.openSeq) return;
      const url = info.kind === 'raw' ? info.previewUrl : info.url;
      if (!url) throw new Error('Photo has no preview URL');
      this.imageUrl = url;
      await this._loadBitmapFromUrl(url, seq);
      if (seq !== this.openSeq) return;
      if (!this.srcW || !this.srcH) throw new Error('Image has no dimensions');
      this._showBadge(info.kind === 'raw' ? 'JPEG preview' : extOf(info.name || displayRel) || 'Image');
      this._applyCanvasSize();
      this._applyLoupeCanvasSize();
      this.requestRender();
      this.setLoading(false);
    } catch (err) {
      if (seq !== this.openSeq) return;
      console.error('[viewer] open failed', err);
      this.setLoading(false);
      this._showBadge('Failed to load', true);
      toast('Could not load photo', err.message, 'error', 8000);
    }
  }

  async openWithLightroom() {
    const rel = this.editRel || this.rel;
    if (!rel || !this.groupRel) return;
    const token = ++this._openWithToken;
    try {
      await window.api.library.openWith(rel, 'lightroom-classic');
      if (token === this._openWithToken) toast('Opened in Lightroom Classic', rel, 'success', 2400);
    } catch (err) {
      if (token === this._openWithToken) toast('Could not open in Lightroom Classic', err.message, 'error', 6000);
    }
  }

  close(notifyClose = false) {
    this.openSeq++;
    this.el.view.hidden = true;
    this.rel = null;
    this.groupRel = null;
    this.editRel = null;
    this.imageUrl = null;
    this._loupePoint = null;
    this._viewRect = null;
    this._resetBirdDetection();
    this._closeBitmap();
    this._renderLoupe();
    this._drag = null;
    if (this.onClose && notifyClose) this.onClose();
  }

  async _loadBitmapFromUrl(url, seq) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load image (HTTP ${res.status})`);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    if (seq !== this.openSeq) {
      bitmap.close?.();
      return;
    }
    this._closeBitmap();
    this.bitmap = bitmap;
    this.srcW = bitmap.width;
    this.srcH = bitmap.height;
  }

  _closeBitmap() {
    if (this.bitmap) {
      try {
        this.bitmap.close?.();
      } catch {
        /* ignore */
      }
      this.bitmap = null;
    }
  }

  /* ------------------------------ view/render -------------------------- */

  _fitSize() {
    const rect = this.el.wrap.getBoundingClientRect();
    const padX = 26;
    const padY = 26;
    const availW = Math.max(80, rect.width - padX * 2);
    const availH = Math.max(80, rect.height - padY * 2);
    const scale = Math.min(availW / Math.max(1, this.srcW), availH / Math.max(1, this.srcH));
    return {
      w: Math.max(80, this.srcW * scale),
      h: Math.max(80, this.srcH * scale),
      scale,
    };
  }

  _applyCanvasSize() {
    const fit = this._fitSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const renderScale = Math.min(dpr, Math.sqrt(MAX_PREVIEW_PIXELS / Math.max(1, fit.w * fit.h)), 2);
    const cssW = Math.round(fit.w);
    const cssH = Math.round(fit.h);
    this.el.canvas.style.width = `${cssW}px`;
    this.el.canvas.style.height = `${cssH}px`;
    this.el.canvas.width = Math.max(2, Math.round(cssW * renderScale));
    this.el.canvas.height = Math.max(2, Math.round(cssH * renderScale));
    this.renderScale = Math.max(0.2, this.el.canvas.width / cssW);
  }

  requestRender() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = null;
      this._renderNow();
    });
  }

  /* ------------------------------- loupe ------------------------------- */

  _applyLoupeCanvasSize() {
    const canvas = this.el.loupeCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(rect.width * dpr));
    const h = Math.max(2, Math.round(rect.height * dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  _updateLoupePoint(e) {
    const rect = this.el.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this._loupePoint = {
      fx: this._clamp01((e.clientX - rect.left) / rect.width),
      fy: this._clamp01((e.clientY - rect.top) / rect.height),
    };
    if (!this._drag) this._renderLoupe();
  }

  _renderLoupe() {
    const canvas = this.el.loupeCanvas;
    const ctx = this.loupeCtx;
    const empty = this.el.loupeEmpty;
    if (!canvas || !ctx) return;
    if (!this.bitmap || !this._loupePoint || !this._viewRect) {
      if (canvas.width && canvas.height) ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    if (!canvas.width || !canvas.height) this._applyLoupeCanvasSize();
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;

    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const view = this._viewRect;
    const u = this._clamp01(view.x + this._loupePoint.fx * view.w);
    const v = this._clamp01(view.y + this._loupePoint.fy * view.h);

    // At 100%, one source pixel spans one CSS pixel in the loupe window.
    const wantW = rect.width / LOUPE_ZOOM;
    const wantH = rect.height / LOUPE_ZOOM;
    const sw = Math.min(wantW, this.srcW);
    const sh = Math.min(wantH, this.srcH);
    const sx = this._clamp(u * this.srcW - sw / 2, 0, Math.max(0, this.srcW - sw));
    const sy = this._clamp(v * this.srcH - sh / 2, 0, Math.max(0, this.srcH - sh));
    const dw = sw * LOUPE_ZOOM * scaleX;
    const dh = sh * LOUPE_ZOOM * scaleY;
    const dx = (canvas.width - dw) / 2;
    const dy = (canvas.height - dh) / 2;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    try {
      ctx.drawImage(this.bitmap, sx, sy, sw, sh, dx, dy, dw, dh);
    } catch (err) {
      console.warn('[viewer] loupe render failed', err.message);
    }
  }

  _renderNow() {
    if (!this.bitmap || !this.ctx) return;
    const canvas = this.el.canvas;
    if (!canvas.width || !canvas.height) return;

    const z = this.zoom;
    const viewW = 1 / z;
    const viewH = 1 / z;
    let vx = 0.5 - viewW / 2 + this.pan.x;
    let vy = 0.5 - viewH / 2 + this.pan.y;
    vx = this._clamp(vx, 0, Math.max(0, 1 - viewW));
    vy = this._clamp(vy, 0, Math.max(0, 1 - viewH));
    this.pan.x = vx - (0.5 - viewW / 2);
    this.pan.y = vy - (0.5 - viewH / 2);
    this._viewRect = { x: vx, y: vy, w: viewW, h: viewH };

    const sx = vx * this.srcW;
    const sy = vy * this.srcH;
    const sw = viewW * this.srcW;
    const sh = viewH * this.srcH;

    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = 'high';
    this.ctx.clearRect(0, 0, canvas.width, canvas.height);
    try {
      this.ctx.drawImage(this.bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    } catch (err) {
      console.error('[viewer] render failed', err);
      return;
    }
    this._updateZoomLabel();
    this._drawBirdBoxes();
    this._renderLoupe();
  }

  /* --------------------------- bird detection -------------------------- */

  _resetBirdDetection() {
    this._birdJob++;
    this._birdBoxes = [];
    this._birdBusy = false;
    this._birdsVisible = true;
    if (this.el.detectBirds) {
      this.el.detectBirds.disabled = false;
      this.el.detectBirds.textContent = 'Detect birds';
    }
    this._syncBirdToggle();
    if (this.el.birdStatus) this.el.birdStatus.textContent = '';
  }

  _syncBirdToggle() {
    const btn = this.el.toggleBirds;
    if (!btn) return;
    const hasBoxes = this._birdBoxes.length > 0;
    btn.hidden = !hasBoxes;
    btn.disabled = !hasBoxes;
    btn.textContent = this._birdsVisible ? 'Hide boxes' : 'Show boxes';
    btn.title = this._birdsVisible ? 'Hide bird boxes' : 'Show bird boxes';
  }

  toggleBirdBoxes() {
    if (!this._birdBoxes.length) return;
    this._birdsVisible = !this._birdsVisible;
    this._syncBirdToggle();
    this.requestRender();
  }

  _setBirdStatus(text) {
    if (this.el.birdStatus) this.el.birdStatus.textContent = text || '';
  }

  async detectBirds() {
    if (!this.bitmap || !this.imageUrl || !this.rel) return;
    const job = ++this._birdJob;
    this._birdBusy = true;
    this._birdBoxes = [];
    this._birdsVisible = true;
    this._syncBirdToggle();
    if (this.el.detectBirds) {
      this.el.detectBirds.disabled = true;
      this.el.detectBirds.textContent = 'Scanning…';
    }
    this._setBirdStatus('Scanning image…');
    this.requestRender();
    try {
      const result = await this.birdDetector.detect(this.imageUrl, {
        onProgress: (done, total) => {
          if (job !== this._birdJob) return;
          this._setBirdStatus(`Scanning ${Math.min(done + 1, total)}/${total}…`);
        },
      });
      if (job !== this._birdJob) return;
      this._birdBoxes = Array.isArray(result.boxes) ? result.boxes : [];
      this._birdsVisible = true;
      this._syncBirdToggle();
      const n = this._birdBoxes.length;
      this._setBirdStatus(n ? `${n} bird${n === 1 ? '' : 's'} detected` : 'No birds detected');
      this.requestRender();
    } catch (err) {
      if (job !== this._birdJob) return;
      console.error('[viewer] bird detection failed', err);
      this._setBirdStatus('Detection failed');
      toast('Bird detection failed', err.message, 'error', 8000);
    } finally {
      if (job === this._birdJob) {
        this._birdBusy = false;
        if (this.el.detectBirds) {
          this.el.detectBirds.disabled = false;
          this.el.detectBirds.textContent = 'Detect birds';
        }
      }
    }
  }

  _drawBirdBoxes() {
    if (!this._birdsVisible || !this._birdBoxes.length || !this._viewRect) return;
    const ctx = this.ctx;
    const canvas = this.el.canvas;
    if (!ctx || !canvas.width || !canvas.height) return;
    const view = this._viewRect;
    const scale = this.renderScale || 1;
    const line = Math.max(1.5, 2 * scale);
    const fontPx = Math.round(12 * scale);
    const pad = Math.round(4 * scale);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, canvas.width, canvas.height);
    ctx.clip();
    for (const b of this._birdBoxes) {
      const x = ((b.x - view.x) / view.w) * canvas.width;
      const y = ((b.y - view.y) / view.h) * canvas.height;
      const w = (b.w / view.w) * canvas.width;
      const h = (b.h / view.h) * canvas.height;
      if (x + w < 0 || y + h < 0 || x > canvas.width || y > canvas.height) continue;
      ctx.fillStyle = 'rgba(255, 179, 71, 0.12)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = '#ffb347';
      ctx.lineWidth = line;
      ctx.strokeRect(x, y, w, h);

      const label = `Bird ${Math.round((b.score || 0) * 100)}%`;
      ctx.font = `600 ${fontPx}px -apple-system, "Segoe UI", sans-serif`;
      const tw = ctx.measureText(label).width;
      const labelH = fontPx + pad * 2;
      let ly = y - labelH;
      if (ly < 0) ly = y;
      ctx.fillStyle = 'rgba(15, 17, 20, 0.82)';
      ctx.fillRect(x, ly, tw + pad * 2, labelH);
      ctx.fillStyle = '#ffb347';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + pad, ly + labelH / 2);
    }
    ctx.restore();
  }

  _maxZoom() {
    const fit = this._fitSize();
    return Math.max(1, (this.srcW / Math.max(1, fit.w)) * 8);
  }

  _updateZoomLabel() {
    const fit = this._fitSize();
    const pct = Math.round((this.zoom * fit.w * 100) / Math.max(1, this.srcW));
    this.el.zoomLabel.textContent = this.zoom <= 1.001 ? 'Fit' : `${pct}%`;
    document.getElementById('viewer-zoom-fit').classList.toggle('active', this.zoom <= 1.001);
    document.getElementById('viewer-zoom-100').classList.toggle('active', Math.abs(this.zoom - this.srcW / fit.w) < 0.05);
  }

  zoomBy(factor) {
    this.zoom = this._clamp(this.zoom * factor, 1, this._maxZoom());
    this.requestRender();
  }

  zoomToFit() {
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.requestRender();
  }

  zoomToActual() {
    const fit = this._fitSize();
    this.zoom = this._clamp(this.srcW / Math.max(1, fit.w), 1, 40);
    this.requestRender();
  }

  _clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  _clamp01(v) {
    return Math.max(0, Math.min(1, v));
  }

  _showBadge(text, warn = false) {
    this.el.badge.hidden = false;
    this.el.badge.textContent = text;
    this.el.badge.classList.toggle('warn', !!warn);
  }

  setLoading(on, text) {
    this.loading = !!on;
    this.el.loading.hidden = !on;
    if (text) this.el.loadingText.textContent = text;
  }

  /* ------------------------------ header ------------------------------- */

  _groupEntry() {
    return (
      groupForRel(this.groupRel) ||
      state.byRel.get(this.groupRel) ||
      state.byRel.get(this.rel) ||
      this.entry
    );
  }

  _syncHeader() {
    const e = this._groupEntry();
    if (!e) return;
    this.el.filename.textContent = e.name;
    this.el.meta.textContent = metaLine(e);
    this._syncFlag(e.flag);
  }

  _syncFlag(flag) {
    this.el.pick.classList.toggle('on', flag === 'picked');
    this.el.reject.classList.toggle('on', flag === 'rejected');
    this.el.pick.title = flag === 'picked' ? 'Picked (P) — click to clear' : 'Mark as pick (P)';
    this.el.reject.title = flag === 'rejected' ? 'Rejected (X) — click to clear' : 'Reject (X)';
  }

  _actionRel() {
    return this.groupRel || this.rel;
  }

  async toggleFlag(kind) {
    if (!this.rel) return;
    const cur = this._groupEntry()?.flag;
    await this.setFlag(cur === kind ? 'none' : kind);
  }

  async setFlag(flag) {
    const rel = this._actionRel();
    if (!rel) return;
    const value = flag === 'none' ? null : flag;
    this._syncFlag(value);
    this.entry = { ...(this.entry || {}), flag: value };
    patchPhotoLocal(rel, { flag: value });
    try {
      const updated = await window.api.library.update(rel, { flag: value });
      if (updated) patchPhotoLocal(rel, updated);
    } catch (err) {
      toast('Could not save flag', err.message, 'error');
    }
    this._syncHeader();
    this.renderFilmstrip();
  }

  /* ------------------------------ filmstrip ---------------------------- */

  _filmIndexFor(list, rel) {
    return list.findIndex((p) => p.rel === rel || p.rawRel === rel || p.jpegRel === rel);
  }

  _filmRangeFor() {
    const wrap = this.el.filmstripWrap;
    if (!wrap) return { start: 0, end: 0 };
    const scrollLeft = wrap.scrollLeft || 0;
    const width = wrap.clientWidth || 900;
    const start = Math.max(0, Math.floor(scrollLeft / FILM_ITEM) - 6);
    const end = Math.min(this._filmList.length, Math.ceil((scrollLeft + width) / FILM_ITEM) + 6);
    return { start, end };
  }

  _scrollFilmToIndex(idx) {
    const wrap = this.el.filmstripWrap;
    if (!wrap || idx < 0) return;
    const width = wrap.clientWidth || 900;
    const total = Math.max(0, this._filmList.length * FILM_ITEM - FILM_GAP);
    const target = idx * FILM_ITEM - (width - FILM_W) / 2;
    wrap.scrollLeft = Math.max(0, Math.min(target, Math.max(0, total - width)));
  }

  _onFilmScroll() {
    if (!this.rel) return;
    if (this._filmRaf) return;
    this._filmRaf = requestAnimationFrame(() => {
      this._filmRaf = null;
      const range = this._filmRangeFor();
      if (!this._filmRange || range.start !== this._filmRange.start || range.end !== this._filmRange.end) {
        this.renderFilmstrip();
      } else {
        this._ensureFilmThumbs();
      }
    });
  }

  _scheduleFilmRender() {
    if (this._filmRaf) return;
    this._filmRaf = requestAnimationFrame(() => {
      this._filmRaf = null;
      this.renderFilmstrip();
    });
  }

  _ensureFilmThumbs() {
    const wrap = this.el.filmstripWrap;
    if (!wrap || !this._filmList.length) return;
    const scrollLeft = wrap.scrollLeft || 0;
    const width = wrap.clientWidth || 900;
    const start = Math.max(0, Math.floor(scrollLeft / FILM_ITEM) - 1);
    const end = Math.min(this._filmList.length, Math.ceil((scrollLeft + width) / FILM_ITEM) + 1);
    for (let i = start; i < end; i++) {
      const p = this._filmList[i];
      if (!p || p.thumbUrl || p.thumbFailed) continue;
      const groupRel = p.rel;
      if (this._filmPending.has(groupRel) || this._filmRequested.has(groupRel)) continue;
      const sourceRel = p.thumbRel || p.rel;
      this._filmPending.add(groupRel);
      this._filmRequested.add(groupRel);
      window.api.thumbs
        .ensure(sourceRel, 384)
        .then((res) => {
          if (!res?.url) return;
          const photo = getPhoto(sourceRel);
          patchPhotoLocal(sourceRel, {
            thumbUrl: res.url,
            width: res.width || photo?.width || null,
            height: res.height || photo?.height || null,
          });
        })
        .catch((err) => {
          console.warn('[viewer] filmstrip thumbnail failed', sourceRel, err.message);
          if (sourceRel !== p.rel) this._filmRequested.delete(groupRel);
          patchPhotoLocal(sourceRel, { thumbFailed: true });
        })
        .finally(() => {
          this._filmPending.delete(groupRel);
          this._scheduleFilmRender();
        });
    }
  }

  renderFilmstrip() {
    const strip = this.el.filmstrip;
    const wrap = this.el.filmstripWrap;
    const list = visiblePhotos();
    this._filmList = list;
    if (!list.length) {
      strip.replaceChildren();
      strip.style.width = '0px';
      this._filmRange = { start: 0, end: 0 };
      return;
    }

    const idx = this._filmIndexFor(list, this.groupRel || this.rel);
    const activeGroupRel = idx >= 0 ? list[idx].rel : null;
    if (wrap) {
      const total = Math.max(0, list.length * FILM_ITEM - FILM_GAP);
      const width = Math.max(total, Math.max(0, wrap.clientWidth - 20));
      strip.style.width = `${width}px`;
      if (activeGroupRel && this._filmScrollKey !== activeGroupRel) {
        this._filmScrollKey = activeGroupRel;
        this._scrollFilmToIndex(idx);
      }
    }

    const { start, end } = this._filmRangeFor();
    this._filmRange = { start, end };
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const p = list[i];
      const item = document.createElement('div');
      item.className = 'film-item';
      item.dataset.rel = p.rel;
      item.style.transform = `translateX(${i * FILM_ITEM}px)`;
      item.title = p.paired ? `${p.jpegName} + ${p.rawName}` : p.name;
      if (idx >= 0 && i === idx) item.classList.add('active');
      if (p.thumbUrl) {
        const img = document.createElement('img');
        img.src = p.thumbUrl;
        img.decoding = 'async';
        img.draggable = false;
        img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
        item.appendChild(img);
      } else {
        item.innerHTML = '<div class="ph">◻</div>';
      }
      if (p.editSummary > 0) {
        const b = document.createElement('span');
        b.className = 'fi-badge';
        b.textContent = 'Edited';
        item.appendChild(b);
      }
      item.addEventListener('click', () => {
        if (p.rel === this.groupRel) return;
        this.open(p.rel);
      });
      frag.appendChild(item);
    }
    strip.replaceChildren(frag);
    this._ensureFilmThumbs();
  }

  async step(dir) {
    const list = visiblePhotos();
    const idx = this._filmIndexFor(list, this.groupRel || this.rel);
    const next = idx >= 0 ? list[idx + dir] : null;
    if (next) await this.open(next.rel);
  }
}
