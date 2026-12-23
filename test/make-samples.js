'use strict';

// Generates the sample images used by the automated tests (and handy for a manual try).
// Usage: node test/make-samples.js [outDir]   (default: test/samples)
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, 'samples'));

function sceneSvg(w, h, hue, label) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="hsl(${hue},55%,62%)"/>
      <stop offset="0.6" stop-color="hsl(${(hue + 30) % 360},45%,78%)"/>
      <stop offset="1" stop-color="hsl(${(hue + 60) % 360},35%,40%)"/>
    </linearGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#sky)"/>
  <circle cx="${w * 0.72}" cy="${h * 0.3}" r="${Math.min(w, h) * 0.12}" fill="hsl(${(hue + 180) % 360},80%,60%)" opacity="0.9"/>
  <path d="M0 ${h * 0.75} Q ${w * 0.25} ${h * 0.55} ${w * 0.5} ${h * 0.72} T ${w} ${h * 0.68} V ${h} H 0 Z" fill="hsl(${(hue + 90) % 360},30%,28%)"/>
  <text x="${w * 0.05}" y="${h * 0.15}" font-family="sans-serif" font-size="${Math.round(h * 0.06)}" fill="#fff">${label}</text>
</svg>`);
}

async function photo(w, h, hue, label) {
  const noise = await sharp({ create: { width: w, height: h, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
    .blur(0.8)
    .png()
    .toBuffer();
  return sharp(sceneSvg(w, h, hue, label))
    .composite([{ input: noise, blend: 'soft-light' }]);
}

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  const write = (name, buf) => fs.writeFile(path.join(OUT, name), buf);

  // Large camera-style JPEG with EXIF camera details and GPS (Sydney).
  await (await photo(4000, 3000, 200, 'harbour-4000x3000'))
    .withExif({
      IFD0: { Make: 'Lumen', Model: 'LX-100', Artist: 'Sample Photographer', Copyright: 'Sample', Software: 'SampleGen 1.0', DateTime: '2026:12:01 10:30:00' },
      IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '33/1 51/1 3/1', GPSLongitudeRef: 'E', GPSLongitude: '151/1 12/1 55/1' },
    })
    .jpeg({ quality: 92 })
    .toFile(path.join(OUT, 'harbour-4000x3000.jpg'));

  // Portrait shot stored sideways with EXIF orientation 6 (camera rotated).
  await (await photo(3000, 2000, 30, 'rotated-exif6'))
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 90 })
    .toFile(path.join(OUT, 'portrait-exif-rotated.jpg'));

  // PNG with transparency.
  const logoSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200">
    <circle cx="600" cy="600" r="520" fill="#1f6feb" opacity="0.85"/>
    <rect x="330" y="330" width="540" height="540" rx="90" fill="#ffd33d"/>
  </svg>`);
  await sharp(logoSvg).png().toFile(path.join(OUT, 'badge-transparent.png'));

  // One of each other supported input format.
  await (await photo(1920, 1080, 120, 'meadow-webp')).webp({ quality: 85 }).toFile(path.join(OUT, 'meadow.webp'));
  await (await photo(1600, 1200, 280, 'dusk-avif')).avif({ quality: 60 }).toFile(path.join(OUT, 'dusk.avif'));
  await (await photo(800, 600, 60, 'gif')).gif().toFile(path.join(OUT, 'simple.gif'));
  await (await photo(1200, 900, 340, 'tiff')).tiff({ compression: 'lzw' }).toFile(path.join(OUT, 'scan.tiff'));
  await fs.writeFile(path.join(OUT, 'vector.svg'), sceneSvg(900, 600, 160, 'svg'));

  // 16-bit PNG and a wide-gamut (Display P3) JPEG.
  await (await photo(1000, 800, 10, '16-bit')).toColourspace('rgb16').png().toFile(path.join(OUT, 'deep-16bit.png'));
  await (await photo(1400, 1000, 0, 'display-p3')).withIccProfile('p3').jpeg({ quality: 90 }).toFile(path.join(OUT, 'wide-gamut-p3.jpg'));

  // Product shot on a white border (for "trim borders").
  const product = await (await photo(900, 700, 220, 'product')).png().toBuffer();
  await sharp({ create: { width: 1400, height: 1200, channels: 3, background: '#ffffff' } })
    .composite([{ input: product, left: 250, top: 260 }])
    .jpeg({ quality: 92 })
    .toFile(path.join(OUT, 'product-white-border.jpg'));

  // File name with spaces and mixed case (for rename rules).
  await (await photo(1600, 1067, 90, 'spaces')).jpeg({ quality: 88 }).toFile(path.join(OUT, 'Holiday Photo 01.JPG'));

  // Failure cases.
  const good = await fs.readFile(path.join(OUT, 'harbour-4000x3000.jpg'));
  await write('damaged-truncated.jpg', good.subarray(0, Math.floor(good.length * 0.4)));
  await write('not-really-an-image.jpg', Buffer.from('This is a text file pretending to be a JPEG.\n'));
  await write('notes.txt', Buffer.from('plain text\n'));
  await write('report.pdf', Buffer.from('%PDF-1.4\n% fake pdf for testing\n'));

  // Watermark logo.
  const wmSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200">
    <rect x="4" y="4" width="592" height="192" rx="24" fill="none" stroke="#ffffff" stroke-width="8"/>
    <text x="300" y="128" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="88" fill="#ffffff">STUDIO</text>
  </svg>`);
  await sharp(wmSvg).png().toFile(path.join(OUT, 'watermark-logo.png'));

  const names = (await fs.readdir(OUT)).sort();
  console.log(`Wrote ${names.length} sample files to ${OUT}`);
  for (const n of names) console.log('  ' + n);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
