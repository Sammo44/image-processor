'use strict';

// Turns low-level image library and file system errors into messages a person can act on.
const RULES = [
  [/unsupported image format|Input file contains unsupported/i, 'This file is not an image the engine can read. It may be damaged or a different file type.'],
  [/premature end|truncated|Truncated|unexpected end|not enough data/i, 'The image file is incomplete or damaged. Re-export or re-download it and try again.'],
  [/exceeds pixel limit/i, 'The image is larger than the 268-megapixel safety limit.'],
  [/bad extract area|extract_area/i, 'The crop area falls outside this image. Use a smaller area or percentages.'],
  [/Image to composite must have same dimensions or smaller/i, 'The watermark is larger than the processed image. Lower the watermark size.'],
  [/timeout/i, 'Processing took longer than 3 minutes and was stopped.'],
  [/ENOSPC/i, 'The disk is full. Free some space, then retry the failed images.'],
  [/EACCES|EPERM/i, 'The output folder cannot be written to. Check its permissions.'],
  [/ENOENT/i, 'A file this image needed is missing. Add the image again.'],
  [/VipsJpeg|VipsPng|VipsForeign|vips_/i, 'The image data is damaged and could not be decoded.'],
];

function friendlyError(err) {
  const raw = (err && (err.message || String(err))) || 'Unknown error';
  for (const [pattern, message] of RULES) {
    if (pattern.test(raw)) return { message, detail: raw };
  }
  return { message: raw.length > 200 ? raw.slice(0, 200) + '…' : raw, detail: raw };
}

module.exports = { friendlyError };
