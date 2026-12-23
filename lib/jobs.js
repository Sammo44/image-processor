'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const processor = require('./processor');
const rename = require('./rename');
const { friendlyError } = require('./errors');

const pad2 = (n) => String(n).padStart(2, '0');

function folderStamp(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

class JobManager {
  constructor({ store, outputDir, watermarkDir, concurrency }) {
    this.store = store;
    this.outputDir = outputDir;
    this.watermarkDir = watermarkDir;
    this.concurrency = concurrency;
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
    this.latestId = null;
  }

  async create(fileIds, recipe, label) {
    const files = [...new Set(fileIds)].map((id) => this.store.get(id)).filter(Boolean);
    if (!files.length) {
      const err = new Error('Add some images before processing.');
      err.status = 400;
      throw err;
    }
    const now = new Date();
    let folder = folderStamp(now) + (label ? `_${slug(label)}` : '');
    let outDir = path.join(this.outputDir, folder);
    await fs.mkdir(this.outputDir, { recursive: true }); // recreate it if someone deleted it while the app runs
    for (let i = 2; ; i += 1) {
      try {
        await fs.mkdir(outDir, { recursive: false });
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        folder = `${folderStamp(now)}${label ? `_${slug(label)}` : ''}-${i}`;
        outDir = path.join(this.outputDir, folder);
      }
    }

    const job = {
      id: crypto.randomUUID(),
      createdAt: now.toISOString(),
      now,
      recipe,
      folder,
      outDir,
      names: rename.createNameRegistry(),
      items: new Map(),
      order: [],
      subscribers: new Set(),
      cancelled: false,
      startedAt: Date.now(),
      finishedAt: null,
    };
    files.forEach((f, index) => {
      job.order.push(f.id);
      job.items.set(f.id, { fileId: f.id, index, name: f.name, originalSize: f.size, status: 'queued' });
    });
    this.jobs.set(job.id, job);
    this.latestId = job.id;
    this.prune();
    for (const id of job.order) this.queue.push({ job, fileId: id });
    this.pump();
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  latest() {
    return this.latestId ? this.get(this.latestId) : null;
  }

  // Keep memory bounded: only the 20 most recent jobs stay addressable.
  prune() {
    const ids = [...this.jobs.keys()];
    for (const id of ids.slice(0, Math.max(0, ids.length - 20))) {
      const job = this.jobs.get(id);
      if (job && !job.finishedAt) continue;
      this.jobs.delete(id);
    }
  }

  retry(job, fileIds) {
    const targets = (fileIds && fileIds.length ? fileIds : job.order)
      .map((id) => job.items.get(id))
      .filter((it) => it && (it.status === 'failed' || it.status === 'cancelled'));
    if (!targets.length) return 0;
    job.cancelled = false;
    job.finishedAt = null;
    for (const it of targets) {
      Object.assign(it, { status: 'queued', error: undefined, errorDetail: undefined });
      this.queue.push({ job, fileId: it.fileId });
      this.emit(job, 'item', { item: this.publicItem(it), summary: this.summary(job) });
    }
    this.pump();
    return targets.length;
  }

  cancel(job) {
    job.cancelled = true;
    for (const it of job.items.values()) {
      if (it.status === 'queued') {
        it.status = 'cancelled';
        this.emit(job, 'item', { item: this.publicItem(it), summary: this.summary(job) });
      }
    }
    this.queue = this.queue.filter((t) => t.job !== job);
    this.checkFinished(job);
  }

  pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const task = this.queue.shift();
      const item = task.job.items.get(task.fileId);
      if (!item || item.status !== 'queued') continue;
      this.active += 1;
      this.runTask(task.job, item).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  async runTask(job, item) {
    const file = this.store.get(item.fileId);
    item.status = 'processing';
    this.emit(job, 'item', { item: this.publicItem(item), summary: this.summary(job) });
    const started = Date.now();
    try {
      if (!file) throw new Error('This image was removed from the table before it was processed.');
      const result = await processor.processImage({
        file,
        recipe: job.recipe,
        outDir: job.outDir,
        index: item.index,
        names: job.names,
        now: job.now,
        watermarkDir: this.watermarkDir,
      });
      Object.assign(item, {
        status: 'done',
        outputName: result.outputName,
        outputPath: result.outputPath,
        size: result.size,
        width: result.width,
        height: result.height,
        format: result.format,
        ms: Date.now() - started,
      });
    } catch (err) {
      const fe = friendlyError(err);
      Object.assign(item, { status: 'failed', error: fe.message, errorDetail: fe.detail, ms: Date.now() - started });
    }
    this.emit(job, 'item', { item: this.publicItem(item), summary: this.summary(job) });
    this.checkFinished(job);
  }

  checkFinished(job) {
    const pending = [...job.items.values()].some((it) => it.status === 'queued' || it.status === 'processing');
    if (!pending && !job.finishedAt) {
      job.finishedAt = Date.now();
      this.emit(job, 'end', { summary: this.summary(job) });
    }
  }

  publicItem(it) {
    const { outputPath, ...rest } = it;
    return rest;
  }

  summary(job) {
    const s = { total: job.items.size, queued: 0, processing: 0, done: 0, failed: 0, cancelled: 0, originalBytes: 0, outputBytes: 0, busyMs: 0 };
    for (const it of job.items.values()) {
      s[it.status] += 1;
      if (it.status === 'done') {
        s.originalBytes += it.originalSize || 0;
        s.outputBytes += it.size || 0;
      }
      if (it.ms) s.busyMs += it.ms;
    }
    s.elapsedMs = (job.finishedAt || Date.now()) - job.startedAt;
    s.finished = !!job.finishedAt;
    return s;
  }

  snapshot(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      folder: job.folder,
      outDir: job.outDir,
      recipe: job.recipe,
      items: job.order.map((id) => this.publicItem(job.items.get(id))),
      summary: this.summary(job),
    };
  }

  subscribe(job, res) {
    job.subscribers.add(res);
    this.send(res, 'snapshot', this.snapshot(job));
    if (job.finishedAt) this.send(res, 'end', { summary: this.summary(job) });
    return () => job.subscribers.delete(res);
  }

  emit(job, event, data) {
    for (const res of job.subscribers) this.send(res, event, data);
  }

  send(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // the browser went away; the close handler removes the subscriber
    }
  }

  doneItems(job) {
    return job.order.map((id) => job.items.get(id)).filter((it) => it && it.status === 'done');
  }
}

module.exports = { JobManager };
