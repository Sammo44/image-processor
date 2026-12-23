'use strict';

const os = require('os');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const env = process.env;

function intEnv(name, fallback, min, max) {
  const n = Number.parseInt(env[name], 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// On glibc Linux sharp runs each image on one thread, so several images run side by side.
// Elsewhere each image already uses every core, so fewer run at once.
const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const defaultConcurrency = sharp.concurrency() === 1 ? Math.min(cpus, 4) : Math.max(2, Math.min(3, Math.floor(cpus / 2)));

module.exports = {
  ROOT,
  HOST: '127.0.0.1', // only this computer can reach the app
  PORT: intEnv('PORT', 4321, 0, 65535), // 0 = any free port (used by tests)
  // Temporary copies live in a per-process folder so two running copies never clash.
  WORKSPACE_ROOT: path.resolve(env.WORKSPACE_DIR || path.join(ROOT, '.workspace')),
  WORKSPACE_DIR: path.join(path.resolve(env.WORKSPACE_DIR || path.join(ROOT, '.workspace')), `session-${process.pid}`),
  OUTPUT_DIR: path.resolve(env.OUTPUT_DIR || path.join(ROOT, 'output')),
  DATA_DIR: path.resolve(env.DATA_DIR || path.join(ROOT, 'data')),
  MAX_FILE_MB: intEnv('MAX_FILE_MB', 200, 1, 4096),
  MAX_FILES: intEnv('MAX_FILES', 2000, 1, 100000),
  CONCURRENCY: intEnv('CONCURRENCY', defaultConcurrency, 1, 32),
  THUMB_SIZE: 480,
};
