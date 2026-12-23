'use strict';

// Prints sharp metadata for image files as JSON (used by the browser tests to check outputs).
// Usage: node test/e2e/inspect.js file1 [file2 ...]
const sharp = require('sharp');

(async () => {
  const out = {};
  for (const file of process.argv.slice(2)) {
    try {
      const m = await sharp(file).metadata();
      out[file] = {
        format: m.format === 'heif' && m.compression === 'av1' ? 'avif' : m.format,
        width: m.width,
        height: m.height,
        exif: !!m.exif,
        icc: !!m.icc,
        xmp: !!m.xmp,
        exifText: m.exif ? m.exif.toString('latin1').replace(/[^\x20-\x7e]/g, ' ') : '',
      };
    } catch (err) {
      out[file] = { error: err.message };
    }
  }
  process.stdout.write(JSON.stringify(out));
})();
