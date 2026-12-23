'use strict';

const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const exifReader = require('exif-reader');
const rename = require('./rename');

const FONT_FILE = path.join(__dirname, '..', 'assets', 'fonts', 'Archivo-Bold.ttf');
const FONT_NAME = 'Archivo Bold';
const PIXEL_LIMIT = 268402689; // sharp's default (0x3FFF * 0x3FFF)
const TIMEOUT_SECONDS = 180;

// Formats sharp can decode with its bundled libvips build. HEIC is not included in the
// prebuilt binaries (only AV1-based AVIF), so it is reported as unsupported.
const INPUT_FORMATS = ['jpeg', 'png', 'webp', 'avif', 'gif', 'tiff', 'svg'];
const INPUT_EXTENSIONS = ['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.avif', '.gif', '.tif', '.tiff', '.svg'];
const EXT = { jpeg: '.jpg', png: '.png', webp: '.webp', avif: '.avif', gif: '.gif', tiff: '.tif' };
const BROWSER_VIEWABLE = ['jpeg', 'png', 'webp', 'avif', 'gif'];

const GRAVITY = {
  'top-left': 'northwest', top: 'north', 'top-right': 'northeast',
  left: 'west', center: 'centre', right: 'east',
  'bottom-left': 'southwest', bottom: 'south', 'bottom-right': 'southeast',
};

const EFFORT = {
  fast: { mozjpeg: false, webp: 2, avif: 2, pngLevel: 6, pngEffort: 4, gif: 4 },
  balanced: { mozjpeg: true, webp: 4, avif: 4, pngLevel: 8, pngEffort: 7, gif: 7 },
  small: { mozjpeg: true, webp: 6, avif: 7, pngLevel: 9, pngEffort: 10, gif: 10 },
};

function openImage(input) {
  return sharp(input, { autoOrient: true, failOn: 'error', limitInputPixels: PIXEL_LIMIT })
    .timeout({ seconds: TIMEOUT_SECONDS });
}

// sharp reports the container format for AVIF as "heif".
function normalizeFormat(meta) {
  if (meta.format === 'heif') return meta.compression === 'av1' ? 'avif' : 'heic';
  return meta.format;
}

function summarizeExif(buf) {
  if (!buf) return null;
  try {
    const e = exifReader(buf);
    const img = e.Image || {};
    const photo = e.Photo || {};
    const gps = e.GPSInfo || {};
    const summary = {};
    const camera = [img.Make, img.Model].filter(Boolean).join(' ').trim();
    if (camera) summary.camera = camera;
    const taken = photo.DateTimeOriginal || img.DateTime;
    if (taken instanceof Date && !Number.isNaN(taken.getTime())) summary.taken = taken.toISOString();
    if (img.Software) summary.software = String(img.Software).slice(0, 80);
    if (img.Artist) summary.artist = String(img.Artist).slice(0, 80);
    if (img.Copyright) summary.copyright = String(img.Copyright).slice(0, 80);
    if (Array.isArray(gps.GPSLatitude) && Array.isArray(gps.GPSLongitude)) {
      const toDeg = (a) => a[0] + (a[1] || 0) / 60 + (a[2] || 0) / 3600;
      let lat = toDeg(gps.GPSLatitude);
      let lon = toDeg(gps.GPSLongitude);
      if (gps.GPSLatitudeRef === 'S') lat = -lat;
      if (gps.GPSLongitudeRef === 'W') lon = -lon;
      if (Number.isFinite(lat) && Number.isFinite(lon)) summary.gps = { lat: +lat.toFixed(5), lon: +lon.toFixed(5) };
    }
    return summary;
  } catch {
    return null;
  }
}

// Reads the header of an uploaded file. Throws if it is not a readable image.
async function inspect(filePath) {
  const meta = await sharp(filePath, { limitInputPixels: PIXEL_LIMIT }).metadata();
  const format = normalizeFormat(meta);
  if (!INPUT_FORMATS.includes(format)) {
    const err = new Error(format === 'heic'
      ? 'HEIC photos are not supported by the bundled image engine. Export them as JPG first.'
      : `Unsupported image type: ${format || 'unknown'}.`);
    err.code = 'UNSUPPORTED';
    throw err;
  }
  if (!meta.width || !meta.height) {
    const err = new Error('The image has no readable dimensions.');
    err.code = 'UNSUPPORTED';
    throw err;
  }
  if (meta.width * meta.height > PIXEL_LIMIT) {
    const err = new Error('The image is larger than the 268-megapixel safety limit.');
    err.code = 'TOO_LARGE';
    throw err;
  }
  const rotated = (meta.orientation || 1) >= 5;
  return {
    format,
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
    hasAlpha: !!meta.hasAlpha,
    pages: meta.pages || 1,
    space: meta.space,
    metadata: {
      exif: meta.exif ? meta.exif.length : 0,
      icc: meta.icc ? meta.icc.length : 0,
      xmp: meta.xmp ? meta.xmp.length : 0,
      iptc: meta.iptc ? meta.iptc.length : 0,
      details: summarizeExif(meta.exif),
    },
  };
}

async function readMetadataSummary(filePath) {
  const meta = await sharp(filePath).metadata();
  return {
    exif: meta.exif ? meta.exif.length : 0,
    icc: meta.icc ? meta.icc.length : 0,
    xmp: meta.xmp ? meta.xmp.length : 0,
    iptc: meta.iptc ? meta.iptc.length : 0,
    details: summarizeExif(meta.exif),
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function aspectBox(W, H, ratioW, ratioH, anchor) {
  const target = ratioW / ratioH;
  let cw = W;
  let ch = Math.round(W / target);
  if (ch > H) {
    ch = H;
    cw = Math.round(H * target);
  }
  cw = clamp(cw, 1, W);
  ch = clamp(ch, 1, H);
  const fx = anchor.includes('left') ? 0 : anchor.includes('right') ? 1 : 0.5;
  const fy = anchor.includes('top') ? 0 : anchor.includes('bottom') ? 1 : 0.5;
  return { left: Math.round((W - cw) * fx), top: Math.round((H - ch) * fy), width: cw, height: ch };
}

function regionBox(W, H, region) {
  const pct = region.unit === '%';
  const x = pct ? (region.x / 100) * W : region.x;
  const y = pct ? (region.y / 100) * H : region.y;
  const w = pct ? (region.width / 100) * W : region.width;
  const h = pct ? (region.height / 100) * H : region.height;
  const left = Math.round(clamp(x, 0, W));
  const top = Math.round(clamp(y, 0, H));
  const width = Math.round(Math.min(w, W - left));
  const height = Math.round(Math.min(h, H - top));
  if (width < 1 || height < 1) {
    throw new Error(`The crop area falls outside this image (${W}×${H}). Use a smaller area or percentages.`);
  }
  return { left, top, width, height };
}

// Finds the most interesting region on a small proxy (fast), then scales it back up.
async function smartBox(input, W, H, ratioW, ratioH) {
  const box = aspectBox(W, H, ratioW, ratioH, 'center');
  if (box.width === W && box.height === H) return box;
  const s = Math.min(1, 640 / Math.max(W, H));
  const sw = Math.max(1, Math.round(W * s));
  const sh = Math.max(1, Math.round(H * s));
  const small = await openImage(input).resize(sw, sh, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const tw = clamp(Math.round(box.width * s), 1, sw);
  const th = clamp(Math.round(box.height * s), 1, sh);
  const { info } = await sharp(small.data, { raw: { width: small.info.width, height: small.info.height, channels: small.info.channels } })
    .resize(tw, th, { fit: 'cover', position: sharp.strategy.attention })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const left = Math.round(Math.abs(info.cropOffsetLeft || 0) / s);
  const top = Math.round(Math.abs(info.cropOffsetTop || 0) / s);
  return { left: clamp(left, 0, W - box.width), top: clamp(top, 0, H - box.height), width: box.width, height: box.height };
}

async function trimBox(input, threshold) {
  const { info } = await openImage(input).trim({ threshold }).raw().toBuffer({ resolveWithObject: true });
  return {
    left: Math.abs(info.trimOffsetLeft || 0),
    top: Math.abs(info.trimOffsetTop || 0),
    width: info.width,
    height: info.height,
  };
}

async function planCrop(input, file, crop) {
  if (!crop.enabled) return null;
  const W = file.width;
  const H = file.height;
  if (crop.mode === 'trim') return trimBox(input, crop.trimThreshold);
  if (crop.mode === 'region') return regionBox(W, H, crop.region);
  if (crop.anchor === 'smart') return smartBox(input, W, H, crop.ratioW, crop.ratioH);
  return aspectBox(W, H, crop.ratioW, crop.ratioH, crop.anchor);
}

function planResize(W, H, resize) {
  if (!resize.enabled) return null;
  if (resize.mode === 'percent') {
    const p = resize.percent / 100;
    return { width: Math.max(1, Math.round(W * p)), height: Math.max(1, Math.round(H * p)), fit: 'fill' };
  }
  return {
    width: resize.width || undefined,
    height: resize.height || undefined,
    fit: resize.fit,
    withoutEnlargement: !resize.enlarge,
    background: { ...hexToRgb(resize.background), alpha: 1 }, // fill colour for "contain"
  };
}

function hexToRgb(hex) {
  const h = (hex || '#ffffff').replace('#', '');
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

function escapeMarkup(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

async function renderText(text, colorHex, fontPx) {
  const markup = `<span foreground="${colorHex}">${escapeMarkup(text)}</span>`;
  return sharp({ text: { text: markup, font: `${FONT_NAME} ${fontPx}`, fontfile: FONT_FILE, rgba: true, dpi: 72 } })
    .png()
    .toBuffer({ resolveWithObject: true });
}

async function textWatermark(wm, targetW) {
  const ref = await renderText(wm.text, wm.color, 100);
  const fontPx = clamp(Math.round((100 * targetW) / Math.max(1, ref.info.width)), 6, 2000);
  const fg = await renderText(wm.text, wm.color, fontPx);
  if (!wm.shadow) return fg.data;
  // Soft dark shadow so light text stays readable on bright areas.
  const sigma = Math.max(0.6, fontPx * 0.05);
  const off = Math.max(1, Math.round(fontPx * 0.04));
  const pad = Math.ceil(sigma * 3) + off;
  const dark = await renderText(wm.text, '#000000', fontPx);
  const shadow = await sharp(dark.data)
    .extend({ top: pad + off, left: pad + off, bottom: pad - off, right: pad - off, background: TRANSPARENT })
    .blur(sigma)
    .ensureAlpha()
    .linear([1, 1, 1, 0.55], [0, 0, 0, 0])
    .png()
    .toBuffer();
  return sharp(shadow).composite([{ input: fg.data, left: pad, top: pad }]).png().toBuffer();
}

async function imageWatermark(wm, targetW, watermarkDir) {
  const file = path.join(watermarkDir, `${wm.imageId}.png`);
  try {
    await fs.access(file);
  } catch {
    throw new Error('The watermark image is missing. Choose it again in the Watermark step.');
  }
  return sharp(file).resize({ width: Math.max(1, targetW) }).png().toBuffer();
}

// Watermark overlays are cached per output size: batches usually share a few sizes.
const overlayCache = new Map();
const OVERLAY_CACHE_MAX = 48;

async function buildOverlay(wm, W, H, watermarkDir) {
  const key = JSON.stringify([wm.type, wm.text, wm.color, wm.shadow, wm.imageId, wm.size, wm.opacity, wm.position, wm.margin, wm.angle, W, H]);
  if (overlayCache.has(key)) return overlayCache.get(key);

  let targetW = Math.max(4, Math.round((W * wm.size) / 100));
  let mark = wm.type === 'text' ? await textWatermark(wm, targetW) : await imageWatermark(wm, targetW, watermarkDir);
  mark = await sharp(mark).ensureAlpha().linear([1, 1, 1, wm.opacity / 100], [0, 0, 0, 0]).png().toBuffer({ resolveWithObject: true });

  let overlay;
  if (wm.position === 'tile') {
    let tile = mark.data;
    if (wm.angle) tile = await sharp(tile).rotate(wm.angle, { background: TRANSPARENT }).png().toBuffer();
    const m = await sharp(tile).metadata();
    const gapX = Math.round(m.width * 0.5);
    const gapY = Math.round(m.height * 0.9);
    tile = await sharp(tile).extend({ top: gapY, bottom: gapY, left: gapX, right: gapX, background: TRANSPARENT }).png().toBuffer();
    const t = await sharp(tile).metadata();
    if (t.width > W || t.height > H) {
      tile = await sharp(tile).resize({ width: W, height: H, fit: 'inside' }).png().toBuffer();
    }
    overlay = { input: tile, tile: true, gravity: 'northwest' };
  } else {
    const margin = wm.position === 'center' ? 0 : Math.round((Math.min(W, H) * wm.margin) / 100);
    let { width: mw, height: mh } = mark.info;
    let data = mark.data;
    // Never let the overlay (plus its margin) exceed the image.
    const maxW = W - 2 * margin;
    const maxH = H - 2 * margin;
    if (mw > maxW || mh > maxH) {
      const r = await sharp(data).resize({ width: Math.max(1, maxW), height: Math.max(1, maxH), fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
      data = r.data;
      mw = r.info.width;
      mh = r.info.height;
    }
    if (margin > 0) {
      data = await sharp(data).extend({ top: margin, bottom: margin, left: margin, right: margin, background: TRANSPARENT }).png().toBuffer();
    }
    overlay = { input: data, gravity: GRAVITY[wm.position] };
  }

  overlayCache.set(key, overlay);
  if (overlayCache.size > OVERLAY_CACHE_MAX) overlayCache.delete(overlayCache.keys().next().value);
  return overlay;
}

function resolveFormat(recipeFormat, inputFormat) {
  if (recipeFormat !== 'original') return recipeFormat;
  if (inputFormat === 'svg') return 'png';
  return EXT[inputFormat] ? inputFormat : 'png';
}

function applyEncoder(pipeline, fmt, output) {
  const e = EFFORT[output.effort] || EFFORT.balanced;
  const q = output.quality;
  switch (fmt) {
    case 'jpeg':
      return pipeline.jpeg({ quality: q.jpeg, mozjpeg: e.mozjpeg, progressive: true });
    case 'png':
      return output.pngPalette
        ? pipeline.png({ palette: true, quality: q.png, effort: e.pngEffort, compressionLevel: e.pngLevel })
        : pipeline.png({ compressionLevel: e.pngLevel, adaptiveFiltering: true });
    case 'webp':
      return pipeline.webp({ quality: q.webp, lossless: output.lossless, effort: e.webp });
    case 'avif':
      return pipeline.avif({ quality: q.avif, lossless: output.lossless, effort: e.avif });
    case 'gif':
      return pipeline.gif({ effort: e.gif });
    case 'tiff':
      return pipeline.tiff({ compression: 'lzw' });
    default:
      throw new Error(`Unknown output format: ${fmt}`);
  }
}

function applyMetadata(pipeline, mode) {
  if (mode === 'keep') return pipeline.keepMetadata();
  if (mode === 'icc') return pipeline.keepIccProfile();
  return pipeline; // sharp strips EXIF, XMP, IPTC and ICC by default (pixels are converted to sRGB)
}

/**
 * Runs one image through the recipe and writes the result to outDir.
 * file: { id, name, path, format, width, height } (width/height already EXIF-oriented)
 * Returns { outputName, outputPath, size, width, height, format }.
 */
async function processImage({ file, recipe, outDir, index, names, now, watermarkDir }) {
  const input = file.path;
  const fmt = resolveFormat(recipe.output.format, file.format);

  const box = await planCrop(input, file, recipe.crop);
  const W1 = box ? box.width : file.width;
  const H1 = box ? box.height : file.height;
  const resizeOpts = planResize(W1, H1, recipe.resize);
  // A ratio crop lands on whole pixels (e.g. 854x1067 for 4:5), so a one-sided resize
  // would inherit that rounding (1080x1349). Set the other side from the exact ratio instead.
  if (resizeOpts && box && recipe.crop.mode === 'aspect' && recipe.resize.mode === 'dimensions'
      && (!resizeOpts.width !== !resizeOpts.height)) {
    const ratio = recipe.crop.ratioW / recipe.crop.ratioH;
    const w = resizeOpts.width || Math.round(resizeOpts.height * ratio);
    const h = resizeOpts.height || Math.round(resizeOpts.width / ratio);
    if (recipe.resize.enlarge || (w <= W1 && h <= H1)) Object.assign(resizeOpts, { width: w, height: h, fit: 'cover' });
  }

  const geometry = () => {
    const p = openImage(input);
    if (box) p.extract(box);
    if (resizeOpts) p.resize(resizeOpts);
    return p;
  };

  let pipeline;
  if (recipe.watermark.enabled) {
    // Watermark size depends on the exact final dimensions, so render the geometry first.
    const pre = await geometry().raw().toBuffer({ resolveWithObject: true });
    const overlay = await buildOverlay(recipe.watermark, pre.info.width, pre.info.height, watermarkDir);
    if (recipe.metadata.mode === 'strip') {
      pipeline = sharp(pre.data, { raw: { width: pre.info.width, height: pre.info.height, channels: pre.info.channels } });
    } else {
      pipeline = geometry(); // decode again from the original so its metadata can be carried over
    }
    pipeline.composite([overlay]);
  } else {
    pipeline = geometry();
  }

  if (fmt === 'jpeg') pipeline.flatten({ background: recipe.output.background });
  applyMetadata(pipeline, recipe.metadata.mode);
  applyEncoder(pipeline, fmt, recipe.output);

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  const base = rename.render(recipe.rename, {
    originalName: file.name,
    index,
    width: info.width,
    height: info.height,
    ext: EXT[fmt].slice(1),
    now,
  });
  const outputName = names.reserve(base, EXT[fmt]);
  const outputPath = path.join(outDir, outputName);
  try {
    await fs.writeFile(outputPath, data, { flag: 'wx' });
  } catch (err) {
    names.release(outputName);
    throw err;
  }
  return { outputName, outputPath, size: data.length, width: info.width, height: info.height, format: fmt };
}

async function makeThumbnail(input, outPath, maxSide) {
  await openImage(input)
    .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78, effort: 2 })
    .toFile(outPath);
}

async function makePreview(input, outPath) {
  await openImage(input).png({ compressionLevel: 3 }).toFile(outPath);
}

async function normalizeWatermarkImage(input, outPath) {
  await openImage(input).resize(4000, 4000, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().png().toFile(outPath);
  return sharp(outPath).metadata();
}

module.exports = {
  INPUT_FORMATS,
  INPUT_EXTENSIONS,
  BROWSER_VIEWABLE,
  EXT,
  PIXEL_LIMIT,
  inspect,
  readMetadataSummary,
  processImage,
  makeThumbnail,
  makePreview,
  normalizeWatermarkImage,
  resolveFormat,
  // exported for tests
  aspectBox,
  regionBox,
  planResize,
};
