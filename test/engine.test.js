'use strict';

// Engine tests: every image operation, run against the generated sample files.
// Run: npm test   (generates samples first if they are missing)
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const exifReader = require('exif-reader');

const processor = require('../lib/processor');
const { normalizeRecipe, RecipeError } = require('../lib/recipe');
const rename = require('../lib/rename');
const { friendlyError } = require('../lib/errors');

const SAMPLES = path.join(__dirname, 'samples');
let OUT;
let WM_DIR;
const files = {};

async function load(name) {
  const p = path.join(SAMPLES, name);
  const info = await processor.inspect(p);
  return { id: name, name, path: p, size: (await fs.stat(p)).size, ...info };
}

async function run(fileName, recipePatch, { index = 0, names } = {}) {
  const file = files[fileName] || (files[fileName] = await load(fileName));
  const recipe = normalizeRecipe(recipePatch);
  const outDir = await fs.mkdtemp(path.join(OUT, 'job-'));
  const result = await processor.processImage({
    file, recipe, outDir, index, names: names || rename.createNameRegistry(), now: new Date(2026, 11, 23, 9, 5, 7), watermarkDir: WM_DIR,
  });
  const meta = await sharp(result.outputPath).metadata();
  return { ...result, meta, file };
}

// Mean colour of a region, to check where a watermark landed.
// stats() reads the source, not the pipeline, so the region is rendered to a buffer first.
async function regionMean(input, left, top, width, height) {
  const region = await sharp(input).extract({ left, top, width, height }).png().toBuffer();
  const { channels } = await sharp(region).stats();
  return channels.slice(0, 3).map((c) => c.mean);
}

const diff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

before(async () => {
  try {
    await fs.access(path.join(SAMPLES, 'harbour-4000x3000.jpg'));
  } catch {
    const { execFileSync } = require('child_process');
    execFileSync(process.execPath, [path.join(__dirname, 'make-samples.js')], { stdio: 'inherit' });
  }
  OUT = await fs.mkdtemp(path.join(os.tmpdir(), 'lighttable-test-'));
  WM_DIR = path.join(OUT, 'watermarks');
  await fs.mkdir(WM_DIR);
  await processor.normalizeWatermarkImage(path.join(SAMPLES, 'watermark-logo.png'), path.join(WM_DIR, 'logo-0001.png'));
});

// ---------- reading input ----------

test('reads every supported input format with correct dimensions', async () => {
  const expected = {
    'harbour-4000x3000.jpg': ['jpeg', 4000, 3000],
    'portrait-exif-rotated.jpg': ['jpeg', 2000, 3000], // EXIF orientation 6 -> upright portrait
    'badge-transparent.png': ['png', 1200, 1200],
    'meadow.webp': ['webp', 1920, 1080],
    'dusk.avif': ['avif', 1600, 1200],
    'simple.gif': ['gif', 800, 600],
    'scan.tiff': ['tiff', 1200, 900],
    'vector.svg': ['svg', 900, 600],
    'deep-16bit.png': ['png', 1000, 800],
  };
  for (const [name, [format, w, h]] of Object.entries(expected)) {
    const info = await processor.inspect(path.join(SAMPLES, name));
    assert.equal(info.format, format, name);
    assert.equal(info.width, w, `${name} width`);
    assert.equal(info.height, h, `${name} height`);
  }
});

test('reports camera and GPS metadata found in the original', async () => {
  const info = await processor.inspect(path.join(SAMPLES, 'harbour-4000x3000.jpg'));
  assert.ok(info.metadata.exif > 0);
  assert.equal(info.metadata.details.camera, 'Lumen LX-100');
  assert.ok(info.metadata.details.gps, 'GPS should be detected');
  assert.ok(Math.abs(info.metadata.details.gps.lat - -33.85083) < 0.001);
});

test('rejects files that are not images', async () => {
  for (const name of ['not-really-an-image.jpg', 'notes.txt', 'report.pdf']) {
    await assert.rejects(processor.inspect(path.join(SAMPLES, name)), name);
  }
});

// ---------- resize ----------

test('resize by width keeps aspect ratio', async () => {
  const r = await run('harbour-4000x3000.jpg', { resize: { enabled: true, mode: 'dimensions', width: 800 } });
  assert.deepEqual([r.width, r.height], [800, 600]);
});

test('resize by height keeps aspect ratio', async () => {
  const r = await run('harbour-4000x3000.jpg', { resize: { enabled: true, mode: 'dimensions', width: null, height: 300 } });
  assert.deepEqual([r.width, r.height], [400, 300]);
});

test('resize by percentage', async () => {
  const r = await run('harbour-4000x3000.jpg', { resize: { enabled: true, mode: 'percent', percent: 25 } });
  assert.deepEqual([r.width, r.height], [1000, 750]);
});

test('resize does not enlarge unless allowed', async () => {
  const a = await run('simple.gif', { resize: { enabled: true, width: 1600 }, output: { format: 'png' } });
  assert.deepEqual([a.width, a.height], [800, 600]);
  const b = await run('simple.gif', { resize: { enabled: true, width: 1600, enlarge: true }, output: { format: 'png' } });
  assert.deepEqual([b.width, b.height], [1600, 1200]);
});

test('resize fit modes: cover crops, contain pads, inside fits', async () => {
  const cover = await run('harbour-4000x3000.jpg', { resize: { enabled: true, width: 500, height: 500, fit: 'cover' } });
  assert.deepEqual([cover.width, cover.height], [500, 500]);
  const contain = await run('harbour-4000x3000.jpg', { resize: { enabled: true, width: 500, height: 500, fit: 'contain', background: '#ff0000' } });
  assert.deepEqual([contain.width, contain.height], [500, 500]);
  const pad = await regionMean(contain.outputPath, 200, 2, 100, 20); // letterbox band at the top
  assert.ok(pad[0] > 200 && pad[1] < 60 && pad[2] < 60, `expected red padding, got ${pad}`);
  const inside = await run('harbour-4000x3000.jpg', { resize: { enabled: true, width: 500, height: 500, fit: 'inside' } });
  assert.deepEqual([inside.width, inside.height], [500, 375]);
});

// ---------- compression ----------

test('lower quality gives smaller files, and both beat the original', async () => {
  const hi = await run('harbour-4000x3000.jpg', { output: { format: 'jpeg', quality: { jpeg: 90 } } });
  const lo = await run('harbour-4000x3000.jpg', { output: { format: 'jpeg', quality: { jpeg: 40 } } });
  assert.ok(lo.size < hi.size, `q40 ${lo.size} should be < q90 ${hi.size}`);
  assert.ok(hi.size < hi.file.size, 'q90 re-encode with mozjpeg should beat the q92 original');
});

test('PNG colour reduction shrinks PNGs', async () => {
  const lossless = await run('badge-transparent.png', { output: { format: 'png' } });
  const palette = await run('badge-transparent.png', { output: { format: 'png', pngPalette: true, quality: { png: 60 } } });
  assert.ok(palette.size < lossless.size, `palette ${palette.size} vs lossless ${lossless.size}`);
});

// ---------- format conversion ----------

test('converts to JPG, PNG, WebP and AVIF', async () => {
  const expect = { jpeg: ['jpeg', '.jpg'], png: ['png', '.png'], webp: ['webp', '.webp'], avif: ['heif', '.avif'] };
  for (const [fmt, [metaFormat, ext]] of Object.entries(expect)) {
    const r = await run('meadow.webp', { output: { format: fmt } });
    assert.equal(r.meta.format, metaFormat, fmt);
    assert.ok(r.outputName.endsWith(ext), r.outputName);
    if (fmt === 'avif') assert.equal(r.meta.compression, 'av1');
  }
});

test('"same as original" keeps each file in its own format', async () => {
  assert.equal((await run('meadow.webp', {})).meta.format, 'webp');
  assert.equal((await run('badge-transparent.png', {})).meta.format, 'png');
  assert.equal((await run('vector.svg', {})).meta.format, 'png'); // SVG becomes PNG
});

test('transparent PNG to JPG is flattened onto the chosen background', async () => {
  const r = await run('badge-transparent.png', { output: { format: 'jpeg', background: '#ffffff' } });
  const corner = await regionMean(r.outputPath, 0, 0, 20, 20);
  assert.ok(corner.every((v) => v > 245), `corner should be white, got ${corner}`);
});

test('lossless WebP round-trips pixels exactly', async () => {
  const r = await run('badge-transparent.png', { output: { format: 'webp', lossless: true } });
  const a = await sharp(r.outputPath).raw().toBuffer();
  const b = await sharp(path.join(SAMPLES, 'badge-transparent.png')).raw().toBuffer();
  assert.ok(a.equals(b));
});

// ---------- crop ----------

test('crop to aspect ratio', async () => {
  const square = await run('harbour-4000x3000.jpg', { crop: { enabled: true, mode: 'aspect', ratioW: 1, ratioH: 1 } });
  assert.deepEqual([square.width, square.height], [3000, 3000]);
  const wide = await run('harbour-4000x3000.jpg', { crop: { enabled: true, mode: 'aspect', ratioW: 16, ratioH: 9 } });
  assert.deepEqual([wide.width, wide.height], [4000, 2250]);
});

test('crop anchor picks the side that is kept', async () => {
  const box = processor.aspectBox(4000, 3000, 1, 1, 'right');
  assert.deepEqual(box, { left: 1000, top: 0, width: 3000, height: 3000 });
  assert.deepEqual(processor.aspectBox(3000, 4000, 1, 1, 'bottom'), { left: 0, top: 1000, width: 3000, height: 3000 });
});

test('smart crop follows the subject', async () => {
  // Bright red subject on the far right of a plain image.
  const p = path.join(OUT, 'subject-right.png');
  await sharp({ create: { width: 1200, height: 400, channels: 3, background: '#2b3a4a' } })
    .composite([{ input: { create: { width: 160, height: 160, channels: 3, background: '#ff2200' } }, left: 1000, top: 120 }])
    .png().toFile(p);
  files['subject-right.png'] = { id: 's', name: 'subject-right.png', path: p, ...(await processor.inspect(p)) };
  const r = await run('subject-right.png', { crop: { enabled: true, mode: 'aspect', ratioW: 1, ratioH: 1, anchor: 'smart' }, output: { format: 'png' } });
  assert.deepEqual([r.width, r.height], [400, 400]);
  const m = await regionMean(r.outputPath, 0, 0, 400, 400);
  assert.ok(m[0] > 60, 'the cropped square should contain the red subject');
});

test('crop to an exact area in pixels and in percent', async () => {
  const px = await run('harbour-4000x3000.jpg', { crop: { enabled: true, mode: 'region', region: { unit: 'px', x: 100, y: 200, width: 1200, height: 800 } } });
  assert.deepEqual([px.width, px.height], [1200, 800]);
  const pct = await run('harbour-4000x3000.jpg', { crop: { enabled: true, mode: 'region', region: { unit: '%', x: 25, y: 25, width: 50, height: 50 } } });
  assert.deepEqual([pct.width, pct.height], [2000, 1500]);
});

test('crop area outside the image fails with a clear message', async () => {
  await assert.rejects(
    run('simple.gif', { crop: { enabled: true, mode: 'region', region: { unit: 'px', x: 5000, y: 0, width: 100, height: 100 } } }),
    /outside this image/,
  );
});

test('trim borders removes the white frame', async () => {
  const r = await run('product-white-border.jpg', { crop: { enabled: true, mode: 'trim', trimThreshold: 20 } });
  assert.ok(Math.abs(r.width - 900) <= 6 && Math.abs(r.height - 700) <= 6, `got ${r.width}x${r.height}`);
});

test('EXIF-rotated photos come out upright', async () => {
  const r = await run('portrait-exif-rotated.jpg', {});
  assert.deepEqual([r.width, r.height], [2000, 3000]);
  assert.ok(!r.meta.orientation || r.meta.orientation === 1);
});

test('ratio crop then one-sided resize gives the exact ratio', async () => {
  // 1600x1067 cropped to 4:5 is 854x1067 (not exactly 4:5); at 1080 wide it must be 1080x1350.
  const r = await run('Holiday Photo 01.JPG', { crop: { enabled: true, mode: 'aspect', ratioW: 4, ratioH: 5 }, resize: { enabled: true, width: 1080, enlarge: true } });
  assert.deepEqual([r.width, r.height], [1080, 1350]);
  const small = await run('Holiday Photo 01.JPG', { crop: { enabled: true, mode: 'aspect', ratioW: 4, ratioH: 5 }, resize: { enabled: true, width: 400 } });
  assert.deepEqual([small.width, small.height], [400, 500]);
});

// ---------- watermarks ----------

test('text watermark is stamped in the chosen corner only', async () => {
  const base = await run('harbour-4000x3000.jpg', { resize: { enabled: true, width: 1200 }, output: { format: 'png' } });
  const marked = await run('harbour-4000x3000.jpg', {
    resize: { enabled: true, width: 1200 },
    output: { format: 'png' },
    watermark: { enabled: true, type: 'text', text: 'SAMPLE', color: '#ffffff', size: 30, opacity: 100, position: 'bottom-right', shadow: false },
  });
  assert.deepEqual([marked.width, marked.height], [1200, 900]);
  const br = (f) => regionMean(f, 780, 800, 380, 70);
  const tl = (f) => regionMean(f, 20, 20, 300, 100);
  assert.ok(diff(await br(marked.outputPath), await br(base.outputPath)) > 10, 'bottom-right should change');
  assert.ok(diff(await tl(marked.outputPath), await tl(base.outputPath)) < 1, 'top-left should be untouched');
});

test('image watermark and tiled watermark', async () => {
  const base = await run('meadow.webp', { output: { format: 'png' } });
  const logo = await run('meadow.webp', { output: { format: 'png' }, watermark: { enabled: true, type: 'image', imageId: 'logo-0001', size: 25, opacity: 100, position: 'top-left', margin: 2 } });
  const tl = (f) => regionMean(f, 20, 20, 480, 160);
  assert.ok(diff(await tl(logo.outputPath), await tl(base.outputPath)) > 5, 'logo should appear top-left');

  const tiled = await run('meadow.webp', { output: { format: 'png' }, watermark: { enabled: true, type: 'text', text: 'PROOF', size: 12, opacity: 60, position: 'tile' } });
  const quads = [[0, 0], [960, 0], [0, 540], [960, 540]];
  for (const [x, y] of quads) {
    const a = await regionMean(tiled.outputPath, x, y, 960, 540);
    const b = await regionMean(base.outputPath, x, y, 960, 540);
    assert.ok(diff(a, b) > 0.5, `tile should cover quadrant ${x},${y}`);
  }
});

test('a missing watermark image fails clearly', async () => {
  await assert.rejects(
    run('meadow.webp', { watermark: { enabled: true, type: 'image', imageId: 'does-not-exist', size: 20 } }),
    /watermark image is missing/,
  );
});

// ---------- metadata ----------

test('metadata: remove strips EXIF, GPS and colour profile', async () => {
  const r = await run('harbour-4000x3000.jpg', { metadata: { mode: 'strip' } });
  assert.equal(r.meta.exif, undefined);
  assert.equal(r.meta.icc, undefined);
  assert.equal(r.meta.xmp, undefined);
});

test('metadata: keep carries EXIF and GPS over', async () => {
  const r = await run('harbour-4000x3000.jpg', { metadata: { mode: 'keep' } });
  const e = exifReader(r.meta.exif);
  assert.equal(e.Image.Model, 'LX-100');
  assert.ok(e.GPSInfo && e.GPSInfo.GPSLatitude);
});

test('metadata: keep with a watermark still carries EXIF over', async () => {
  const r = await run('harbour-4000x3000.jpg', { metadata: { mode: 'keep' }, resize: { enabled: true, width: 800 }, watermark: { enabled: true, text: 'x' } });
  assert.ok(r.meta.exif, 'EXIF should survive the watermark path');
});

test('metadata: colour-profile-only keeps ICC, drops EXIF', async () => {
  const r = await run('wide-gamut-p3.jpg', { metadata: { mode: 'icc' } });
  assert.ok(r.meta.icc, 'ICC kept');
  assert.equal(r.meta.exif, undefined);
});

test('removing a P3 profile converts colours to sRGB instead of shifting them', async () => {
  const stripped = await run('wide-gamut-p3.jpg', { metadata: { mode: 'strip' }, output: { format: 'png' } });
  const reference = await sharp(path.join(SAMPLES, 'wide-gamut-p3.jpg')).toColourspace('srgb').png().toBuffer();
  const a = await regionMean(stripped.outputPath, 600, 400, 100, 100);
  const b = await regionMean(reference, 600, 400, 100, 100);
  assert.ok(diff(a, b) < 1.5, `${a} vs ${b}`);
});

// ---------- naming ----------

test('rename pattern with counter, padding, dimensions and date', async () => {
  const r = await run('harbour-4000x3000.jpg', {
    resize: { enabled: true, width: 640 },
    output: { format: 'webp' },
    rename: { pattern: 'trip-{n}-{w}x{h}-{date}', start: 7, padding: 3 },
  }, { index: 2 });
  assert.equal(r.outputName, 'trip-009-640x480-2026-12-23.webp');
});

test('rename: lower case, spaces to dashes, unsafe characters removed', () => {
  const name = rename.render({ pattern: '{name} / final?', case: 'lower', spaces: '-', start: 1, padding: 1 }, { originalName: 'Holiday Photo 01.JPG', index: 0 });
  assert.equal(name, 'holiday-photo-01-final');
});

test('rename: duplicate names get a numbered suffix', () => {
  const reg = rename.createNameRegistry();
  assert.equal(reg.reserve('photo', '.jpg'), 'photo.jpg');
  assert.equal(reg.reserve('Photo', '.jpg'), 'Photo-2.jpg');
  assert.equal(reg.reserve('photo', '.jpg'), 'photo-3.jpg');
});

test('rename: unknown tokens are reported', () => {
  assert.deepEqual(rename.unknownTokens('{name}-{camera}-{n:4}'), ['{camera}']);
});

// ---------- failures and validation ----------

test('a damaged image fails with a readable message', async () => {
  const p = path.join(SAMPLES, 'damaged-truncated.jpg');
  const info = await processor.inspect(p); // header is intact, so inspection passes
  const file = { id: 'd', name: 'damaged-truncated.jpg', path: p, ...info };
  let error;
  try {
    await processor.processImage({ file, recipe: normalizeRecipe({}), outDir: OUT, index: 0, names: rename.createNameRegistry(), now: new Date(), watermarkDir: WM_DIR });
  } catch (err) {
    error = err;
  }
  assert.ok(error, 'processing should fail');
  assert.match(friendlyError(error).message, /incomplete or damaged|damaged/);
});

test('recipe validation catches impossible settings and clamps numbers', () => {
  assert.throws(() => normalizeRecipe({ resize: { enabled: true, mode: 'dimensions', width: null, height: null } }), RecipeError);
  assert.throws(() => normalizeRecipe({ watermark: { enabled: true, type: 'text', text: '   ' } }), RecipeError);
  const r = normalizeRecipe({ output: { quality: { jpeg: 900 } }, resize: { percent: -5 } });
  assert.equal(r.output.quality.jpeg, 100);
  assert.equal(r.resize.percent, 1);
});

// ---------- everything at once ----------

test('several operations in one workflow', async () => {
  const r = await run('harbour-4000x3000.jpg', {
    crop: { enabled: true, mode: 'aspect', ratioW: 4, ratioH: 5 },
    resize: { enabled: true, width: 1080 },
    watermark: { enabled: true, type: 'text', text: '© Studio', size: 25, position: 'bottom' },
    output: { format: 'avif', quality: { avif: 50 } },
    metadata: { mode: 'strip' },
    rename: { pattern: 'insta-{n}', padding: 2 },
  });
  assert.deepEqual([r.width, r.height], [1080, 1350]);
  assert.equal(r.meta.compression, 'av1');
  assert.equal(r.meta.exif, undefined);
  assert.equal(r.outputName, 'insta-01.avif');
  assert.ok(r.size < r.file.size / 5, `expected big saving, got ${r.size} vs ${r.file.size}`);
});
