/** Tiny observable app state store. */

export const state = {
  revision: 0,
  settings: {},
  libraryRoot: null,
  libraryStats: {},
  photos: [],
  byRel: new Map(),
  selected: new Set(),
  activeRel: null,
  mode: 'library',
  drives: [],
  scan: { active: false, phase: '', done: 0, total: 0 },
  filter: { search: '', rating: 0, flag: 'all', raw: 'all' },
  folder: '', // '' = library root, null = all photos, 'a/b' = folder path
  folderRecursive: false,
  folderTree: null,
  folderInitialized: false,
  sort: 'date-desc',
  thumbSize: 190,
  appInfo: null,
};

const subs = new Set();

const JPEG_EXT = new Set(['.jpg', '.jpeg']);

function fileExt(rel) {
  const m = /\.([^./\\]+)$/.exec(String(rel || ''));
  return m ? `.${m[1].toLowerCase()}` : '';
}

/** Pair a JPEG and a RAW that share a folder + basename (case-insensitive). */
function pairKey(rel) {
  const value = String(rel || '');
  const cut = value.lastIndexOf('/');
  const dir = cut >= 0 ? value.slice(0, cut) : '';
  const name = cut >= 0 ? value.slice(cut + 1) : value;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return `${dir.toLowerCase()}/${base.toLowerCase()}`;
}

function singleGroup(entry) {
  const isRaw = !!entry.isRaw;
  const available = !entry.missing;
  const isJpeg = !isRaw && JPEG_EXT.has(fileExt(entry.rel)) && available;
  return {
    ...entry,
    rel: entry.rel,
    name: entry.name,
    thumbRel: entry.rel,
    thumbUrl: entry.thumbUrl || null,
    thumbFailed: !!entry.thumbFailed,
    rawRel: isRaw && available ? entry.rel : null,
    jpegRel: isJpeg ? entry.rel : null,
    hasRaw: isRaw && available,
    paired: false,
    isRaw,
    rawName: isRaw ? entry.name : null,
    jpegName: isJpeg ? entry.name : null,
    editSummary: Number(entry.editSummary) || 0,
  };
}

function combinePair(raw, jpg) {
  const candidates = [jpg, raw];
  const withThumb = candidates.find((e) => e.thumbUrl);
  const thumbEntry = withThumb || candidates.find((e) => !e.thumbFailed) || jpg;
  const meta =
    raw.metaLoaded === true
      ? raw
      : jpg.metaLoaded === true
        ? jpg
        : raw;
  return {
    ...raw,
    rel: raw.rel, // paired items default to editing the RAW
    name: jpg.name,
    rawName: raw.name,
    jpegName: jpg.name,
    rawRel: raw.rel,
    jpegRel: jpg.rel,
    hasRaw: true,
    paired: true,
    isRaw: true,
    thumbRel: thumbEntry.rel,
    thumbUrl: thumbEntry.thumbUrl || null,
    thumbFailed: candidates.every((e) => e.thumbFailed && !e.thumbUrl),
    rating: Math.max(Number(raw.rating) || 0, Number(jpg.rating) || 0),
    flag: raw.flag || jpg.flag || null,
    editSummary: Math.max(Number(raw.editSummary) || 0, Number(jpg.editSummary) || 0),
    // Prefer loaded metadata (RAW when both are loaded), keep raw rating/flags.
    capturedAt: meta.capturedAt || raw.capturedAt || jpg.capturedAt,
    capturedOffset: meta.capturedOffset ?? raw.capturedOffset ?? jpg.capturedOffset ?? null,
    capturedEpoch: meta.capturedEpoch || raw.capturedEpoch || jpg.capturedEpoch,
    dateSource: meta.dateSource || raw.dateSource,
    orientation: meta.orientation || raw.orientation || 1,
    camera: meta.camera || raw.camera || jpg.camera || null,
    lens: meta.lens || raw.lens || jpg.lens || null,
    iso: meta.iso ?? raw.iso ?? jpg.iso ?? null,
    aperture: meta.aperture ?? raw.aperture ?? jpg.aperture ?? null,
    shutter: meta.shutter ?? raw.shutter ?? jpg.shutter ?? null,
    focalLength: meta.focalLength ?? raw.focalLength ?? jpg.focalLength ?? null,
    width: meta.width || raw.width || jpg.width || null,
    height: meta.height || raw.height || jpg.height || null,
  };
}

function buildGroups(photos) {
  const buckets = new Map();
  for (const entry of photos) {
    if (!entry || !entry.rel) continue;
    const key = pairKey(entry.rel);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(entry);
  }

  const list = [];
  const byRel = new Map();
  const add = (group, members) => {
    list.push(group);
    for (const member of members) if (member?.rel) byRel.set(member.rel, group);
  };

  for (const bucket of buckets.values()) {
    const raw = bucket.find((e) => e.isRaw && !e.missing) || bucket.find((e) => e.isRaw);
    const jpg =
      bucket.find((e) => !e.isRaw && JPEG_EXT.has(fileExt(e.rel)) && !e.missing) ||
      bucket.find((e) => !e.isRaw && JPEG_EXT.has(fileExt(e.rel)));
    if (raw && jpg && !raw.missing && !jpg.missing) {
      const group = combinePair(raw, jpg);
      add(group, [raw, jpg]);
      for (const extra of bucket) {
        if (extra !== raw && extra !== jpg) add(singleGroup(extra), [extra]);
      }
    } else {
      for (const entry of bucket) add(singleGroup(entry), [entry]);
    }
  }
  return { list, byRel };
}

let groupCache = null;

function invalidateGroups() {
  groupCache = null;
}

function getGroups() {
  if (!groupCache) groupCache = buildGroups(state.photos);
  return groupCache;
}

/** Combined JPEG+RAW entries (or single files when unpaired). */
export function allPhotoGroups() {
  return getGroups().list;
}

/** Resolve a group from either the RAW or JPEG rel (or any file rel). */
export function groupForRel(rel) {
  if (!rel) return null;
  return getGroups().byRel.get(rel) || null;
}

export function subscribe(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function notify(reason, detail) {
  state.revision++;
  for (const fn of subs) {
    try {
      fn({ reason, detail, revision: state.revision });
    } catch (err) {
      console.error('[state] subscriber failed', err);
    }
  }
}

export function getPhoto(rel) {
  return state.byRel.get(rel) || null;
}

export function setLibrary({ root, photos, stats }) {
  state.libraryRoot = root || null;
  state.libraryStats = stats || {};
  state.selected.clear();
  state.activeRel = null;
  setPhotos(photos || [], 'library');
}

export function setPhotos(list, reason = 'snapshot') {
  const byRel = new Map();
  for (const p of list) byRel.set(p.rel, p);
  state.photos = list;
  state.byRel = byRel;
  invalidateGroups();
  for (const rel of [...state.selected]) if (!byRel.has(rel)) state.selected.delete(rel);
  if (state.activeRel && !byRel.has(state.activeRel)) state.activeRel = null;
  notify('photos', { reason });
}

export function upsertPhoto(photo) {
  if (!photo || !photo.rel) return;
  state.byRel.set(photo.rel, photo);
  const idx = state.photos.findIndex((p) => p.rel === photo.rel);
  if (idx >= 0) state.photos[idx] = photo;
  else state.photos.push(photo);
  invalidateGroups();
  notify('photo', { rel: photo.rel });
}

export function patchPhotoLocal(rel, patch) {
  const cur = state.byRel.get(rel);
  if (!cur) return;
  const next = { ...cur, ...patch };
  state.byRel.set(rel, next);
  const idx = state.photos.findIndex((p) => p.rel === rel);
  if (idx >= 0) state.photos[idx] = next;
  invalidateGroups();
  notify('photo', { rel });
}

export function setMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  notify('mode', { mode });
}

export function setActive(rel, { select = true } = {}) {
  state.activeRel = rel;
  if (select) {
    state.selected.clear();
    if (rel) state.selected.add(rel);
  }
  notify('selection');
}

export function toggleSelect(rel) {
  if (state.selected.has(rel)) state.selected.delete(rel);
  else state.selected.add(rel);
  state.activeRel = rel;
  notify('selection');
}

export function selectRange(rel) {
  const list = visiblePhotos();
  const anchor = state.activeRel || rel;
  const a = list.findIndex((p) => p.rel === anchor);
  const b = list.findIndex((p) => p.rel === rel);
  if (a < 0 || b < 0) {
    setActive(rel);
    return;
  }
  const [from, to] = a <= b ? [a, b] : [b, a];
  state.selected.clear();
  for (let i = from; i <= to; i++) state.selected.add(list[i].rel);
  state.activeRel = rel;
  notify('selection');
}

export function selectAll() {
  for (const p of visiblePhotos()) state.selected.add(p.rel);
  notify('selection');
}

export function clearSelection() {
  state.selected.clear();
  notify('selection');
}

export function setFilter(patch) {
  Object.assign(state.filter, patch);
  notify('filter');
}

export function setSort(sort) {
  state.sort = sort;
  notify('sort');
}

export function setScan(patch) {
  Object.assign(state.scan, patch);
  notify('scan');
}

/** Is a photo inside the currently selected folder scope? */
export function inFolderScope(rel) {
  const folder = state.folder;
  if (folder === null) return true;
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  if (folder === '') return state.folderRecursive ? true : dir === '';
  if (state.folderRecursive) return rel.startsWith(folder + '/');
  return dir === folder;
}

function matches(p) {
  const f = state.filter;
  if (f.rating && (Number(p.rating) || 0) < f.rating) return false;
  if (f.flag === 'picked' && p.flag !== 'picked') return false;
  if (f.flag === 'rejected' && p.flag !== 'rejected') return false;
  if (f.raw === 'raw' && !p.isRaw) return false;
  if (f.raw === 'edited' && !(p.editSummary > 0)) return false;
  const q = f.search.trim().toLowerCase();
  if (q) {
    const hay = `${p.name} ${p.rawName || ''} ${p.jpegName || ''} ${p.camera || ''} ${p.lens || ''} ${p.capturedAt || ''} ${p.rel} ${p.rawRel || ''} ${p.jpegRel || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

export function visiblePhotos() {
  const list = getGroups().list.filter((p) => inFolderScope(p.rel) && matches(p));
  const s = state.sort;
  if (s === 'name-asc') list.sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  else if (s === 'date-asc') list.sort((a, b) => (a.capturedEpoch || 0) - (b.capturedEpoch || 0));
  else if (s === 'rating-desc') list.sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.capturedEpoch || 0) - (a.capturedEpoch || 0));
  else list.sort((a, b) => (b.capturedEpoch || 0) - (a.capturedEpoch || 0) || String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  return list;
}

export function setFolder(folder) {
  const next = folder === undefined ? null : folder;
  if (state.folder === next) return;
  state.folder = next;
  notify('folder');
}

export function setFolderRecursive(value) {
  const next = !!value;
  if (state.folderRecursive === next) return;
  state.folderRecursive = next;
  notify('folder');
}

export function neighbor(rel, dir) {
  const list = visiblePhotos();
  const idx = list.findIndex((p) => p.rel === rel);
  if (idx < 0) return null;
  const next = list[idx + dir];
  return next || null;
}
