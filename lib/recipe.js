'use strict';

// A "recipe" is the full set of operations applied to every image in a batch.
// Operations always run in this order: crop -> resize -> watermark -> encode.

const OUTPUT_FORMATS = ['original', 'jpeg', 'png', 'webp', 'avif'];
const FITS = ['inside', 'cover', 'contain', 'fill'];
const CROP_MODES = ['aspect', 'region', 'trim'];
const ANCHORS = ['center', 'top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'smart'];
const POSITIONS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right', 'tile'];
const METADATA_MODES = ['strip', 'keep', 'icc'];
const EFFORTS = ['fast', 'balanced', 'small'];
const CASES = ['keep', 'lower', 'upper'];
const SPACES = ['keep', '-', '_'];

function defaultRecipe() {
  return {
    crop: {
      enabled: false,
      mode: 'aspect',
      ratioW: 1,
      ratioH: 1,
      anchor: 'center',
      region: { unit: '%', x: 0, y: 0, width: 100, height: 100 },
      trimThreshold: 10,
    },
    resize: {
      enabled: false,
      mode: 'dimensions',
      width: 1600,
      height: null,
      fit: 'inside',
      percent: 50,
      enlarge: false,
      background: '#ffffff',
    },
    watermark: {
      enabled: false,
      type: 'text',
      text: '© Your name',
      color: '#ffffff',
      shadow: true,
      imageId: null,
      size: 20,
      opacity: 70,
      position: 'bottom-right',
      margin: 3,
      angle: -30,
    },
    output: {
      format: 'original',
      quality: { jpeg: 80, webp: 80, avif: 55, png: 80 },
      pngPalette: false,
      lossless: false,
      effort: 'balanced',
      background: '#ffffff',
    },
    metadata: { mode: 'strip' },
    rename: {
      pattern: '{name}',
      start: 1,
      padding: 3,
      case: 'keep',
      spaces: 'keep',
    },
  };
}

class RecipeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RecipeError';
    this.status = 400;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function num(v, min, max, fallback, { int = false, allowNull = false } = {}) {
  if (allowNull && (v === null || v === '' || v === undefined)) return null;
  let n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (int) n = Math.round(n);
  return Math.min(max, Math.max(min, n));
}

function oneOf(v, list, fallback) {
  return list.includes(v) ? v : fallback;
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

function color(v, fallback) {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toLowerCase() : fallback;
}

function str(v, maxLen, fallback) {
  if (typeof v !== 'string') return fallback;
  return v.slice(0, maxLen);
}

// Accepts any partial recipe (from the browser or a saved preset), fills gaps with
// defaults, clamps every number into a safe range and rejects impossible combinations.
function normalizeRecipe(input) {
  const d = defaultRecipe();
  const r = isObj(input) ? input : {};
  const c = isObj(r.crop) ? r.crop : {};
  const z = isObj(r.resize) ? r.resize : {};
  const w = isObj(r.watermark) ? r.watermark : {};
  const o = isObj(r.output) ? r.output : {};
  const m = isObj(r.metadata) ? r.metadata : {};
  const n = isObj(r.rename) ? r.rename : {};
  const region = isObj(c.region) ? c.region : {};
  const q = isObj(o.quality) ? o.quality : {};

  const out = {
    crop: {
      enabled: bool(c.enabled, d.crop.enabled),
      mode: oneOf(c.mode, CROP_MODES, d.crop.mode),
      ratioW: num(c.ratioW, 0.01, 10000, d.crop.ratioW),
      ratioH: num(c.ratioH, 0.01, 10000, d.crop.ratioH),
      anchor: oneOf(c.anchor, ANCHORS, d.crop.anchor),
      region: {
        unit: oneOf(region.unit, ['px', '%'], d.crop.region.unit),
        x: num(region.x, 0, 100000, 0),
        y: num(region.y, 0, 100000, 0),
        width: num(region.width, 0, 100000, 100),
        height: num(region.height, 0, 100000, 100),
      },
      trimThreshold: num(c.trimThreshold, 1, 100, d.crop.trimThreshold, { int: true }),
    },
    resize: {
      enabled: bool(z.enabled, d.resize.enabled),
      mode: oneOf(z.mode, ['dimensions', 'percent'], d.resize.mode),
      width: num(z.width, 1, 30000, null, { int: true, allowNull: true }),
      height: num(z.height, 1, 30000, null, { int: true, allowNull: true }),
      fit: oneOf(z.fit, FITS, d.resize.fit),
      percent: num(z.percent, 1, 400, d.resize.percent),
      enlarge: bool(z.enlarge, d.resize.enlarge),
      background: color(z.background, d.resize.background),
    },
    watermark: {
      enabled: bool(w.enabled, d.watermark.enabled),
      type: oneOf(w.type, ['text', 'image'], d.watermark.type),
      text: str(w.text, 200, d.watermark.text),
      color: color(w.color, d.watermark.color),
      shadow: bool(w.shadow, d.watermark.shadow),
      imageId: typeof w.imageId === 'string' && /^[a-z0-9-]{8,64}$/i.test(w.imageId) ? w.imageId : null,
      size: num(w.size, 1, 100, d.watermark.size),
      opacity: num(w.opacity, 1, 100, d.watermark.opacity),
      position: oneOf(w.position, POSITIONS, d.watermark.position),
      margin: num(w.margin, 0, 25, d.watermark.margin),
      angle: num(w.angle, -90, 90, d.watermark.angle),
    },
    output: {
      format: oneOf(o.format, OUTPUT_FORMATS, d.output.format),
      quality: {
        jpeg: num(q.jpeg, 1, 100, d.output.quality.jpeg, { int: true }),
        webp: num(q.webp, 1, 100, d.output.quality.webp, { int: true }),
        avif: num(q.avif, 1, 100, d.output.quality.avif, { int: true }),
        png: num(q.png, 1, 100, d.output.quality.png, { int: true }),
      },
      pngPalette: bool(o.pngPalette, d.output.pngPalette),
      lossless: bool(o.lossless, d.output.lossless),
      effort: oneOf(o.effort, EFFORTS, d.output.effort),
      background: color(o.background, d.output.background),
    },
    metadata: { mode: oneOf(m.mode, METADATA_MODES, d.metadata.mode) },
    rename: {
      pattern: str(n.pattern, 200, d.rename.pattern).trim() || d.rename.pattern,
      start: num(n.start, 0, 1e9, d.rename.start, { int: true }),
      padding: num(n.padding, 1, 10, d.rename.padding, { int: true }),
      case: oneOf(n.case, CASES, d.rename.case),
      spaces: oneOf(n.spaces, SPACES, d.rename.spaces),
    },
  };

  // Combinations that can never produce an image.
  if (out.resize.enabled && out.resize.mode === 'dimensions' && !out.resize.width && !out.resize.height) {
    throw new RecipeError('Resize needs a width, a height, or both.');
  }
  if (out.crop.enabled && out.crop.mode === 'region' && (out.crop.region.width <= 0 || out.crop.region.height <= 0)) {
    throw new RecipeError('Crop area needs a width and height above 0.');
  }
  if (out.watermark.enabled && out.watermark.type === 'text' && !out.watermark.text.trim()) {
    throw new RecipeError('Text watermark is empty. Type the text to stamp on each image.');
  }
  if (out.watermark.enabled && out.watermark.type === 'image' && !out.watermark.imageId) {
    throw new RecipeError('Choose a watermark image (PNG with transparency works best).');
  }
  return out;
}

module.exports = {
  defaultRecipe,
  normalizeRecipe,
  RecipeError,
  OUTPUT_FORMATS,
  POSITIONS,
  ANCHORS,
};
