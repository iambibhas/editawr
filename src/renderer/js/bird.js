/** Renderer-side client for the bird-detection worker. */

export class BirdDetector {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
  }

  ensure() {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL('../workers/bird-detect-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event) => {
      const msg = event.data || {};
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      if (msg.type === 'progress') {
        waiter.onProgress?.(msg.done, msg.total);
        return;
      }
      this.pending.delete(msg.id);
      if (msg.ok) waiter.resolve(msg);
      else waiter.reject(new Error(msg.error || 'Bird detection failed'));
    };
    this.worker.onerror = (event) => {
      const err = new Error(event.message || 'Bird detection worker crashed');
      for (const [, waiter] of this.pending) waiter.reject(err);
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
    };
    return this.worker;
  }

  detect(url, { onProgress } = {}) {
    const worker = this.ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      try {
        worker.postMessage({ id, type: 'detect', url });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  dispose() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, waiter] of this.pending) waiter.reject(new Error('Bird detector disposed'));
    this.pending.clear();
  }
}
