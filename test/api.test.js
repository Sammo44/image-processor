'use strict';

// API tests: uploads, validation, processing with live progress, retries, downloads,
// ZIP, presets, watermark images and the localhost-only guard.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SAMPLES = path.join(__dirname, 'samples');
let TMP;
let BASE;
let server;

async function sha(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function uploadFile(filePath, name = path.basename(filePath)) {
  const form = new FormData();
  form.append('files', new Blob([await fs.readFile(filePath)]), name);
  const res = await fetch(`${BASE}/api/files?name=${encodeURIComponent(name)}`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

async function json(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

// Reads the server-sent progress stream until the batch ends.
async function waitForJob(jobId) {
  const res = await fetch(`${BASE}/api/jobs/${jobId}/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block);
      const data = /^data: (.+)$/m.exec(block);
      if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
      if (ev && ev[1] === 'end') {
        await reader.cancel();
        return events;
      }
    }
  }
  return events;
}

function countZipEntries(buf) {
  let n = 0;
  for (let i = 0; i < buf.length - 4; i += 1) if (buf.readUInt32LE(i) === 0x02014b50) n += 1;
  return n;
}

before(async () => {
  try {
    await fs.access(path.join(SAMPLES, 'harbour-4000x3000.jpg'));
  } catch {
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'make-samples.js')], { stdio: 'inherit' });
  }
  TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'lighttable-api-'));
  Object.assign(process.env, {
    PORT: '0',
    WORKSPACE_DIR: path.join(TMP, 'workspace'),
    OUTPUT_DIR: path.join(TMP, 'output'),
    DATA_DIR: path.join(TMP, 'data'),
    MAX_FILE_MB: '3',
  });
  // PORT=0 asks the OS for a free port.
  const { start } = require('../server');
  server = await start();
  BASE = `http://localhost:${server.address().port}`;
});

after(async () => {
  server.close();
  await fs.rm(TMP, { recursive: true, force: true });
});

test('accepts images and rejects other files with a reason', async () => {
  const ok = await uploadFile(path.join(SAMPLES, 'meadow.webp'));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.accepted[0].format, 'webp');
  assert.deepEqual([ok.body.accepted[0].width, ok.body.accepted[0].height], [1920, 1080]);

  const txt = await uploadFile(path.join(SAMPLES, 'notes.txt'));
  assert.equal(txt.body.accepted.length, 0);
  assert.match(txt.body.rejected[0].reason, /not supported/);

  const fake = await uploadFile(path.join(SAMPLES, 'not-really-an-image.jpg'));
  assert.match(fake.body.rejected[0].reason, /not an image/);

  const heic = await uploadFile(path.join(SAMPLES, 'notes.txt'), 'IMG_0001.HEIC');
  assert.match(heic.body.rejected[0].reason, /HEIC/);
});

test('rejects files over the size limit', async () => {
  const big = path.join(TMP, 'big.jpg');
  await fs.writeFile(big, crypto.randomBytes(4 * 1024 * 1024));
  const res = await uploadFile(big);
  assert.equal(res.status, 413);
  assert.match(res.body.rejected[0].reason, /3 MB limit/);
});

test('keeps non-ASCII file names intact', async () => {
  const res = await uploadFile(path.join(SAMPLES, 'simple.gif'), 'Café – été 写真.gif');
  assert.equal(res.body.accepted[0].name, 'Café – été 写真.gif');
});

test('serves thumbnails and originals', async () => {
  const { body } = await json('GET', '/api/state');
  const webp = body.files.find((f) => f.format === 'webp');
  const thumb = await fetch(`${BASE}/api/files/${webp.id}/thumb`);
  assert.equal(thumb.headers.get('content-type'), 'image/webp');
  assert.ok((await thumb.arrayBuffer()).byteLength > 1000);
  const orig = await fetch(`${BASE}/api/files/${webp.id}/original`);
  assert.equal(orig.headers.get('content-type'), 'image/webp');
});

test('processes a batch with live progress, keeps originals untouched, then downloads', async () => {
  await json('DELETE', '/api/files');
  const sources = ['harbour-4000x3000.jpg', 'badge-transparent.png', 'dusk.avif', 'scan.tiff', 'damaged-truncated.jpg'];
  const hashes = {};
  const ids = [];
  for (const name of sources) {
    hashes[name] = await sha(path.join(SAMPLES, name));
    const up = await uploadFile(path.join(SAMPLES, name));
    if (up.body.accepted[0]) ids.push(up.body.accepted[0].id);
  }
  // The damaged JPEG is 1 MB of a 2.7 MB file: its header is fine, so it is accepted here and fails later.
  assert.equal(ids.length, 5);

  const created = await json('POST', '/api/jobs', {
    fileIds: ids,
    label: 'API test',
    recipe: { resize: { enabled: true, mode: 'percent', percent: 50 }, output: { format: 'jpeg' }, rename: { pattern: 'out-{n}', padding: 2 } },
  });
  assert.equal(created.status, 201);
  const events = await waitForJob(created.body.id);
  const end = events.find((e) => e.event === 'end');
  assert.ok(events.some((e) => e.event === 'item' && e.data.item.status === 'processing'), 'progress events stream in');
  assert.equal(end.data.summary.done, 4);
  assert.equal(end.data.summary.failed, 1);
  assert.ok(end.data.summary.outputBytes > 0 && end.data.summary.originalBytes > end.data.summary.outputBytes);

  const job = (await json('GET', `/api/jobs/${created.body.id}`)).body;
  const failed = job.items.find((i) => i.status === 'failed');
  assert.match(failed.error, /incomplete or damaged|damaged/);
  const names = job.items.filter((i) => i.status === 'done').map((i) => i.outputName).sort();
  assert.deepEqual(names, ['out-01.jpg', 'out-02.jpg', 'out-03.jpg', 'out-04.jpg']);

  // Outputs live in their own folder; originals are byte-for-byte unchanged.
  const outFiles = await fs.readdir(job.outDir);
  assert.equal(outFiles.length, 4);
  assert.ok(job.outDir.startsWith(process.env.OUTPUT_DIR));
  for (const name of sources) assert.equal(await sha(path.join(SAMPLES, name)), hashes[name], `${name} unchanged`);

  const doneItem = job.items.find((i) => i.status === 'done');
  const single = await fetch(`${BASE}/api/jobs/${job.id}/files/${doneItem.fileId}?download=1`);
  assert.equal(single.headers.get('content-type'), 'image/jpeg');
  assert.match(single.headers.get('content-disposition'), /attachment; filename="out-0\d\.jpg"/);

  const zip = await fetch(`${BASE}/api/jobs/${job.id}/zip`);
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  const zipBuf = Buffer.from(await zip.arrayBuffer());
  assert.equal(countZipEntries(zipBuf), 4);
  assert.equal(Number(zip.headers.get('content-length')), zipBuf.length);

  // Retrying the failed image re-runs only that one, in the same output folder.
  const retry = await json('POST', `/api/jobs/${job.id}/retry`, {});
  assert.equal(retry.body.retried, 1);
  const again = await waitForJob(job.id);
  assert.equal(again.find((e) => e.event === 'end').data.summary.failed, 1);
});

test('cancel stops queued images', async () => {
  const { body } = await json('GET', '/api/state');
  const ids = body.files.map((f) => f.id);
  const many = [...ids, ...ids, ...ids, ...ids];
  const created = await json('POST', '/api/jobs', { fileIds: many, recipe: { output: { format: 'avif' }, crop: { enabled: true, mode: 'aspect', ratioW: 1, ratioH: 1 } } });
  // ids repeat, so the job holds each image once
  await json('POST', `/api/jobs/${created.body.id}/cancel`);
  const events = await waitForJob(created.body.id);
  const summary = events.find((e) => e.event === 'end').data.summary;
  assert.equal(summary.queued, 0);
  assert.equal(summary.processing, 0);
  assert.equal(summary.done + summary.failed + summary.cancelled, summary.total);
});

test('invalid recipes are refused before anything runs', async () => {
  const { body } = await json('GET', '/api/state');
  const res = await json('POST', '/api/jobs', { fileIds: [body.files[0].id], recipe: { resize: { enabled: true, width: null, height: null } } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /width, a height/);
  const none = await json('POST', '/api/jobs', { fileIds: [], recipe: {} });
  assert.equal(none.status, 400);
});

test('presets: save, overwrite by name, persist, delete; built-ins are protected', async () => {
  const created = await json('POST', '/api/presets', { name: 'Client proofs', recipe: { output: { format: 'webp' } } });
  assert.equal(created.status, 201);
  const replaced = await json('POST', '/api/presets', { name: 'client proofs', recipe: { output: { format: 'avif' } } });
  assert.equal(replaced.body.replaced, true);
  const list = (await json('GET', '/api/presets')).body;
  const mine = list.filter((p) => !p.builtIn);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].recipe.output.format, 'avif');
  const onDisk = JSON.parse(await fs.readFile(path.join(process.env.DATA_DIR, 'presets.json'), 'utf8'));
  assert.equal(onDisk[0].recipe.output.format, 'avif');

  assert.equal((await json('DELETE', '/api/presets/builtin-web')).status, 400);
  assert.equal((await json('POST', '/api/presets', { name: 'Web large', recipe: {} })).status, 400);
  assert.equal((await json('DELETE', `/api/presets/${mine[0].id}`)).status, 200);
});

test('watermark image upload is used in processing', async () => {
  const form = new FormData();
  form.append('file', new Blob([await fs.readFile(path.join(SAMPLES, 'watermark-logo.png'))]), 'watermark-logo.png');
  const res = await fetch(`${BASE}/api/watermarks?name=watermark-logo.png`, { method: 'POST', body: form });
  assert.equal(res.status, 201);
  const wm = await res.json();
  const img = await fetch(`${BASE}/api/watermarks/${wm.id}`);
  assert.equal(img.headers.get('content-type'), 'image/png');

  const { body } = await json('GET', '/api/state');
  const target = body.files.find((f) => f.format === 'png');
  const created = await json('POST', '/api/jobs', { fileIds: [target.id], recipe: { watermark: { enabled: true, type: 'image', imageId: wm.id, position: 'center', size: 50 } } });
  const events = await waitForJob(created.body.id);
  assert.equal(events.find((e) => e.event === 'end').data.summary.done, 1);

  const missing = await json('POST', '/api/jobs', { fileIds: [target.id], recipe: { watermark: { enabled: true, type: 'image', imageId: '00000000-0000-0000-0000-000000000000' } } });
  assert.equal(missing.status, 400);
});

test('requests addressed to another host are refused', async () => {
  const http = require('http');
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/state', headers: { Host: 'attacker.example' } }, (res) => resolve(res.statusCode));
  });
  assert.equal(status, 403);
});

test('removing an image and clearing the table', async () => {
  const { body } = await json('GET', '/api/state');
  const first = body.files[0];
  assert.equal((await json('DELETE', `/api/files/${first.id}`)).status, 200);
  assert.equal((await fetch(`${BASE}/api/files/${first.id}/thumb`)).status, 404);
  const cleared = await json('DELETE', '/api/files');
  assert.ok(cleared.body.removed >= 1);
  assert.equal((await json('GET', '/api/state')).body.files.length, 0);
});
