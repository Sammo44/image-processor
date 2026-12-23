# Light Table

A bulk image processor that runs on your own computer. Drop in hundreds of photos, choose what to do to them, press **Process**, and get the results in a new folder. Your originals are never changed, and no image leaves your computer.

## Start it

Get the code first: on GitHub, press **Code**, then **Download ZIP**, and unzip it. Or clone it with git.

You need **Node.js 20.9 or newer** (the free LTS download from nodejs.org). The first launch installs the rest, which needs the internet once.

**Mac:** double-click `start.command`.

**Windows:** double-click `start.bat`.

**Linux:** run `./start.sh`.

Your browser opens at http://localhost:4321. Keep the terminal window open while you work; close it (or press Ctrl+C) to stop.

If your Mac refuses to open `start.command`, open Terminal in this folder and run:

```bash
bash start.command
```

Prefer the command line? This does the same thing:

```bash
npm install
```

```bash
npm start
```

## Where your files go

| What | Where |
| --- | --- |
| Processed images | `output/<date>_<time>/`, a new folder for every batch (the preset name is added when you used one unchanged) |
| Your originals | Untouched, wherever they were. The app works on temporary copies |
| Temporary copies | `.workspace/`, deleted when the app stops |
| Saved presets and watermark logos | `data/` |

You can also download one image from its preview, or the whole batch as a ZIP.

## What it does

Turn on as many steps as you like. They run in this order, in one pass:

1. **Crop**: to a ratio (1:1, 4:5, 16:9 and others) anchored where you choose, or with smart crop that keeps the busy part of the picture; to an exact region in pixels or percent; or trim plain borders.
2. **Resize**: by width and/or height (fit inside, fill and crop, pad, or stretch), or by percentage. Small images are not enlarged unless you ask.
3. **Watermark**: text or your own logo (PNG, JPG, WebP, AVIF, SVG), with size, opacity, position, margin, or tiled across the picture at an angle.
4. **Format and quality**: keep the original format or convert to JPG, PNG, WebP or AVIF, with a quality slider for each, lossless WebP/AVIF, and a speed versus size setting.
5. **Metadata**: remove everything (the default: camera details, GPS location, dates), keep only the colour profile, or keep everything.
6. **File names**: build names from `{name}` (original name), `{n}` (counter; `{n:4}` pads to 4 digits), `{w}` and `{h}` (final size), `{date}`, `{time}` (when the batch ran) and `{format}`. Set the start number, letter case and how spaces are handled. Name clashes get `-2`, `-3` added, and characters Windows or macOS won't accept are removed.

You also get:

- **Presets**: four built in (Web large, Square 1080, Thumbnails, Smallest files), and you can save your own.
- **Before and after**: click any image for a slider or side-by-side view, original and new file size, dimensions and metadata. **Preview current settings** tries your settings on one image without saving anything.
- **Statistics and progress**: live progress bar, per-image and total size change, time taken.
- **Failures handled one by one**: a damaged image is marked and the rest carry on; **Retry** tries the failed ones again. Unsupported files are listed and skipped, not uploaded.
- Drag in files or whole folders, or paste images. Works on a phone or tablet screen too.

## Limits

- **Reads** JPG, PNG, WebP, AVIF, GIF, TIFF and SVG. **HEIC/HEIF (iPhone photos) is not supported**: the image library's standard build can't open them. Set the iPhone camera to "Most Compatible", or convert them first.
- Animated GIF and WebP: only the first frame is used.
- Up to 200 MB per file and 2,000 files per table (changeable, see below). Images larger than about 268 megapixels are refused.
- Only this computer can open the app: it listens on 127.0.0.1 and refuses requests from other sites.

## Settings

Set these before starting, for example `PORT=5000 npm start` (Mac/Linux) or `set PORT=5000` then `npm start` (Windows).

| Variable | Default | What it changes |
| --- | --- | --- |
| `PORT` | `4321` | Port the app uses. If it's taken, the next free one up to 10 higher is used |
| `OUTPUT_DIR` | `./output` | Where processed batches are saved |
| `DATA_DIR` | `./data` | Where presets and watermark logos are kept |
| `WORKSPACE_DIR` | `./.workspace` | Where temporary copies are kept while the app runs |
| `MAX_FILE_MB` | `200` | Largest file accepted |
| `MAX_FILES` | `2000` | Most images on the table at once |
| `CONCURRENCY` | 2 to 4, by CPU | How many images are processed at the same time |

## Tests

```bash
npm test
```

Runs 37 image-processing tests against generated sample files (every operation, format and failure case) and 11 server tests. To rebuild the samples in `test/samples`:

```bash
npm run samples
```

Browser tests (29 checks that drive the real interface) need Python with Playwright:

```bash
python3 test/e2e/run.py
```

## Built with

[Sharp](https://github.com/lovell/sharp) for all image work, Express, Multer for uploads, yazl for ZIPs, exif-reader for camera details. Font: Archivo (SIL Open Font License, in `assets/fonts`), bundled so the app works offline.
