// The loupe: before/after comparison for one image, with sizes and metadata.
import { $, formatBytes, formatChange, changePct, formatDuration, FORMAT_LABEL, padNumber, formatExifDate, toast } from './util.js';
import { api } from './api.js';

export function createLoupe({ getFiles, getResult, getRecipe }) {
  const dialog = $('#loupe');
  const compare = $('#compare');
  const stage = $('#loupe-stage');
  const before = $('#img-before');
  const after = $('#img-after');
  const handle = $('#compare-handle');
  const trialBtn = $('#loupe-trial');
  const download = $('#loupe-download');
  const trials = new Map(); // fileId -> trial result (not saved)
  let currentId = null;
  let preferTrial = null; // fileId whose fresh preview should be shown over its saved result
  let split = 50;
  let token = 0;

  function setSplit(pct) {
    split = Math.min(100, Math.max(0, pct));
    compare.style.setProperty('--split', `${split}%`);
    handle.setAttribute('aria-valuenow', String(Math.round(split)));
  }

  function view() {
    return dialog.querySelector('input[name="loupe-view"]:checked').value;
  }

  function zoom() {
    return dialog.querySelector('input[name="loupe-zoom"]:checked').value;
  }

  function applyView() {
    compare.dataset.view = view();
    compare.dataset.zoom = zoom();
    stage.dataset.zoom = zoom();
  }

  function sameShape() {
    if (!before.naturalWidth || !after.naturalWidth) return true;
    const a = before.naturalWidth / before.naturalHeight;
    const b = after.naturalWidth / after.naturalHeight;
    return Math.abs(a - b) / a < 0.01;
  }

  // A cropped result cannot be laid over the original, so it is shown side by side.
  function fitViewToShapes() {
    const splitRadio = dialog.querySelector('input[name="loupe-view"][value="split"]');
    const ok = sameShape();
    splitRadio.disabled = !ok;
    splitRadio.closest('label').title = ok ? '' : 'The crop changed the shape, so the images are shown side by side.';
    if (!ok && view() === 'split') dialog.querySelector('input[name="loupe-view"][value="side"]').checked = true;
    if (after.naturalWidth) {
      compare.style.setProperty('--nat-w', `${after.naturalWidth}px`);
      compare.style.setProperty('--nat-h', `${after.naturalHeight}px`);
    }
    applyView();
  }

  function facts(el, rows, head) {
    el.innerHTML = '';
    const h = document.createElement('div');
    h.className = 'facts-head';
    h.textContent = head;
    el.appendChild(h);
    for (const [k, v, cls] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dd.title = v;
      if (cls) dd.className = cls;
      el.append(dt, dd);
    }
  }

  function render() {
    const files = getFiles();
    const index = files.findIndex((f) => f.id === currentId);
    const file = files[index];
    if (!file) {
      close();
      return;
    }
    const my = ++token;
    const saved = getResult(file.id);
    const trial = trials.get(file.id);
    const useTrial = !!trial && (!saved || preferTrial === file.id);
    const job = useTrial ? null : saved;
    const result = useTrial ? trial : saved;

    const title = $('#loupe-title');
    title.innerHTML = '<span class="frame-no"></span><span class="loupe-name"></span>';
    title.firstChild.textContent = padNumber(index + 1, files.length);
    title.lastChild.textContent = file.name;
    $('#loupe-prev').disabled = index <= 0;
    $('#loupe-next').disabled = index >= files.length - 1;

    compare.dataset.pending = String(!result);
    $('#loupe-empty').hidden = !!result;
    before.src = `/api/files/${file.id}/original`;
    after.removeAttribute('src');
    $('#after-caption').textContent = job ? 'Processed' : 'Preview, not saved';
    if (result) {
      after.src = job ? job.url : trial.url;
    }
    const waitFor = (img) => (img.complete && img.naturalWidth ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; }));
    Promise.all([waitFor(before), result ? waitFor(after) : Promise.resolve()]).then(() => {
      if (my === token) fitViewToShapes();
    });

    const meta = file.metadata || {};
    const d = meta.details || {};
    const rowsBefore = [
      ['Format', FORMAT_LABEL[file.format] || file.format],
      ['Size', `${file.width} × ${file.height}`],
      ['File', formatBytes(file.size)],
    ];
    if (d.camera) rowsBefore.push(['Camera', d.camera]);
    if (d.taken) rowsBefore.push(['Taken', formatExifDate(d.taken)]);
    if (d.gps) rowsBefore.push(['Location', `${d.gps.lat}, ${d.gps.lon}`, 'warn']);
    rowsBefore.push(['Colour profile', meta.icc ? 'Embedded' : 'None']);
    if (!d.camera && !d.gps && !meta.exif) rowsBefore.push(['Metadata', meta.xmp || meta.iptc ? 'Some' : 'None found']);
    facts($('#facts-before'), rowsBefore, 'Original');

    const deltaEl = $('#delta');
    if (result) {
      const mode = (job ? job.recipe : trial.recipe).metadata.mode;
      facts($('#facts-after'), [
        ['Name', result.outputName],
        ['Format', FORMAT_LABEL[result.format] || result.format],
        ['Size', `${result.width} × ${result.height}`],
        ['File', formatBytes(result.size)],
        ['Metadata', { strip: 'Removed', icc: 'Colour profile only', keep: 'Kept' }[mode]],
        ['Took', formatDuration(result.ms)],
      ], job ? 'Processed' : 'Preview');
      const pct = changePct(file.size, result.size);
      const diff = file.size - result.size;
      deltaEl.innerHTML = '<strong></strong><span></span>';
      deltaEl.firstChild.textContent = formatChange(file.size, result.size);
      deltaEl.firstChild.classList.toggle('grew', pct > 0);
      deltaEl.lastChild.textContent = diff >= 0 ? `${formatBytes(diff)} smaller` : `${formatBytes(-diff)} larger`;
    } else {
      facts($('#facts-after'), [['Status', 'Not processed yet']], 'Processed');
      deltaEl.innerHTML = '';
    }

    download.hidden = !job;
    if (job) download.href = `${job.url}?download=1`;
  }

  async function runTrial() {
    if (!currentId) return;
    const id = currentId;
    trialBtn.disabled = true;
    trialBtn.textContent = 'Previewing…';
    try {
      const recipe = JSON.parse(JSON.stringify(getRecipe()));
      const t = await api.trial(id, recipe);
      trials.set(id, { ...t, recipe });
      preferTrial = id; // show the preview even if this image was processed before
      if (currentId === id) render();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      trialBtn.disabled = false;
      trialBtn.textContent = 'Preview current settings';
    }
  }

  function open(fileId) {
    currentId = fileId;
    preferTrial = null;
    setSplit(50);
    if (!dialog.open) dialog.showModal();
    render();
  }

  function close() {
    if (dialog.open) dialog.close();
    currentId = null;
  }

  function step(delta) {
    const files = getFiles();
    const i = files.findIndex((f) => f.id === currentId) + delta;
    if (i >= 0 && i < files.length) {
      currentId = files[i].id;
      preferTrial = null;
      render();
    }
  }

  // Dragging anywhere on the image moves the divider.
  let dragging = false;
  const moveTo = (clientX) => {
    const rect = compare.getBoundingClientRect();
    setSplit(((clientX - rect.left) / rect.width) * 100);
  };
  compare.addEventListener('pointerdown', (e) => {
    if (compare.dataset.view !== 'split' || compare.dataset.pending === 'true') return;
    e.preventDefault(); // stop the browser starting a native image drag
    dragging = true;
    compare.setPointerCapture(e.pointerId);
    moveTo(e.clientX);
  });
  compare.addEventListener('pointermove', (e) => dragging && moveTo(e.clientX));
  compare.addEventListener('pointerup', () => { dragging = false; });
  compare.addEventListener('pointercancel', () => { dragging = false; });
  handle.addEventListener('keydown', (e) => {
    const deltas = { ArrowLeft: -2, ArrowRight: 2, PageDown: -10, PageUp: 10 };
    if (e.key in deltas) setSplit(split + deltas[e.key]);
    else if (e.key === 'Home') setSplit(0);
    else if (e.key === 'End') setSplit(100);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  dialog.addEventListener('change', (e) => {
    if (e.target.name === 'loupe-view' || e.target.name === 'loupe-zoom') applyView();
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  });
  dialog.addEventListener('close', () => { currentId = null; });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  $('#loupe-close').addEventListener('click', close);
  $('#loupe-prev').addEventListener('click', () => step(-1));
  $('#loupe-next').addEventListener('click', () => step(1));
  trialBtn.addEventListener('click', runTrial);

  return {
    open,
    close,
    refreshIfShowing(fileId) {
      if (!dialog.open || (fileId && fileId !== currentId)) return;
      preferTrial = null; // a newly saved result takes over from an older preview
      render();
    },
    isOpen: () => dialog.open,
    currentId: () => currentId,
    forgetTrials: () => trials.clear(),
  };
}
