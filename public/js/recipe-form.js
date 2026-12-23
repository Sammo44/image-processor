// Binds the settings panel to a recipe object and keeps the panel's
// visibility rules, summaries and name preview in step with it.
import { $, $$, getPath, setPath, FORMAT_LABEL } from './util.js';

const GRID_POSITIONS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'];
const POSITION_LABEL = {
  'top-left': 'top left', top: 'top', 'top-right': 'top right', left: 'left', center: 'centre', right: 'right',
  'bottom-left': 'bottom left', bottom: 'bottom', 'bottom-right': 'bottom right', tile: 'repeated', smart: 'smart',
};
const NULLABLE = new Set(['resize.width', 'resize.height']);
const FIT_LABEL = { inside: 'fit inside', cover: 'fill and crop', contain: 'padded', fill: 'stretched' };

export function createRecipeForm({ form, getFiles, onChange }) {
  let recipe = null;

  // Build the 3x3 position pickers.
  for (const grid of $$('[data-grid]', form)) {
    const name = grid.dataset.grid;
    grid.innerHTML = GRID_POSITIONS.map((p) => `<label title="${POSITION_LABEL[p]}"><input type="radio" name="${name}" value="${p}" aria-label="${POSITION_LABEL[p]}"><span></span></label>`).join('');
  }

  const fields = () => $$('[name]', form).filter((el) => el.name.includes('.'));

  function readField(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'radio') return el.value;
    if (el.type === 'number' || el.type === 'range') {
      if (el.value === '') return NULLABLE.has(el.name) ? null : undefined;
      const n = Number(el.value);
      return Number.isFinite(n) ? n : undefined;
    }
    return el.value;
  }

  function writeFields() {
    for (const el of fields()) {
      const v = getPath(recipe, el.name);
      if (el.type === 'checkbox') el.checked = !!v;
      else if (el.type === 'radio') el.checked = String(v) === el.value;
      else if (document.activeElement !== el || el.type === 'range') el.value = v == null ? '' : String(v);
    }
  }

  function evalRule(rule) {
    const neg = rule.includes('!=');
    const [path, value] = rule.split(neg ? '!=' : '=');
    const actual = String(getPath(recipe, path));
    return neg ? actual !== value : actual === value;
  }

  function batchFormats() {
    return new Set(getFiles().map((f) => f.format));
  }

  function refresh() {
    for (const el of $$('[data-show]', form)) el.hidden = !evalRule(el.dataset.show);

    // Quality controls only for the formats this batch will actually produce.
    const fmt = recipe.output.format;
    const present = batchFormats();
    const producing = new Set();
    if (fmt === 'original') {
      if (!present.size) ['jpeg', 'png', 'webp', 'avif'].forEach((f) => producing.add(f));
      for (const f of present) producing.add(f === 'svg' ? 'png' : f);
    } else producing.add(fmt);
    for (const el of $$('[data-quality]', form)) el.hidden = !producing.has(el.dataset.quality);
    $('[data-lossless]', form).hidden = !(producing.has('webp') || producing.has('avif'));
    $('[data-jpeg-bg]', form).hidden = fmt !== 'jpeg';

    for (const out of $$('output[data-out]', form)) {
      const v = getPath(recipe, out.dataset.out);
      out.textContent = `${v}${out.dataset.suffix || ''}`;
    }

    for (const step of $$('.step', form)) {
      const key = step.dataset.step;
      const toggle = getPath(recipe, `${key}.enabled`);
      step.dataset.on = String(toggle === undefined ? true : !!toggle);
      const summary = $(`[data-summary="${key}"]`, step);
      if (summary) summary.textContent = summarize(key);
    }

    for (const chip of $$('#ratio-chips button', form)) {
      const [w, h] = chip.dataset.ratio.split(':').map(Number);
      chip.setAttribute('aria-pressed', String(recipe.crop.ratioW === w && recipe.crop.ratioH === h));
    }

    renderGpsNotice();
    renderNamePreview();
  }

  function summarize(key) {
    const r = recipe;
    switch (key) {
      case 'crop': {
        if (!r.crop.enabled) return 'Off';
        if (r.crop.mode === 'trim') return 'Trim borders';
        if (r.crop.mode === 'region') {
          const u = r.crop.region.unit === '%' ? '%' : ' px';
          return `Area ${r.crop.region.width}${u} × ${r.crop.region.height}${u}`;
        }
        return `${r.crop.ratioW}:${r.crop.ratioH}, ${POSITION_LABEL[r.crop.anchor]}`;
      }
      case 'resize': {
        if (!r.resize.enabled) return 'Off';
        if (r.resize.mode === 'percent') return `${r.resize.percent}%`;
        const w = r.resize.width || 'auto';
        const h = r.resize.height || 'auto';
        return r.resize.width && r.resize.height ? `${w} × ${h}, ${FIT_LABEL[r.resize.fit]}` : `${w} × ${h}`;
      }
      case 'watermark': {
        if (!r.watermark.enabled) return 'Off';
        const what = r.watermark.type === 'text' ? `“${r.watermark.text}”` : 'Image';
        return `${what}, ${POSITION_LABEL[r.watermark.position]}`;
      }
      case 'output': {
        const f = r.output.format;
        if (f === 'original') return 'Keep format';
        if (f === 'png') return r.output.pngPalette ? `PNG ${r.output.quality.png}, fewer colours` : 'PNG lossless';
        if ((f === 'webp' || f === 'avif') && r.output.lossless) return `${FORMAT_LABEL[f]} lossless`;
        return `${FORMAT_LABEL[f]} ${r.output.quality[f]}`;
      }
      case 'metadata':
        return { strip: 'Remove all', icc: 'Keep colour profile', keep: 'Keep all' }[r.metadata.mode];
      case 'rename':
        return r.rename.pattern;
      default:
        return '';
    }
  }

  function renderGpsNotice() {
    const files = getFiles();
    const withGps = files.filter((f) => f.metadata && f.metadata.details && f.metadata.details.gps).length;
    const el = $('#gps-notice');
    if (!withGps) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const n = `${withGps} of ${files.length} image${files.length === 1 ? '' : 's'}`;
    el.textContent = recipe.metadata.mode === 'keep'
      ? `${n} on the table record where they were taken. “Keep everything” leaves that location in the files.`
      : `${n} on the table record where they were taken. That location will be removed.`;
  }

  function renderNamePreview() {
    const R = window.RenameRules;
    const files = getFiles();
    const warn = $('#token-warning');
    const unknown = R.unknownTokens(recipe.rename.pattern);
    warn.hidden = !unknown.length;
    if (unknown.length) warn.textContent = `Not a recognised token, kept as typed: ${unknown.join(', ')}`;
    const list = $('#name-preview');
    const sample = files.length ? files.slice(0, 3) : [{ name: 'IMG_2041.jpg', format: 'jpeg' }];
    list.innerHTML = '';
    sample.forEach((f, index) => {
      const fmt = recipe.output.format === 'original' ? (f.format === 'svg' ? 'png' : f.format) : recipe.output.format;
      const ext = { jpeg: 'jpg', tiff: 'tif' }[fmt] || fmt;
      const name = `${R.render(recipe.rename, { originalName: f.name, index, width: null, height: null, ext })}.${ext}`;
      const li = document.createElement('li');
      li.innerHTML = '<span></span><span aria-hidden="true">→</span><span></span>';
      li.children[0].textContent = f.name;
      li.children[0].title = f.name;
      li.children[2].textContent = name;
      li.children[2].title = name;
      list.appendChild(li);
    });
    if (/\{[wh]\}/i.test(recipe.rename.pattern)) {
      const li = document.createElement('li');
      li.innerHTML = '<span class="hint">W and H become each image’s final size.</span>';
      list.appendChild(li);
    }
  }

  function handleInput(e) {
    const el = e.target;
    if (!el.name || !el.name.includes('.')) return;
    if (el.type === 'radio' && !el.checked) return;
    const v = readField(el);
    if (v === undefined) return; // half-typed number: wait for a valid value
    setPath(recipe, el.name, v);
    refresh();
    onChange(recipe);
  }

  form.addEventListener('input', handleInput);
  form.addEventListener('change', (e) => {
    // Normalise empty or out-of-range numbers once the person leaves the field.
    const el = e.target;
    if (el.type === 'number' && el.value === '' && !NULLABLE.has(el.name)) writeFields();
  });
  form.addEventListener('submit', (e) => e.preventDefault());

  // Expand / collapse steps.
  for (const btn of $$('.step-toggle', form)) {
    btn.addEventListener('click', () => {
      const open = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(open));
      document.getElementById(btn.getAttribute('aria-controls')).hidden = !open;
    });
  }
  // Turning a step on opens it, so its settings are visible.
  for (const sw of $$('.switch input', form)) {
    sw.addEventListener('change', () => {
      if (!sw.checked) return;
      const btn = $('.step-toggle', sw.closest('.step'));
      if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    });
  }

  $('#ratio-chips', form).addEventListener('click', (e) => {
    const chip = e.target.closest('[data-ratio]');
    if (!chip) return;
    const [w, h] = chip.dataset.ratio.split(':').map(Number);
    recipe.crop.ratioW = w;
    recipe.crop.ratioH = h;
    writeFields();
    refresh();
    onChange(recipe);
  });

  $('.tokens', form).addEventListener('click', (e) => {
    const btn = e.target.closest('[data-token]');
    if (!btn) return;
    const input = form.elements['rename.pattern'];
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.value = input.value.slice(0, start) + btn.dataset.token + input.value.slice(end);
    input.focus();
    const caret = start + btn.dataset.token.length;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  return {
    set(next) {
      recipe = next;
      writeFields();
      refresh();
    },
    get: () => recipe,
    refresh,
    openStep(key) {
      const btn = $(`.step[data-step="${key}"] .step-toggle`, form);
      if (btn && btn.getAttribute('aria-expanded') !== 'true') btn.click();
    },
  };
}
