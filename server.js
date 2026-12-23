'use strict';

// Light Table: a local bulk image processor. Everything runs on this computer;
// the server only listens on 127.0.0.1 and nothing is sent anywhere else.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const express = require('express');
const multer = require('multer');
const yazl = require('yazl');

const config = require('./lib/config');
const processor = require('./lib/processor');
const { normalizeRecipe, defaultRecipe } = require('./lib/recipe');
const { PresetStore } = require('./lib/presets');
const { JobManager } = require('./lib/jobs');
const rename = require('./lib/rename');
const { friendlyError } = require('./lib/errors');

const DIRS = {
  originals: path.join(config.WORKSPACE_DIR, 'originals'),
  thumbs: path.join(config.WORKSPACE_DIR, 'thumbs'),
  previews: path.join(config.WORKSPACE_DIR, 'previews'),
  incoming: path.join(config.WORKSPACE_DIR, 'incoming'),
  trials: path.join(config.WORKSPACE_DIR, 'trials'),
  watermarks: path.join(config.DATA_DIR, 'watermarks'),
};

const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif', tiff: 'image/tiff', svg: 'image/svg+xml' };
const ID_RE = /^[0-9a-f-]{36}$/;
// The temporary workspace is a hidden folder, which Express refuses to serve unless allowed.
const SEND_OPTS = { dotfiles: 'allow' };

// ---------- in-memory registry of images on the table ----------
const files = new Map();
const store = {
  get: (id) => files.get(id) || null,
  list: () => [...files.values()].sort((a, b) => a.order - b.order),
};
let orderCounter = 0;

function publicFile(f) {
  return {
    id: f.id, name: f.name, size: f.size, order: f.order, format: f.format, width: f.width, height: f.height,
    hasAlpha: f.hasAlpha, pages: f.pages, metadata: f.metadata,
  };
}

async function removeFileArtifacts(f) {
  await Promise.allSettled([
    fsp.rm(f.path, { force: true }),
    fsp.rm(path.join(DIRS.thumbs, `${f.id}.webp`), { force: true }),
    fsp.rm(path.join(DIRS.previews, `${f.id}.png`), { force: true }),
  ]);
}

// ---------- small helpers ----------
function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function safeExt(name) {
  const ext = path.extname(name || '').toLowerCase();
  return processor.INPUT_EXTENSIONS.includes(ext) ? ext : '';
}

function contentDisposition(type, filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// De-duplicates concurrent generation of the same cached file and caps parallel work.
function createCache(limit) {
  const inflight = new Map();
  let running = 0;
  const waiting = [];
  const acquire = () => new Promise((resolve) => {
    if (running < limit) {
      running += 1;
      resolve();
    } else waiting.push(resolve);
  });
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };
  return async function ensure(target, build) {
    try {
      await fsp.access(target);
      return target;
    } catch { /* not cached yet */ }
    if (inflight.has(target)) return inflight.get(target);
    const p = (async () => {
      await acquire();
      try {
        const tmp = `${target}.${crypto.randomUUID()}.tmp${path.extname(target)}`;
        await build(tmp);
        await fsp.rename(tmp, target);
        return target;
      } finally {
        release();
        inflight.delete(target);
      }
    })();
    inflight.set(target, p);
    return p;
  };
}
const thumbCache = createCache(3);
const previewCache = createCache(2);

// ---------- app ----------
const presets = new PresetStore(config.DATA_DIR);
const jobs = new JobManager({ store, outputDir: config.OUTPUT_DIR, watermarkDir: DIRS.watermarks, concurrency: config.CONCURRENCY });
const app = express();
app.disable('x-powered-by');

let boundPort = config.PORT;

// Only answer requests addressed to this machine (blocks DNS-rebinding tricks from websites).
app.use((req, res, next) => {
  const host = (req.headers.host || '').toLowerCase();
  const allowed = [`localhost:${boundPort}`, `127.0.0.1:${boundPort}`, `[::1]:${boundPort}`];
  if (!allowed.includes(host)) return res.status(403).send('Light Table only accepts requests from this computer.');
  const origin = req.headers.origin;
  if (origin && req.method !== 'GET' && !allowed.some((h) => origin === `http://${h}`)) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: 0 }));
app.get('/js/rename.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'lib', 'rename.js')));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, DIRS.incoming),
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + (safeExt(req.query.name || file.originalname) || '.bin')),
  }),
  limits: { fileSize: config.MAX_FILE_MB * 1024 * 1024, files: 50 },
  fileFilter: (req, file, cb) => {
    const name = String(req.query.name || file.originalname || 'file');
    const ext = path.extname(name).toLowerCase();
    if (ext === '.heic' || ext === '.heif') {
      req.rejected.push({ name, reason: 'HEIC photos are not supported by the bundled image engine. Export them as JPG first.' });
      return cb(null, false);
    }
    if (!safeExt(name)) {
      req.rejected.push({ name, reason: `${ext ? ext.slice(1).toUpperCase() : 'This'} files are not supported. Use JPG, PNG, WebP, AVIF, GIF, TIFF or SVG.` });
      return cb(null, false);
    }
    cb(null, true);
  },
});

function runUpload(field, req, res) {
  req.rejected = [];
  return new Promise((resolve, reject) => {
    upload.array(field)(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

app.get('/api/state', (req, res) => {
  const job = jobs.latest();
  res.json({
    files: store.list().map(publicFile),
    presets: presets.list(),
    defaults: defaultRecipe(),
    job: job ? jobs.snapshot(job) : null,
    config: {
      maxFileMB: config.MAX_FILE_MB,
      maxFiles: config.MAX_FILES,
      inputExtensions: processor.INPUT_EXTENSIONS,
      outputDir: config.OUTPUT_DIR,
      concurrency: config.CONCURRENCY,
    },
  });
});

// Upload one or more images. The browser sends one file per request (name in ?name=)
// so progress is exact and one bad file never sinks the others.
app.post('/api/files', async (req, res) => {
  if (files.size >= config.MAX_FILES) throw httpError(400, `The table holds up to ${config.MAX_FILES} images. Process or clear some first.`);
  try {
    await runUpload('files', req, res);
  } catch (err) {
    for (const f of req.files || []) await fsp.rm(f.path, { force: true });
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ accepted: [], rejected: [{ name: String(req.query.name || 'file'), reason: `Larger than the ${config.MAX_FILE_MB} MB limit per image.` }] });
    }
    throw err;
  }
  const accepted = [];
  const rejected = [...req.rejected];
  for (const f of req.files || []) {
    const name = String(req.query.name || f.originalname || 'image').slice(0, 255);
    try {
      const info = await processor.inspect(f.path);
      const id = path.basename(f.path, path.extname(f.path));
      const finalPath = path.join(DIRS.originals, path.basename(f.path));
      await fsp.rename(f.path, finalPath);
      // The browser numbers files in the order they were chosen; uploads may finish in any order.
      const seq = Number.parseInt(req.query.seq, 10);
      const order = Number.isFinite(seq) && seq >= 0 ? seq : orderCounter;
      orderCounter = Math.max(orderCounter, order) + 1;
      const record = { id, name, size: f.size, path: finalPath, order, ...info };
      files.set(id, record);
      accepted.push(publicFile(record));
    } catch (err) {
      await fsp.rm(f.path, { force: true });
      const reason = err.code === 'UNSUPPORTED' || err.code === 'TOO_LARGE' ? err.message : friendlyError(err).message;
      rejected.push({ name, reason });
    }
  }
  res.status(accepted.length || !rejected.length ? 200 : 415).json({ accepted, rejected });
});

app.get('/api/files/:id/thumb', async (req, res) => {
  const f = store.get(req.params.id);
  if (!f) throw httpError(404, 'Image not found.');
  const target = path.join(DIRS.thumbs, `${f.id}.webp`);
  try {
    await thumbCache(target, (tmp) => processor.makeThumbnail(f.path, tmp, config.THUMB_SIZE));
  } catch (err) {
    throw httpError(422, friendlyError(err).message); // e.g. a damaged file: the frame shows "No preview"
  }
  res.set('Cache-Control', 'private, max-age=31536000, immutable').type('image/webp').sendFile(target, SEND_OPTS);
});

// The untouched original (or a lossless PNG rendering when the browser cannot show the format).
app.get('/api/files/:id/original', async (req, res) => {
  const f = store.get(req.params.id);
  if (!f) throw httpError(404, 'Image not found.');
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  if (processor.BROWSER_VIEWABLE.includes(f.format)) return res.type(MIME[f.format]).sendFile(f.path, SEND_OPTS);
  const target = path.join(DIRS.previews, `${f.id}.png`);
  await previewCache(target, (tmp) => processor.makePreview(f.path, tmp));
  res.type('image/png').sendFile(target, SEND_OPTS);
});

app.delete('/api/files/:id', async (req, res) => {
  const f = store.get(req.params.id);
  if (!f) throw httpError(404, 'Image not found.');
  files.delete(f.id);
  await removeFileArtifacts(f);
  res.json({ ok: true });
});

app.delete('/api/files', async (req, res) => {
  const all = store.list();
  files.clear();
  await Promise.all(all.map(removeFileArtifacts));
  res.json({ ok: true, removed: all.length });
});

// ---------- processing ----------
app.post('/api/jobs', async (req, res) => {
  const { fileIds, recipe, label } = req.body || {};
  if (!Array.isArray(fileIds) || !fileIds.length) throw httpError(400, 'Add some images before processing.');
  const normalized = normalizeRecipe(recipe);
  if (normalized.watermark.enabled && normalized.watermark.type === 'image') {
    try {
      await fsp.access(path.join(DIRS.watermarks, `${normalized.watermark.imageId}.png`));
    } catch {
      throw httpError(400, 'The watermark image is missing. Choose it again in the Watermark step.');
    }
  }
  const job = await jobs.create(fileIds.map(String), normalized, typeof label === 'string' ? label : '');
  res.status(201).json(jobs.snapshot(job));
});

function getJob(req) {
  const job = jobs.get(req.params.id);
  if (!job) throw httpError(404, 'That batch is no longer available. Process the images again.');
  return job;
}

app.get('/api/jobs/:id', (req, res) => res.json(jobs.snapshot(getJob(req))));

app.get('/api/jobs/:id/events', (req, res) => {
  const job = getJob(req);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const unsubscribe = jobs.subscribe(job, res);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
  });
});

app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = getJob(req);
  jobs.cancel(job);
  res.json({ ok: true, summary: jobs.summary(job) });
});

app.post('/api/jobs/:id/retry', (req, res) => {
  const job = getJob(req);
  const ids = Array.isArray(req.body && req.body.fileIds) ? req.body.fileIds.map(String) : null;
  const count = jobs.retry(job, ids);
  res.json({ ok: true, retried: count });
});

app.get('/api/jobs/:id/files/:fileId', (req, res) => {
  const job = getJob(req);
  const item = job.items.get(req.params.fileId);
  if (!item || item.status !== 'done') throw httpError(404, 'That processed image is not ready.');
  const disposition = req.query.download ? 'attachment' : 'inline';
  res.set('Content-Disposition', contentDisposition(disposition, item.outputName));
  res.set('Cache-Control', 'no-store');
  res.type(MIME[item.format] || 'application/octet-stream').sendFile(item.outputPath, SEND_OPTS, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'The processed file was moved or deleted from the output folder.' });
  });
});

app.get('/api/jobs/:id/zip', async (req, res) => {
  const job = getJob(req);
  const done = jobs.doneItems(job);
  if (!done.length) throw httpError(400, 'Nothing has been processed in this batch yet.');
  const present = [];
  for (const it of done) {
    try {
      await fsp.access(it.outputPath);
      present.push(it);
    } catch { /* skipped: file removed from the output folder */ }
  }
  if (!present.length) throw httpError(404, 'The processed files were moved or deleted from the output folder.');
  const zip = new yazl.ZipFile();
  // Images are already compressed, so they are stored as-is: faster and the same size.
  for (const it of present) zip.addFile(it.outputPath, it.outputName, { compress: false });
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', contentDisposition('attachment', `light-table_${job.folder}.zip`));
  zip.end({}, (total) => {
    if (total > 0) res.set('Content-Length', String(total));
    zip.outputStream.pipe(res);
  });
  zip.outputStream.on('error', () => res.destroy());
});

app.post('/api/jobs/:id/reveal', (req, res) => {
  const job = getJob(req);
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    const child = spawn(cmd, [job.outDir], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    res.json({ ok: true, path: job.outDir });
  } catch {
    res.json({ ok: false, path: job.outDir });
  }
});

// ---------- trial: run the current settings on one image without saving to the output folder ----------
const trials = new Map(); // id -> { path, format, outputName }
app.post('/api/trial', async (req, res) => {
  const { fileId, recipe } = req.body || {};
  const file = store.get(String(fileId));
  if (!file) throw httpError(404, 'Image not found.');
  const normalized = normalizeRecipe(recipe);
  const id = crypto.randomUUID();
  const outDir = path.join(DIRS.trials, id);
  await fsp.mkdir(outDir, { recursive: true });
  const started = Date.now();
  try {
    const result = await processor.processImage({
      file, recipe: normalized, outDir, index: store.list().indexOf(file), names: rename.createNameRegistry(), now: new Date(), watermarkDir: DIRS.watermarks,
    });
    trials.set(id, { path: result.outputPath, format: result.format, outputName: result.outputName, dir: outDir });
    // Keep only the most recent trials on disk.
    while (trials.size > 24) {
      const [oldId, old] = trials.entries().next().value;
      trials.delete(oldId);
      fsp.rm(old.dir, { recursive: true, force: true }).catch(() => {});
    }
    res.json({ id, url: `/api/trial/${id}`, outputName: result.outputName, size: result.size, width: result.width, height: result.height, format: result.format, ms: Date.now() - started });
  } catch (err) {
    await fsp.rm(outDir, { recursive: true, force: true });
    throw httpError(422, friendlyError(err).message);
  }
});

app.get('/api/trial/:id', (req, res) => {
  const t = trials.get(req.params.id);
  if (!t) throw httpError(404, 'Preview expired. Run it again.');
  res.set('Cache-Control', 'no-store').type(MIME[t.format] || 'application/octet-stream').sendFile(t.path, SEND_OPTS);
});

// ---------- presets ----------
app.get('/api/presets', (req, res) => res.json(presets.list()));

app.post('/api/presets', async (req, res) => {
  const { name, recipe } = req.body || {};
  const { preset, replaced } = await presets.save(name, recipe);
  res.status(replaced ? 200 : 201).json({ preset, replaced, presets: presets.list() });
});

app.delete('/api/presets/:id', async (req, res) => {
  await presets.remove(String(req.params.id));
  res.json({ ok: true, presets: presets.list() });
});

// ---------- watermark images ----------
app.post('/api/watermarks', async (req, res) => {
  try {
    await runUpload('file', req, res);
  } catch (err) {
    for (const f of req.files || []) await fsp.rm(f.path, { force: true });
    if (err.code === 'LIMIT_FILE_SIZE') throw httpError(413, `Watermark image is larger than ${config.MAX_FILE_MB} MB.`);
    throw err;
  }
  const f = (req.files || [])[0];
  if (!f) throw httpError(415, (req.rejected[0] && req.rejected[0].reason) || 'Choose a PNG, JPG, WebP or SVG file.');
  const id = crypto.randomUUID();
  try {
    const meta = await processor.normalizeWatermarkImage(f.path, path.join(DIRS.watermarks, `${id}.png`));
    res.status(201).json({ id, width: meta.width, height: meta.height, name: String(req.query.name || f.originalname) });
  } catch (err) {
    throw httpError(415, friendlyError(err).message);
  } finally {
    await fsp.rm(f.path, { force: true });
  }
});

app.get('/api/watermarks/:id', async (req, res) => {
  if (!ID_RE.test(req.params.id)) throw httpError(404, 'Watermark not found.');
  const file = path.join(DIRS.watermarks, `${req.params.id}.png`);
  try {
    await fsp.access(file);
  } catch {
    throw httpError(404, 'Watermark not found.');
  }
  res.type('image/png').sendFile(file, SEND_OPTS);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const message = status >= 500 ? friendlyError(err).message : err.message;
  if (status >= 500) console.error(err);
  if (res.headersSent) return res.end();
  res.status(status).json({ error: message });
});

// ---------- start ----------
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function prepareDirs() {
  // The workspace only holds temporary copies for a running session. Clear out folders
  // left by sessions that ended without cleaning up, but never one that is still running.
  try {
    for (const name of await fsp.readdir(config.WORKSPACE_ROOT)) {
      const m = /^session-(\d+)$/.exec(name);
      if (m && (Number(m[1]) === process.pid || !processAlive(Number(m[1])))) {
        await fsp.rm(path.join(config.WORKSPACE_ROOT, name), { recursive: true, force: true });
      }
    }
  } catch { /* first run: nothing to clean */ }
  for (const dir of [...Object.values(DIRS), config.OUTPUT_DIR]) await fsp.mkdir(dir, { recursive: true });
}

// If Light Table already runs on this port, reuse it instead of starting a second copy.
function findRunningCopy(port) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = require('http').get({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: `localhost:${port}` }, timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve(!!(data && data.config && Array.isArray(data.files)));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* the URL is printed anyway */ }
}

function listen(port, attemptsLeft) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, config.HOST);
    server.once('listening', () => resolve(server));
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && attemptsLeft > 0) resolve(listen(port + 1, attemptsLeft - 1));
      else reject(err);
    });
  });
}

async function start() {
  const wantOpen = process.argv.includes('--open') || process.env.OPEN_BROWSER === '1';
  if (await findRunningCopy(config.PORT)) {
    const url = `http://localhost:${config.PORT}`;
    console.log(`\n  Light Table is already running at ${url}\n`);
    if (wantOpen) openBrowser(url);
    return null;
  }
  await prepareDirs();
  await presets.load();
  const server = await listen(config.PORT, 10);
  boundPort = server.address().port;
  const url = `http://localhost:${boundPort}`;
  console.log('');
  console.log('  Light Table is running.');
  console.log(`  Open ${url} in your browser.`);
  console.log(`  Processed images are saved to: ${config.OUTPUT_DIR}`);
  console.log('  Press Ctrl+C to stop.');
  console.log('');
  if (wantOpen) openBrowser(url);

  const shutdown = () => {
    server.close();
    fs.rmSync(config.WORKSPACE_DIR, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error(`Light Table could not start: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { app, start };
