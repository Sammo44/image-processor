// Small shared helpers for the page.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '–';
  const abs = Math.abs(bytes);
  if (abs < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = abs / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 ? 0 : 1;
  return `${bytes < 0 ? '−' : ''}${v.toFixed(digits)} ${units[i]}`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '–';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s % 60)} s`;
}

// Percentage change from original to output, e.g. -84 means 84% smaller.
export function changePct(original, output) {
  if (!original) return 0;
  return ((output - original) / original) * 100;
}

export function formatChange(original, output) {
  const pct = changePct(original, output);
  const rounded = Math.abs(pct) < 1 ? pct.toFixed(1) : Math.round(pct);
  return `${pct > 0 ? '+' : pct < 0 ? '−' : ''}${String(Math.abs(rounded))}%`;
}

export const FORMAT_LABEL = { jpeg: 'JPG', png: 'PNG', webp: 'WebP', avif: 'AVIF', gif: 'GIF', tiff: 'TIFF', svg: 'SVG' };

export function padNumber(n, total) {
  const width = Math.max(2, String(total).length);
  return String(n).padStart(width, '0');
}

export function toast(message, kind = 'info', ms = 5200) {
  const host = document.getElementById('toasts');
  const t = document.createElement('div');
  t.className = 'toast';
  t.dataset.kind = kind;
  t.textContent = message;
  host.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

export function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}

export function deepMerge(base, patch) {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] !== null
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

export const clone = (v) => JSON.parse(JSON.stringify(v));

// "2026-12-01T10:30:00.000Z" from EXIF has no real time zone, so show it as written.
export function formatExifDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : '';
}
