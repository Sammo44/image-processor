// Light Table page: the table of images, uploads, processing, results and presets.
import { $, $$, formatBytes, formatDuration, formatChange, changePct, padNumber, toast, deepMerge, clone, FORMAT_LABEL } from './util.js';
import { api, uploadOne } from './api.js';
import { createRecipeForm } from './recipe-form.js';
import { createLoupe } from './loupe.js';

const UPLOAD_CONCURRENCY = 4;
const STORE_KEY = 'lightTable.recipe.v1';
const PRESET_KEY = 'lightTable.preset.v1';

const state = {
  config: null,
  defaults: null,
  files: [],
  byId: new Map(),
  presets: [],
  activePresetId: '',
  dirty: false,
  job: null, // { id, folder, outDir, recipe, items: Map, summary }
  events: null,
  uploads: { queue: [], active: 0, total: 0, done: 0, bytesTotal: 0, bytesDone: 0, inflight: new Map() },
  rejected: [],
};

const els = {
  sheet: $('#sheet'),
  empty: $('#empty'),
  table: $('#table'),
  strip: $('#strip'),
  status: $('#strip-status'),
  meter: $('#meter'),
  meterFill: $('#meter-fill'),
  stats: $('#stats'),
  process: $('#process'),
  railNote: $('#rail-note'),
  presetSelect: $('#preset-select'),
  presetState: $('#preset-state'),
  fileInput: $('#file-input'),
  folderInput: $('#folder-input'),
};

// ---------- recipe & presets ----------
const form = createRecipeForm({
  form: $('#recipe-form'),
  getFiles: () => state.files,
  onChange: () => {
    state.dirty = !!state.activePresetId;
    saveLocal();
    renderPresetState();
  },
});

function saveLocal() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(form.get()));
    localStorage.setItem(PRESET_KEY, JSON.stringify({ id: state.activePresetId, dirty: state.dirty }));
  } catch { /* private mode: settings just won't persist */ }
}

function loadLocal() {
  try {
    const recipe = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    const preset = JSON.parse(localStorage.getItem(PRESET_KEY) || 'null');
    return { recipe, preset };
  } catch {
    return {};
  }
}

function renderPresets() {
  const sel = els.presetSelect;
  const builtIn = state.presets.filter((p) => p.builtIn);
  const mine = state.presets.filter((p) => !p.builtIn);
  sel.innerHTML = '';
  const custom = new Option('Custom settings', '');
  sel.add(custom);
  const g1 = document.createElement('optgroup');
  g1.label = 'Built-in';
  builtIn.forEach((p) => g1.appendChild(new Option(p.name, p.id)));
  sel.appendChild(g1);
  if (mine.length) {
    const g2 = document.createElement('optgroup');
    g2.label = 'Your presets';
    mine.forEach((p) => g2.appendChild(new Option(p.name, p.id)));
    sel.appendChild(g2);
  }
  sel.value = state.presets.some((p) => p.id === state.activePresetId) ? state.activePresetId : '';
  for (const opt of sel.options) {
    const p = state.presets.find((x) => x.id === opt.value);
    if (p && p.description) opt.title = p.description;
  }
  renderPresetState();
}

function renderPresetState() {
  els.presetState.hidden = !(state.activePresetId && state.dirty);
}

function applyPreset(id) {
  const preset = state.presets.find((p) => p.id === id);
  state.activePresetId = preset ? id : '';
  state.dirty = false;
  if (preset) {
    form.set(deepMerge(clone(state.defaults), clone(preset.recipe)));
    renderWatermarkPreview();
    toast(`Loaded preset “${preset.name}”.`);
  }
  saveLocal();
  renderPresets();
}

els.presetSelect.addEventListener('change', () => applyPreset(els.presetSelect.value));

// Save-preset dialog
const presetDialog = $('#preset-dialog');
$('#save-preset').addEventListener('click', () => {
  const active = state.presets.find((p) => p.id === state.activePresetId && !p.builtIn);
  $('#preset-name').value = active ? active.name : '';
  $('#preset-delete').hidden = !active;
  $('#preset-error').hidden = true;
  updateOverwriteNotice();
  presetDialog.showModal();
  $('#preset-name').focus();
});
function updateOverwriteNotice() {
  const name = $('#preset-name').value.trim().toLowerCase();
  const match = state.presets.find((p) => !p.builtIn && p.name.toLowerCase() === name);
  const note = $('#preset-overwrite');
  note.hidden = !match;
  if (match) note.textContent = `Replaces your saved preset “${match.name}”.`;
  $('#preset-confirm').textContent = match ? 'Replace preset' : 'Save preset';
}
$('#preset-name').addEventListener('input', updateOverwriteNotice);
$('#preset-cancel').addEventListener('click', () => presetDialog.close());
$('#preset-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#preset-name').value.trim();
  try {
    const res = await api.savePreset(name, form.get());
    state.presets = res.presets;
    state.activePresetId = res.preset.id;
    state.dirty = false;
    saveLocal();
    renderPresets();
    presetDialog.close();
    toast(res.replaced ? `Replaced preset “${res.preset.name}”.` : `Saved preset “${res.preset.name}”.`);
  } catch (err) {
    const box = $('#preset-error');
    box.hidden = false;
    box.textContent = err.message;
  }
});
$('#preset-delete').addEventListener('click', async () => {
  const active = state.presets.find((p) => p.id === state.activePresetId && !p.builtIn);
  if (!active) return;
  try {
    const res = await api.deletePreset(active.id);
    state.presets = res.presets;
    state.activePresetId = '';
    state.dirty = false;
    saveLocal();
    renderPresets();
    presetDialog.close();
    toast(`Deleted preset “${active.name}”. Your current settings are unchanged.`);
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ---------- watermark image ----------
const wmInput = $('#wm-input');
$('#wm-choose').addEventListener('click', () => wmInput.click());
wmInput.addEventListener('change', async () => {
  const file = wmInput.files[0];
  wmInput.value = '';
  if (!file) return;
  const btn = $('#wm-choose');
  btn.disabled = true;
  btn.textContent = 'Adding…';
  try {
    const xhrRes = await uploadOne(file, '/api/watermarks', 'file');
    if (xhrRes.error || !xhrRes.id) throw new Error(xhrRes.error || (xhrRes.rejected && xhrRes.rejected[0] && xhrRes.rejected[0].reason) || 'That image could not be used.');
    const r = form.get();
    r.watermark.imageId = xhrRes.id;
    r.watermark.type = 'image';
    form.set(r);
    state.dirty = !!state.activePresetId;
    saveLocal();
    renderPresetState();
    renderWatermarkPreview();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Choose image';
  }
});

function renderWatermarkPreview() {
  const box = $('#wm-preview');
  const id = form.get().watermark.imageId;
  box.innerHTML = '';
  if (!id) {
    box.innerHTML = '<span>No image chosen</span>';
    return;
  }
  const img = new Image();
  img.alt = 'Watermark image';
  img.src = `/api/watermarks/${id}`;
  img.onerror = () => { box.innerHTML = '<span>Image missing. Choose it again.</span>'; };
  box.appendChild(img);
}

// ---------- the table of frames ----------
const frameEls = new Map();
const removeIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

function frameFor(file) {
  let li = frameEls.get(file.id);
  if (li) return li;
  li = document.createElement('li');
  li.className = 'frame';
  li.dataset.id = file.id;
  li.innerHTML = `
    <button type="button" class="frame-open"><span class="frame-window"><img alt="" loading="lazy" decoding="async"></span></button>
    <div class="frame-edge"><span class="frame-no"></span><span class="frame-name"></span><span class="frame-dims"></span></div>
    <div class="frame-result"></div>
    <button type="button" class="frame-remove">${removeIcon}</button>`;
  const img = li.querySelector('img');
  img.addEventListener('error', () => {
    const note = document.createElement('span');
    note.className = 'frame-nopreview';
    note.textContent = 'No preview. The file may be damaged.';
    img.replaceWith(note);
  }, { once: true });
  img.src = `/api/files/${file.id}/thumb`;
  li.querySelector('.frame-name').textContent = file.name;
  li.querySelector('.frame-name').title = file.name;
  li.querySelector('.frame-dims').textContent = `${file.width}×${file.height}`;
  li.querySelector('.frame-open').setAttribute('aria-label', `Compare ${file.name}`);
  li.querySelector('.frame-remove').setAttribute('aria-label', `Remove ${file.name} from the table`);
  frameEls.set(file.id, li);
  return li;
}

function renderFrameResult(fileId) {
  const li = frameEls.get(fileId);
  const file = state.byId.get(fileId);
  if (!li || !file) return;
  const item = state.job && state.job.items.get(fileId);
  const res = li.querySelector('.frame-result');
  res.textContent = '';
  if (!item) {
    li.dataset.state = 'idle';
    res.textContent = `${FORMAT_LABEL[file.format] || file.format}, ${formatBytes(file.size)}`;
    return;
  }
  li.dataset.state = item.status;
  if (item.status === 'done') {
    const left = document.createElement('span');
    left.textContent = `${formatBytes(file.size)} → ${formatBytes(item.size)}`;
    const b = document.createElement('b');
    b.textContent = formatChange(file.size, item.size);
    if (changePct(file.size, item.size) > 0) b.className = 'grew';
    res.append(left, b);
    li.querySelector('.frame-dims').textContent = `${item.width}×${item.height}`;
  } else if (item.status === 'failed') {
    res.textContent = `Failed: ${item.error}`;
    res.title = item.error;
  } else if (item.status === 'processing') {
    res.textContent = 'Processing…';
  } else if (item.status === 'cancelled') {
    res.textContent = 'Cancelled';
  } else {
    res.textContent = 'Waiting';
  }
  if (item.status !== 'done') li.querySelector('.frame-dims').textContent = `${file.width}×${file.height}`;
}

function renumber() {
  const total = state.files.length;
  state.files.forEach((f, i) => {
    const li = frameEls.get(f.id);
    if (li) li.querySelector('.frame-no').textContent = padNumber(i + 1, total);
  });
}

function renderTable() {
  const frag = document.createDocumentFragment();
  for (const f of state.files) frag.appendChild(frameFor(f));
  els.sheet.replaceChildren(frag);
  renumber();
  state.files.forEach((f) => renderFrameResult(f.id));
  els.empty.hidden = state.files.length > 0;
  $('#clear-table').disabled = !state.files.length;
}

// Files stay in the order they were chosen (sorted by name per batch), whatever order
// their uploads finish in, so frame numbers and the {n} counter are predictable.
function addFilesToState(list) {
  const added = [];
  for (const f of list) {
    if (state.byId.has(f.id)) continue;
    let i = state.files.length;
    while (i > 0 && state.files[i - 1].order > f.order) i -= 1;
    state.files.splice(i, 0, f);
    state.byId.set(f.id, f);
    added.push(f);
  }
  if (!added.length) return;
  for (const f of added) {
    const li = frameFor(f);
    const next = state.files[state.files.indexOf(f) + 1];
    const before = next ? frameEls.get(next.id) : null;
    els.sheet.insertBefore(li, before && before.parentNode === els.sheet ? before : null);
    renderFrameResult(f.id);
  }
  renumber();
  els.empty.hidden = true;
  $('#clear-table').disabled = false;
  scheduleUI();
}

els.sheet.addEventListener('click', async (e) => {
  const li = e.target.closest('.frame');
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest('.frame-remove')) {
    try {
      await api.removeFile(id);
    } catch (err) {
      if (err.status !== 404) {
        toast(err.message, 'error');
        return;
      }
    }
    state.files = state.files.filter((f) => f.id !== id);
    state.byId.delete(id);
    frameEls.get(id)?.remove();
    frameEls.delete(id);
    renumber();
    els.empty.hidden = state.files.length > 0;
    $('#clear-table').disabled = !state.files.length;
    scheduleUI();
    return;
  }
  if (e.target.closest('.frame-open')) loupe.open(id);
});

$('#clear-table').addEventListener('click', async () => {
  if (!state.files.length) return;
  const n = state.files.length;
  if (!window.confirm(`Remove all ${n} images from the table?\n\nYour original files are not touched, and processed images stay in the output folder.`)) return;
  try {
    await api.clearFiles();
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  state.files = [];
  state.byId.clear();
  frameEls.clear();
  loupe.forgetTrials();
  renderTable();
  scheduleUI();
});

// ---------- adding images ----------
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }); // IMG_2 before IMG_10
let nextSeq = 0;
const isHidden = (name) => name.startsWith('.') || name === 'Thumbs.db' || name === 'desktop.ini';

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i).toLowerCase() : '';
}

function queueFiles(fileList, { fromFolder = false } = {}) {
  const cfg = state.config;
  const accepted = [];
  for (const file of fileList) {
    if (fromFolder && isHidden(file.name)) continue; // .DS_Store and friends
    const ext = extOf(file.name);
    if (ext === '.heic' || ext === '.heif') {
      state.rejected.push({ name: file.name, reason: 'HEIC photos are not supported by the bundled image engine. Export them as JPG first.' });
    } else if (!cfg.inputExtensions.includes(ext)) {
      state.rejected.push({ name: file.name, reason: `${ext ? ext.slice(1).toUpperCase() : 'This'} files are not supported. Use JPG, PNG, WebP, AVIF, GIF, TIFF or SVG.` });
    } else if (file.size > cfg.maxFileMB * 1024 * 1024) {
      state.rejected.push({ name: file.name, reason: `${formatBytes(file.size)} is over the ${cfg.maxFileMB} MB limit per image.` });
    } else if (file.size === 0) {
      state.rejected.push({ name: file.name, reason: 'The file is empty.' });
    } else accepted.push(file);
  }
  const room = cfg.maxFiles - state.files.length - state.uploads.queue.length - state.uploads.active;
  if (accepted.length > room) {
    for (const f of accepted.splice(Math.max(0, room))) state.rejected.push({ name: f.name, reason: `The table holds up to ${cfg.maxFiles} images.` });
  }
  const u = state.uploads;
  if (u.active === 0 && u.queue.length === 0) {
    u.total = 0; u.done = 0; u.bytesTotal = 0; u.bytesDone = 0;
  }
  accepted.sort((a, b) => nameCollator.compare(a.name, b.name));
  for (const f of accepted) {
    u.queue.push({ file: f, attempts: 0, seq: nextSeq++ });
    u.total += 1;
    u.bytesTotal += f.size;
  }
  renderSkipped();
  pumpUploads();
  scheduleUI();
}

function pumpUploads() {
  const u = state.uploads;
  while (u.active < UPLOAD_CONCURRENCY && u.queue.length) {
    const task = u.queue.shift();
    u.active += 1;
    runUpload(task).finally(() => {
      u.active -= 1;
      pumpUploads();
      scheduleUI();
      if (u.active === 0 && u.queue.length === 0) uploadsFinished();
    });
  }
}

async function runUpload(task) {
  const u = state.uploads;
  const key = task;
  u.inflight.set(key, 0);
  try {
    const res = await uploadOne(task.file, `/api/files?seq=${task.seq}`, 'files', (loaded) => {
      u.inflight.set(key, loaded);
      scheduleUI();
    });
    if (res.accepted && res.accepted.length) addFilesToState(res.accepted);
    if (res.rejected && res.rejected.length) {
      state.rejected.push(...res.rejected);
      renderSkipped();
    }
    u.done += 1;
    u.bytesDone += task.file.size;
  } catch (err) {
    if (err.retryable && task.attempts < 2) {
      task.attempts += 1;
      await new Promise((r) => setTimeout(r, 600 * task.attempts));
      u.queue.unshift(task);
    } else {
      state.rejected.push({ name: task.file.name, reason: err.message });
      u.done += 1;
      u.bytesDone += task.file.size;
      renderSkipped();
    }
  } finally {
    u.inflight.delete(key);
  }
}

let lastRejectedCount = 0;
function uploadsFinished() {
  form.refresh(); // quality controls depend on the formats on the table
  const newlyRejected = state.rejected.length - lastRejectedCount;
  lastRejectedCount = state.rejected.length;
  if (newlyRejected > 0) toast(`${newlyRejected} file${newlyRejected === 1 ? ' was' : 's were'} skipped. Select “Skipped” for the reasons.`, 'error');
}

// Walks dropped folders (Chrome, Edge, Firefox and Safari all support entries).
async function filesFromDrop(dt) {
  const items = [...(dt.items || [])];
  const entries = items.map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) return { files: [...dt.files], fromFolder: false };
  const out = [];
  let fromFolder = false;
  const readAll = (reader) => new Promise((resolve) => {
    const all = [];
    const next = () => reader.readEntries((batch) => {
      if (!batch.length) return resolve(all);
      all.push(...batch);
      next();
    }, () => resolve(all));
    next();
  });
  const walk = async (entry) => {
    if (entry.isFile) {
      await new Promise((resolve) => entry.file((f) => { out.push(f); resolve(); }, resolve));
    } else if (entry.isDirectory) {
      fromFolder = true;
      for (const child of await readAll(entry.createReader())) await walk(child);
    }
  };
  for (const entry of entries) await walk(entry);
  return { files: out, fromFolder };
}

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth += 1;
  els.table.dataset.dragging = 'true';
  const n = e.dataTransfer.items ? e.dataTransfer.items.length : 0;
  $('#drop-text').textContent = n > 1 ? `Release to add ${n} items` : 'Release to add images';
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.table.dataset.dragging = 'false';
});
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.table.dataset.dragging = 'false';
  const { files, fromFolder } = await filesFromDrop(e.dataTransfer);
  if (!files.length) return;
  queueFiles(files, { fromFolder });
});

const pickFiles = () => els.fileInput.click();
$('#add-images').addEventListener('click', pickFiles);
$('#empty-add').addEventListener('click', pickFiles);
$('#empty-folder').addEventListener('click', () => els.folderInput.click());
els.fileInput.addEventListener('change', () => {
  queueFiles([...els.fileInput.files]);
  els.fileInput.value = '';
});
els.folderInput.addEventListener('change', () => {
  queueFiles([...els.folderInput.files], { fromFolder: true });
  els.folderInput.value = '';
});
document.addEventListener('paste', (e) => {
  if (e.target.matches('input, textarea')) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) queueFiles(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${Date.now()}-${i + 1}.png`, { type: f.type }))));
});

// Skipped files
const skippedDialog = $('#skipped-dialog');
function renderSkipped() {
  const btn = $('#show-skipped');
  const n = state.rejected.length;
  btn.hidden = !n;
  btn.textContent = `${n} skipped`;
}
$('#show-skipped').addEventListener('click', () => {
  const list = $('#skipped-list');
  list.innerHTML = '';
  for (const r of state.rejected.slice(-500)) {
    const li = document.createElement('li');
    li.innerHTML = '<strong></strong><span></span>';
    li.firstChild.textContent = r.name;
    li.lastChild.textContent = r.reason;
    list.appendChild(li);
  }
  skippedDialog.showModal();
});
$('#skipped-close').addEventListener('click', () => skippedDialog.close());
$('#skipped-clear').addEventListener('click', () => {
  state.rejected = [];
  lastRejectedCount = 0;
  renderSkipped();
  skippedDialog.close();
});

// ---------- processing ----------
function jobFromSnapshot(snap) {
  return {
    id: snap.id,
    folder: snap.folder,
    outDir: snap.outDir,
    recipe: snap.recipe,
    items: new Map(snap.items.map((it) => [it.fileId, it])),
    summary: snap.summary,
  };
}

function connectEvents(jobId) {
  if (state.events) state.events.close();
  const es = new EventSource(`/api/jobs/${jobId}/events`);
  state.events = es;
  es.addEventListener('snapshot', (e) => {
    const snap = JSON.parse(e.data);
    state.job = jobFromSnapshot(snap);
    state.files.forEach((f) => renderFrameResult(f.id));
    scheduleUI();
  });
  es.addEventListener('item', (e) => {
    const { item, summary } = JSON.parse(e.data);
    if (!state.job || state.job.id !== jobId) return;
    state.job.items.set(item.fileId, item);
    state.job.summary = summary;
    renderFrameResult(item.fileId);
    if (item.status === 'done' || item.status === 'failed') loupe.refreshIfShowing(item.fileId);
    scheduleUI();
  });
  es.addEventListener('end', (e) => {
    const { summary } = JSON.parse(e.data);
    if (state.job && state.job.id === jobId) state.job.summary = summary;
    es.close();
    if (state.events === es) state.events = null;
    scheduleUI();
    const s = summary;
    if (s.failed) toast(`${s.done} processed, ${s.failed} failed. Failed images show the reason on their frame.`, 'error', 7000);
    else if (s.cancelled) toast(`Stopped. ${s.done} processed, ${s.cancelled} cancelled.`);
    else toast(`All ${s.done} images processed. Saved to the output folder.`);
  });
  es.onerror = () => {
    // The browser reconnects on its own; if the server is gone, say so once.
    if (es.readyState === EventSource.CLOSED) toast('Lost contact with Light Table. Reload the page once it is running again.', 'error');
  };
}

els.process.addEventListener('click', async () => {
  if (!state.files.length) return;
  els.process.disabled = true;
  try {
    const recipe = clone(form.get());
    const preset = state.presets.find((p) => p.id === state.activePresetId);
    const label = preset && !state.dirty ? preset.name : '';
    const snap = await api.createJob(state.files.map((f) => f.id), recipe, label);
    state.job = jobFromSnapshot(snap);
    loupe.forgetTrials();
    state.files.forEach((f) => renderFrameResult(f.id));
    connectEvents(snap.id);
  } catch (err) {
    toast(err.message, 'error', 7000);
    if (/watermark/i.test(err.message)) form.openStep('watermark');
    if (/resize/i.test(err.message)) form.openStep('resize');
    if (/crop/i.test(err.message)) form.openStep('crop');
  }
  scheduleUI();
});

$('#cancel-job').addEventListener('click', async () => {
  if (!state.job) return;
  try {
    await api.cancelJob(state.job.id);
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#retry-failed').addEventListener('click', async () => {
  if (!state.job) return;
  try {
    const res = await api.retryJob(state.job.id);
    if (res.retried) connectEvents(state.job.id);
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('#reveal-folder').addEventListener('click', async () => {
  if (!state.job) return;
  try {
    const res = await api.reveal(state.job.id);
    toast(`Output folder: ${res.path}`, 'info', 8000);
  } catch (err) {
    toast(err.message, 'error');
  }
});

// ---------- status strip & rail note ----------
// Coalesces bursts of progress events into one repaint. A timer is used rather than
// requestAnimationFrame, which browsers pause in background tabs during long batches.
let uiQueued = false;
function scheduleUI() {
  if (uiQueued) return;
  uiQueued = true;
  setTimeout(() => {
    uiQueued = false;
    renderUI();
  }, 40);
}

function setMeter(fraction) {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  els.meterFill.style.width = `${pct}%`;
  els.meter.setAttribute('aria-valuenow', String(pct));
}

function renderUI() {
  const u = state.uploads;
  const job = state.job;
  const s = job && job.summary;
  const uploading = u.active > 0 || u.queue.length > 0;
  const running = s && !s.finished;
  const n = state.files.length;
  const totalBytes = state.files.reduce((a, f) => a + f.size, 0);

  let mode = 'idle';
  if (uploading) mode = 'uploading';
  else if (running) mode = 'processing';
  else if (s && s.total) mode = 'done';
  else if (n) mode = 'ready';
  els.strip.dataset.mode = mode;

  if (mode === 'uploading') {
    const inflight = [...u.inflight.values()].reduce((a, b) => a + b, 0);
    setMeter(u.bytesTotal ? (u.bytesDone + inflight) / u.bytesTotal : 0);
    els.status.textContent = `Adding images: ${u.done} of ${u.total} (${formatBytes(u.bytesDone + inflight)} of ${formatBytes(u.bytesTotal)})`;
  } else if (mode === 'processing') {
    setMeter((s.done + s.failed + s.cancelled) / s.total);
    els.status.textContent = `Processing ${Math.min(s.total, s.done + s.failed + s.processing)} of ${s.total}`;
  } else if (mode === 'done') {
    setMeter(1);
    const parts = [`${s.done} of ${s.total} processed`];
    if (s.failed) parts.push(`${s.failed} failed`);
    if (s.cancelled) parts.push(`${s.cancelled} cancelled`);
    els.status.textContent = parts.join(', ');
  } else if (mode === 'ready') {
    setMeter(0);
    els.status.textContent = `${n} image${n === 1 ? '' : 's'} on the table, ${formatBytes(totalBytes)}`;
  } else {
    setMeter(0);
    els.status.textContent = 'No images yet.';
  }

  const showStats = !!(s && (s.done || running));
  els.stats.hidden = !showStats;
  if (showStats) {
    $('#stat-original').textContent = formatBytes(s.originalBytes);
    $('#stat-output').textContent = formatBytes(s.outputBytes);
    const saved = s.originalBytes - s.outputBytes;
    $('#stat-saved').textContent = s.originalBytes
      ? (saved >= 0 ? `${formatBytes(saved)} (${Math.round((saved / s.originalBytes) * 100)}%)` : `Grew ${formatBytes(-saved)}`)
      : '–';
    $('#stat-time').textContent = formatDuration(s.elapsedMs);
  }

  $('#cancel-job').hidden = !running;
  const failed = s ? s.failed : 0;
  $('#retry-failed').hidden = running || !failed;
  $('#retry-failed').textContent = `Retry ${failed} failed`;
  const zip = $('#download-zip');
  zip.hidden = !(s && s.done && !running);
  if (job) zip.href = `/api/jobs/${job.id}/zip`;
  $('#reveal-folder').hidden = !(s && s.done && !running);

  // Process button and the note above it.
  els.process.disabled = !n || uploading || running;
  els.process.textContent = running
    ? `Processing ${Math.min(s.total, s.done + s.failed + s.processing)} of ${s.total}…`
    : n ? `Process ${n} image${n === 1 ? '' : 's'}` : 'Process images';
  if (!n) els.railNote.textContent = 'Add images to start.';
  else if (uploading) els.railNote.textContent = 'Waiting for images to finish adding.';
  else if (job && s && s.done) {
    els.railNote.textContent = `Last batch saved to output/${job.folder}`;
    els.railNote.title = job.outDir;
  } else {
    els.railNote.textContent = 'Results go to a new folder; originals are never changed.';
    els.railNote.title = state.config ? state.config.outputDir : '';
  }
}

// Live-update the elapsed time while a batch runs.
setInterval(() => {
  const s = state.job && state.job.summary;
  if (s && !s.finished) {
    s.elapsedMs += 1000;
    scheduleUI();
  }
}, 1000);

// ---------- loupe ----------
const loupe = createLoupe({
  getFiles: () => state.files,
  getRecipe: () => form.get(),
  getResult: (fileId) => {
    const item = state.job && state.job.items.get(fileId);
    if (!item || item.status !== 'done') return null;
    return { ...item, url: `/api/jobs/${state.job.id}/files/${fileId}`, recipe: state.job.recipe };
  },
});

// Leaving mid-upload would lose the remaining files.
window.addEventListener('beforeunload', (e) => {
  if (state.uploads.active || state.uploads.queue.length) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- start ----------
async function init() {
  let data;
  try {
    data = await api.state();
  } catch (err) {
    els.status.textContent = err.message;
    return;
  }
  state.config = data.config;
  state.defaults = data.defaults;
  state.presets = data.presets;
  $('#empty-copy').textContent = `JPG, PNG, WebP, AVIF, GIF, TIFF or SVG, up to ${data.config.maxFileMB} MB each. Whole folders work too. Nothing leaves this computer.`;

  const local = loadLocal();
  const recipe = deepMerge(clone(data.defaults), local.recipe || {});
  if (local.preset && data.presets.some((p) => p.id === local.preset.id)) {
    state.activePresetId = local.preset.id;
    state.dirty = !!local.preset.dirty;
  }
  form.set(recipe);
  renderWatermarkPreview();
  renderPresets();

  nextSeq = data.files.reduce((m, f) => Math.max(m, f.order + 1), 0);
  addFilesToState(data.files);
  if (data.job) {
    state.job = jobFromSnapshot(data.job);
    state.files.forEach((f) => renderFrameResult(f.id));
    if (!data.job.summary.finished) connectEvents(data.job.id);
  }
  form.refresh();
  renderTable();
  scheduleUI();
}

init();
