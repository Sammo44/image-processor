'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { normalizeRecipe, defaultRecipe } = require('./recipe');

function builtIn(id, name, description, patch) {
  const base = defaultRecipe();
  const recipe = normalizeRecipe({ ...base, ...patch, output: { ...base.output, ...(patch.output || {}) } });
  return { id, name, description, builtIn: true, recipe };
}

const BUILT_INS = [
  builtIn('builtin-web', 'Web large', 'Fit inside 2000 px, WebP 80, metadata removed', {
    resize: { enabled: true, mode: 'dimensions', width: 2000, height: 2000, fit: 'inside' },
    output: { format: 'webp' },
  }),
  builtIn('builtin-square', 'Square 1080', 'Smart crop to 1:1, 1080 px, JPG 82', {
    crop: { enabled: true, mode: 'aspect', ratioW: 1, ratioH: 1, anchor: 'smart' },
    resize: { enabled: true, mode: 'dimensions', width: 1080, height: null, fit: 'inside' },
    output: { format: 'jpeg', quality: { jpeg: 82, webp: 80, avif: 55, png: 80 } },
  }),
  builtIn('builtin-thumbs', 'Thumbnails', '400 px wide, WebP 70, named thumb-001…', {
    resize: { enabled: true, mode: 'dimensions', width: 400, height: null, fit: 'inside' },
    output: { format: 'webp', quality: { jpeg: 75, webp: 70, avif: 50, png: 80 } },
    rename: { pattern: 'thumb-{n}', start: 1, padding: 3, case: 'lower', spaces: '-' },
  }),
  builtIn('builtin-avif', 'Smallest files', 'Same size, AVIF 50, slower encode', {
    output: { format: 'avif', quality: { jpeg: 80, webp: 80, avif: 50, png: 80 }, effort: 'small' },
  }),
];

class PresetStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'presets.json');
    this.user = [];
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.user = (Array.isArray(raw) ? raw : [])
        .filter((p) => p && typeof p.name === 'string')
        .map((p) => {
          try {
            return { id: String(p.id), name: p.name.slice(0, 60), builtIn: false, updatedAt: p.updatedAt, recipe: normalizeRecipe(p.recipe) };
          } catch {
            return null; // skip a preset that no longer validates instead of failing to start
          }
        })
        .filter(Boolean);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`Could not read presets (${err.message}). Starting with built-in presets only.`);
      this.user = [];
    }
  }

  list() {
    return [...BUILT_INS, ...this.user];
  }

  async save(name, recipe) {
    const clean = String(name || '').trim().slice(0, 60);
    if (!clean) {
      const err = new Error('Give the preset a name.');
      err.status = 400;
      throw err;
    }
    if (BUILT_INS.some((p) => p.name.toLowerCase() === clean.toLowerCase())) {
      const err = new Error(`"${clean}" is a built-in preset name. Choose another name.`);
      err.status = 400;
      throw err;
    }
    const normalized = normalizeRecipe(recipe);
    const existing = this.user.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    const preset = existing || { id: crypto.randomUUID(), name: clean, builtIn: false };
    preset.name = clean;
    preset.recipe = normalized;
    preset.updatedAt = new Date().toISOString();
    if (!existing) this.user.push(preset);
    await this.persist();
    return { preset, replaced: !!existing };
  }

  async remove(id) {
    if (BUILT_INS.some((p) => p.id === id)) {
      const err = new Error('Built-in presets cannot be deleted.');
      err.status = 400;
      throw err;
    }
    const before = this.user.length;
    this.user = this.user.filter((p) => p.id !== id);
    if (this.user.length === before) {
      const err = new Error('Preset not found.');
      err.status = 404;
      throw err;
    }
    await this.persist();
  }

  async persist() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.user, null, 2));
    await fs.rename(tmp, this.file); // atomic replace so a crash never leaves half a file
  }
}

module.exports = { PresetStore, BUILT_INS };
