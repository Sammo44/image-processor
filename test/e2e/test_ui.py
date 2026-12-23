"""
Browser tests for Light Table: every feature driven through the real interface.

Run (starts and stops its own server):
    python3 test/e2e/run.py
Or against a server you started yourself:
    LT_URL=http://localhost:4410 LT_OUTPUT=/path/to/output python3 test/e2e/test_ui.py
"""
import base64
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import zipfile

from playwright.sync_api import sync_playwright, expect

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SAMPLES = os.path.join(ROOT, 'test', 'samples')
URL = os.environ.get('LT_URL', 'http://localhost:4410')
SHOTS = os.environ.get('LT_SHOTS', os.path.join(tempfile.gettempdir(), 'lt-shots'))
os.makedirs(SHOTS, exist_ok=True)

GOOD = 12  # readable images on the table; the damaged JPEG makes 13 frames
IMAGES = [
    'Holiday Photo 01.JPG', 'badge-transparent.png', 'deep-16bit.png', 'dusk.avif', 'harbour-4000x3000.jpg',
    'meadow.webp', 'portrait-exif-rotated.jpg', 'product-white-border.jpg', 'scan.tiff', 'simple.gif',
    'vector.svg', 'wide-gamut-p3.jpg',
]
results = []


def check(name, fn):
    t = time.time()
    try:
        fn()
        results.append((name, True, ''))
        print(f'  PASS  {name}  ({time.time() - t:.1f}s)', flush=True)
    except Exception as e:  # noqa: BLE001 - report every failure and keep going
        results.append((name, False, str(e)))
        print(f'  FAIL  {name}: {e}', flush=True)


def sha(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()


def inspect(paths):
    out = subprocess.run(['node', os.path.join(ROOT, 'test', 'e2e', 'inspect.js'), *paths], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def api_state(pg):
    return pg.evaluate("fetch('/api/state').then(r => r.json())")


def reset_settings(pg):
    pg.evaluate('localStorage.clear()')
    pg.reload()
    pg.wait_for_load_state('networkidle')


def open_step(pg, step):
    btn = pg.locator(f'.step[data-step="{step}"] .step-toggle')
    if btn.get_attribute('aria-expanded') != 'true':
        btn.click()


def switch(pg, step, on=True):
    pg.locator(f'.step[data-step="{step}"] input[role="switch"]').set_checked(on)


def choose(pg, name, value):
    pg.locator(f'input[name="{name}"][value="{value}"]').check()


def set_range(pg, name, value):
    pg.locator(f'input[name="{name}"]').evaluate(
        "(el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }", str(value))


def process(pg, timeout=120000):
    pg.click('#process')
    pg.wait_for_function(
        "() => { const s = document.querySelector('#strip-status').textContent; return /processed/.test(s) && !document.querySelector('#process').disabled; }",
        timeout=timeout)
    job = api_state(pg)['job']
    done = [i for i in job['items'] if i['status'] == 'done']
    return job, done


def outputs(job, done):
    return inspect([os.path.join(job['outDir'], i['outputName']) for i in done])


def drop_files(pg, paths):
    payload = []
    for p in paths:
        with open(p, 'rb') as f:
            payload.append({'name': os.path.basename(p), 'b64': base64.b64encode(f.read()).decode()})
    pg.evaluate("""(files) => {
        const dt = new DataTransfer();
        for (const f of files) {
            const bin = atob(f.b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            dt.items.add(new File([bytes], f.name));
        }
        const table = document.querySelector('#table');
        for (const type of ['dragenter', 'dragover', 'drop']) {
            table.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
    }""", payload)


def wait_frames(pg, n, timeout=60000):
    pg.wait_for_function(f"document.querySelectorAll('.frame').length >= {n} && !/Adding/.test(document.querySelector('#strip-status').textContent)", timeout=timeout)


def main():
    originals = {name: sha(os.path.join(SAMPLES, name)) for name in os.listdir(SAMPLES)}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(viewport={'width': 1440, 'height': 900}, accept_downloads=True)
        pg = ctx.new_page()
        page_errors = []
        pg.on('pageerror', lambda e: page_errors.append(str(e)))
        pg.goto(URL)
        pg.wait_for_load_state('networkidle')

        # ---------- adding files ----------
        def empty_state():
            expect(pg.locator('#empty')).to_be_visible()
            expect(pg.locator('#process')).to_be_disabled()
            pg.screenshot(path=f'{SHOTS}/01-empty.png')

        def drag_and_drop_with_rejections():
            drop_files(pg, [os.path.join(SAMPLES, n) for n in ['meadow.webp', 'notes.txt', 'not-really-an-image.jpg']])
            wait_frames(pg, 1)
            pg.wait_for_function("document.querySelector('#show-skipped').textContent.includes('2 skipped')", timeout=15000)
            assert pg.locator('.frame').count() == 1
            pg.click('#show-skipped')
            items = pg.locator('#skipped-list li').all_inner_texts()
            joined = ' | '.join(items)
            assert 'notes.txt' in joined and 'not supported' in joined, joined
            assert 'not-really-an-image.jpg' in joined and 'not an image' in joined, joined
            pg.screenshot(path=f'{SHOTS}/02-skipped.png')
            pg.click('#skipped-close')

        def oversize_rejected():
            big = os.path.join(tempfile.mkdtemp(), 'huge-scan.jpg')
            with open(big, 'wb') as f:
                f.write(os.urandom(4 * 1024 * 1024))  # over the 3 MB limit this test server uses
            pg.set_input_files('#file-input', big)
            pg.wait_for_function("document.querySelector('#show-skipped').textContent.includes('3 skipped')", timeout=15000)
            pg.click('#show-skipped')
            assert 'over the 3 MB limit' in ' '.join(pg.locator('#skipped-list li').all_inner_texts())
            pg.click('#skipped-clear')

        def upload_many_in_name_order():
            files = [os.path.join(SAMPLES, n) for n in IMAGES if n != 'meadow.webp'] + [os.path.join(SAMPLES, 'damaged-truncated.jpg')]
            pg.set_input_files('#file-input', files)
            wait_frames(pg, 13)
            names = pg.locator('.frame .frame-name').all_inner_texts()
            assert names[0] == 'meadow.webp', names  # first batch stays first
            rest = names[1:]
            expected = sorted(rest, key=lambda s: [int(t) if t.isdigit() else t.lower() for t in re.split(r'(\d+)', s)])
            assert rest == expected, f'frames not in name order: {rest}'
            nums = pg.locator('.frame .frame-no').all_inner_texts()
            assert nums[:3] == ['01', '02', '03'], nums
            expect(pg.locator('.frame', has_text='damaged-truncated.jpg').locator('.frame-nopreview')).to_be_visible()
            pg.screenshot(path=f'{SHOTS}/03-table.png')

        check('Empty table invites a drop', empty_state)
        check('Drag and drop adds images and lists unsupported files with reasons', drag_and_drop_with_rejections)
        check('Files over the size limit are refused before upload', oversize_rejected)
        check('Uploading many files keeps them in name order with frame numbers', upload_many_in_name_order)

        # ---------- each image operation ----------
        def resize_by_size_and_jpg():
            reset_settings(pg)
            switch(pg, 'resize', True)
            pg.fill('input[name="resize.width"]', '800')
            choose(pg, 'output.format', 'jpeg')
            set_range(pg, 'output.quality.jpeg', 60)
            job, done = process(pg)
            assert len(done) == GOOD, f'{len(done)} done'
            failed = [i for i in job['items'] if i['status'] == 'failed']
            assert len(failed) == 1 and 'damaged' in failed[0]['error'], failed
            for path, m in outputs(job, done).items():
                assert m['format'] == 'jpeg', (path, m)
                assert m['width'] <= 800, (path, m)
            harbour = next(i for i in done if i['name'] == 'harbour-4000x3000.jpg')
            assert (harbour['width'], harbour['height']) == (800, 600)
            portrait = next(i for i in done if i['name'] == 'portrait-exif-rotated.jpg')
            assert (portrait['width'], portrait['height']) == (800, 1200), 'EXIF rotation applied'
            expect(pg.locator('.frame[data-state="failed"]')).to_have_count(1)
            pg.screenshot(path=f'{SHOTS}/04-resized.png')

        def resize_by_percent_png():
            reset_settings(pg)
            switch(pg, 'resize', True)
            choose(pg, 'resize.mode', 'percent')
            set_range(pg, 'resize.percent', 25)
            choose(pg, 'output.format', 'png')
            job, done = process(pg)
            harbour = next(i for i in done if i['name'] == 'harbour-4000x3000.jpg')
            assert (harbour['width'], harbour['height']) == (1000, 750), harbour
            assert all(m['format'] == 'png' for m in outputs(job, done).values())

        def compression_quality():
            reset_settings(pg)
            choose(pg, 'output.format', 'webp')
            set_range(pg, 'output.quality.webp', 90)
            _, hi = process(pg)
            set_range(pg, 'output.quality.webp', 30)
            job, lo = process(pg)
            hi_total = sum(i['size'] for i in hi)
            lo_total = sum(i['size'] for i in lo)
            assert lo_total < hi_total * 0.7, (lo_total, hi_total)
            saved = pg.inner_text('#stat-saved')
            assert re.search(r'\(\d+%\)', saved), saved
            assert pg.inner_text('#stat-original') != '0 B'
            pg.screenshot(path=f'{SHOTS}/05-compressed.png')

        def convert_each_format():
            for fmt, ext in [('avif', '.avif'), ('webp', '.webp'), ('jpeg', '.jpg'), ('png', '.png')]:
                reset_settings(pg)
                switch(pg, 'resize', True)
                pg.fill('input[name="resize.width"]', '400')
                choose(pg, 'output.format', fmt)
                job, done = process(pg)
                assert all(i['outputName'].endswith(ext) for i in done), [i['outputName'] for i in done]
                assert all(m['format'] == fmt for m in outputs(job, done).values()), fmt

        def keep_original_format():
            reset_settings(pg)
            job, done = process(pg)
            by_name = {i['name']: i for i in done}
            assert by_name['dusk.avif']['format'] == 'avif'
            assert by_name['meadow.webp']['format'] == 'webp'
            assert by_name['vector.svg']['format'] == 'png'
            assert by_name['scan.tiff']['format'] == 'tiff'

        def crop_aspect_region_trim():
            reset_settings(pg)
            switch(pg, 'crop', True)
            pg.click('#ratio-chips [data-ratio="1:1"]')
            job, done = process(pg)
            assert all(i['width'] == i['height'] for i in done), [(i['name'], i['width'], i['height']) for i in done]
            pg.screenshot(path=f'{SHOTS}/06-cropped.png')

            choose(pg, 'crop.mode', 'region')
            choose(pg, 'crop.region.unit', '%')
            pg.fill('input[name="crop.region.x"]', '10')
            pg.fill('input[name="crop.region.y"]', '10')
            pg.fill('input[name="crop.region.width"]', '50')
            pg.fill('input[name="crop.region.height"]', '50')
            job, done = process(pg)
            harbour = next(i for i in done if i['name'] == 'harbour-4000x3000.jpg')
            assert (harbour['width'], harbour['height']) == (2000, 1500), harbour

            choose(pg, 'crop.mode', 'trim')
            set_range(pg, 'crop.trimThreshold', 20)
            job, done = process(pg)
            product = next(i for i in done if i['name'] == 'product-white-border.jpg')
            assert abs(product['width'] - 900) <= 6 and abs(product['height'] - 700) <= 6, product

        def text_watermark():
            reset_settings(pg)
            switch(pg, 'resize', True)
            pg.fill('input[name="resize.width"]', '1000')
            switch(pg, 'watermark', True)
            pg.fill('input[name="watermark.text"]', '© Light Table test')
            choose(pg, 'watermark.position', 'bottom-right')
            set_range(pg, 'watermark.opacity', 100)
            choose(pg, 'output.format', 'png')
            job, done = process(pg)
            assert len(done) == GOOD, len(done)
            pg.locator('.frame', has_text='harbour-4000x3000.jpg').locator('.frame-open').click()
            expect(pg.locator('#loupe')).to_be_visible()
            pg.wait_for_timeout(800)
            pg.screenshot(path=f'{SHOTS}/07-watermark-text.png')
            pg.keyboard.press('Escape')

        def image_watermark_tiled():
            reset_settings(pg)
            switch(pg, 'watermark', True)
            choose(pg, 'watermark.type', 'image')
            pg.set_input_files('#wm-input', os.path.join(SAMPLES, 'watermark-logo.png'))
            expect(pg.locator('#wm-preview img')).to_be_visible(timeout=10000)
            choose(pg, 'watermark.position', 'tile')
            set_range(pg, 'watermark.size', 15)
            job, done = process(pg)
            assert len(done) == GOOD, len(done)
            pg.locator('.frame', has_text='meadow.webp').locator('.frame-open').click()
            pg.wait_for_timeout(800)
            pg.screenshot(path=f'{SHOTS}/08-watermark-tiled.png')
            pg.keyboard.press('Escape')

        def rename_rules():
            reset_settings(pg)
            open_step(pg, 'rename')
            pg.fill('input[name="rename.pattern"]', 'Trip {n} {w}x{h}')
            pg.fill('input[name="rename.padding"]', '3')
            pg.select_option('select[name="rename.case"]', 'lower')
            pg.select_option('select[name="rename.spaces"]', '-')
            preview = pg.locator('#name-preview li').first.inner_text()
            assert 'trip-001-wxh' in preview, preview
            job, done = process(pg)
            names = {i['name']: i['outputName'] for i in done}
            assert names['meadow.webp'] == 'trip-001-1920x1080.webp', names
            assert all(re.fullmatch(r'trip-\d{3}-\d+x\d+\.\w+', n) for n in names.values()), names
            assert len(set(names.values())) == len(names)

        def unknown_token_warning():
            open_step(pg, 'rename')
            pg.fill('input[name="rename.pattern"]', '{name}-{camera}')
            expect(pg.locator('#token-warning')).to_be_visible()
            assert '{camera}' in pg.inner_text('#token-warning')

        def metadata_modes():
            reset_settings(pg)
            open_step(pg, 'metadata')
            expect(pg.locator('#gps-notice')).to_contain_text('record where they were taken')
            choose(pg, 'metadata.mode', 'strip')
            job, done = process(pg)
            harbour = next(i for i in done if i['name'] == 'harbour-4000x3000.jpg')
            m = inspect([os.path.join(job['outDir'], harbour['outputName'])])
            m = next(iter(m.values()))
            assert not m['exif'] and not m['icc'] and not m['xmp'], m

            choose(pg, 'metadata.mode', 'keep')
            job, done = process(pg)
            harbour = next(i for i in done if i['name'] == 'harbour-4000x3000.jpg')
            m = next(iter(inspect([os.path.join(job['outDir'], harbour['outputName'])]).values()))
            assert m['exif'] and 'LX-100' in m['exifText'], m

            choose(pg, 'metadata.mode', 'icc')
            job, done = process(pg)
            p3 = next(i for i in done if i['name'] == 'wide-gamut-p3.jpg')
            m = next(iter(inspect([os.path.join(job['outDir'], p3['outputName'])]).values()))
            assert m['icc'] and not m['exif'], m

        def all_in_one_workflow():
            reset_settings(pg)
            switch(pg, 'crop', True)
            pg.click('#ratio-chips [data-ratio="4:5"]')
            choose(pg, 'crop.anchor', 'smart')
            switch(pg, 'resize', True)
            pg.fill('input[name="resize.width"]', '1080')
            pg.check('input[name="resize.enlarge"]')
            switch(pg, 'watermark', True)
            pg.fill('input[name="watermark.text"]', 'PROOF')
            choose(pg, 'output.format', 'avif')
            open_step(pg, 'rename')
            pg.fill('input[name="rename.pattern"]', 'insta-{n}')
            job, done = process(pg)
            assert len(done) == GOOD, len(done)
            for i in done:
                assert (i['width'], i['height']) == (1080, 1350), (i['name'], i['width'], i['height'])
                assert i['outputName'].startswith('insta-') and i['outputName'].endswith('.avif')
            pg.screenshot(path=f'{SHOTS}/09-all-in-one.png')

        check('Resize by size + JPG conversion (EXIF rotation respected)', resize_by_size_and_jpg)
        check('Resize by percentage + PNG conversion', resize_by_percent_png)
        check('Compression quality changes file size and stats update', compression_quality)
        check('Convert to AVIF, WebP, JPG and PNG', convert_each_format)
        check('Keep original format', keep_original_format)
        check('Crop by aspect ratio, exact area and trim borders', crop_aspect_region_trim)
        check('Text watermark', text_watermark)
        check('Image watermark, repeated across the image', image_watermark_tiled)
        check('Rename rules with counter, size, case and spaces', rename_rules)
        check('Unknown rename token is flagged', unknown_token_warning)
        check('Metadata: remove all, keep all, colour profile only', metadata_modes)
        check('Several operations in one workflow', all_in_one_workflow)

        # ---------- previews, downloads, progress ----------
        def before_after_loupe():
            pg.locator('.frame', has_text='harbour-4000x3000.jpg').locator('.frame-open').click()
            expect(pg.locator('#loupe')).to_be_visible()
            # crop changed the shape, so side by side is forced
            expect(pg.locator('#compare')).to_have_attribute('data-view', 'side', timeout=10000)
            assert pg.locator('input[name="loupe-view"][value="split"]').is_disabled(), 'slider view should be disabled'
            facts = pg.inner_text('#facts-before')
            assert 'Lumen LX-100' in facts and 'Location' in facts, facts
            assert re.search(r'[−+]\d+%', pg.inner_text('#delta')), pg.inner_text('#delta')
            pg.screenshot(path=f'{SHOTS}/10-loupe-side.png')
            pg.keyboard.press('ArrowRight')
            pg.wait_for_timeout(300)
            assert 'harbour' not in pg.inner_text('#loupe-title'), ('ArrowRight did not move on', pg.inner_text('#loupe-title'), pg.evaluate('document.activeElement.outerHTML.slice(0,120)'))
            pg.keyboard.press('Escape')
            expect(pg.locator('#loupe')).to_be_hidden()

        def split_slider_and_trial():
            reset_settings(pg)
            choose(pg, 'output.format', 'webp')
            set_range(pg, 'output.quality.webp', 20)
            process(pg)
            pg.locator('.frame', has_text='meadow.webp').locator('.frame-open').click()
            pg.wait_for_function("document.querySelector('#img-after').naturalWidth > 0")
            expect(pg.locator('#compare')).to_have_attribute('data-view', 'split')
            box = pg.locator('#compare').bounding_box()
            pg.mouse.move(box['x'] + box['width'] * 0.5, box['y'] + box['height'] / 2)
            pg.mouse.down()
            pg.mouse.move(box['x'] + box['width'] * 0.2, box['y'] + box['height'] / 2, steps=5)
            pg.mouse.up()
            split = float(pg.locator('#compare-handle').get_attribute('aria-valuenow'))
            assert 15 <= split <= 25, split
            pg.locator('#compare-handle').focus()
            pg.keyboard.press('End')
            assert pg.locator('#compare-handle').get_attribute('aria-valuenow') == '100'
            pg.keyboard.press('Home')
            pg.screenshot(path=f'{SHOTS}/11-loupe-split.png')
            # Preview different settings on this image without saving.
            pg.keyboard.press('Escape')
            choose(pg, 'output.format', 'avif')
            pg.locator('.frame', has_text='meadow.webp').locator('.frame-open').click()
            pg.click('#loupe-trial')
            expect(pg.locator('#after-caption')).to_have_text('Preview, not saved', timeout=20000)
            assert 'AVIF' in pg.inner_text('#facts-after')
            expect(pg.locator('#loupe-download')).to_be_hidden()
            pg.keyboard.press('Escape')

        def download_single_and_zip():
            job = api_state(pg)['job']
            done = [i for i in job['items'] if i['status'] == 'done']
            pg.locator('.frame', has_text='meadow.webp').locator('.frame-open').click()
            pg.wait_for_function("!document.querySelector('#loupe-download').hidden")
            with pg.expect_download() as d:
                pg.click('#loupe-download')
            dl = d.value
            assert dl.suggested_filename.endswith('.webp'), dl.suggested_filename
            assert os.path.getsize(dl.path()) > 1000
            pg.keyboard.press('Escape')
            with pg.expect_download() as d:
                pg.click('#download-zip')
            z = d.value
            assert z.suggested_filename.endswith('.zip'), z.suggested_filename
            with zipfile.ZipFile(z.path()) as zf:
                names = zf.namelist()
                assert len(names) == len(done), (len(names), len(done))
                assert zf.testzip() is None

        def progress_indicator_and_cancel():
            reset_settings(pg)
            choose(pg, 'output.format', 'avif')
            open_step(pg, 'output')
            choose(pg, 'output.effort', 'small')
            seen = pg.evaluate("""() => new Promise((resolve) => {
                const seen = { processing: false, meter: 0 };
                const obs = new MutationObserver(() => {
                    const s = document.querySelector('#strip-status').textContent;
                    if (/^Processing \\d+ of \\d+/.test(s)) seen.processing = true;
                    seen.meter = Math.max(seen.meter, Number(document.querySelector('#meter').getAttribute('aria-valuenow')));
                });
                obs.observe(document.querySelector('#strip'), { subtree: true, childList: true, characterData: true, attributes: true });
                document.querySelector('#process').click();
                setTimeout(() => { obs.disconnect(); resolve(seen); }, 1500);
            })""")
            assert seen['processing'], seen
            expect(pg.locator('#cancel-job')).to_be_visible()
            expect(pg.locator('.frame[data-state="processing"]').first).to_be_visible()
            pg.screenshot(path=f'{SHOTS}/12-processing.png')
            pg.click('#cancel-job')
            pg.wait_for_function("/cancelled|processed/.test(document.querySelector('#strip-status').textContent) && !document.querySelector('#process').disabled", timeout=120000)
            s = api_state(pg)['job']['summary']
            assert s['cancelled'] > 0, s
            assert s['done'] + s['failed'] + s['cancelled'] == s['total']

        def retry_failed():
            reset_settings(pg)
            process(pg)
            expect(pg.locator('#retry-failed')).to_have_text('Retry 1 failed')
            pg.click('#retry-failed')
            pg.wait_for_function("fetch('/api/state').then(r => r.json()).then(d => d.job.summary.finished && d.job.summary.failed === 1)", timeout=30000)
            expect(pg.locator('#retry-failed')).to_be_visible()  # the damaged file still fails, clearly

        check('Before/after: side by side for crops, metadata and size change shown', before_after_loupe)
        check('Before/after slider (mouse + keyboard) and preview without saving', split_slider_and_trial)
        check('Download one image and the ZIP of all', download_single_and_zip)
        check('Progress indicator updates live; cancel stops the batch', progress_indicator_and_cancel)
        check('Retry failed images', retry_failed)

        # ---------- presets ----------
        def presets_save_load_delete():
            reset_settings(pg)
            switch(pg, 'resize', True)
            pg.fill('input[name="resize.width"]', '640')
            choose(pg, 'output.format', 'webp')
            pg.click('#save-preset')
            pg.fill('#preset-name', 'E2E web 640')
            pg.click('#preset-confirm')
            expect(pg.locator('#preset-dialog')).to_be_hidden()
            reset_settings(pg)  # forget the current settings entirely
            assert pg.locator('#preset-select option', has_text='E2E web 640').count() == 1
            pg.select_option('#preset-select', label='E2E web 640')
            assert pg.input_value('input[name="resize.width"]') == '640'
            assert pg.locator('input[name="output.format"][value="webp"]').is_checked()
            pg.select_option('#preset-select', label='Thumbnails')
            assert pg.input_value('input[name="resize.width"]') == '400'
            open_step(pg, 'resize')
            pg.fill('input[name="resize.width"]', '420')
            expect(pg.locator('#preset-state')).to_be_visible()  # "edited"
            pg.select_option('#preset-select', label='E2E web 640')
            pg.click('#save-preset')
            expect(pg.locator('#preset-delete')).to_be_visible()
            pg.screenshot(path=f'{SHOTS}/13-preset-dialog.png')
            pg.click('#preset-delete')
            expect(pg.locator('#preset-dialog')).to_be_hidden()
            assert pg.locator('#preset-select option', has_text='E2E web 640').count() == 0

        def builtin_preset_name_protected():
            pg.click('#save-preset')
            pg.fill('#preset-name', 'Web large')
            pg.click('#preset-confirm')
            expect(pg.locator('#preset-error')).to_contain_text('built-in')
            pg.click('#preset-cancel')

        check('Presets: save, reload, apply, edited marker, delete', presets_save_load_delete)
        check('Built-in preset names cannot be overwritten', builtin_preset_name_protected)

        # ---------- robustness & layout ----------
        def bad_settings_explained():
            reset_settings(pg)
            switch(pg, 'resize', True)
            pg.fill('input[name="resize.width"]', '')
            pg.click('#process')
            expect(pg.locator('.toast[data-kind="error"]').last).to_contain_text('width, a height')

        def reload_keeps_table_and_results():
            n = pg.locator('.frame').count()
            pg.reload()
            pg.wait_for_load_state('networkidle')
            assert pg.locator('.frame').count() == n
            assert pg.locator('.frame[data-state="done"]').count() > 0

        def remove_one_image():
            n = pg.locator('.frame').count()
            frame = pg.locator('.frame', has_text='damaged-truncated.jpg')
            frame.hover()
            frame.locator('.frame-remove').click()
            expect(pg.locator('.frame')).to_have_count(n - 1)
            nums = pg.locator('.frame .frame-no').all_inner_texts()
            assert nums == [str(i + 1).zfill(2) for i in range(n - 1)], nums

        def originals_untouched():
            for name, digest in originals.items():
                assert sha(os.path.join(SAMPLES, name)) == digest, f'{name} changed'

        def mobile_layout():
            m = ctx.new_page()
            m.set_viewport_size({'width': 390, 'height': 844})
            m.goto(URL)
            m.wait_for_load_state('networkidle')
            m.wait_for_timeout(800)
            overflow = m.evaluate('document.documentElement.scrollWidth - window.innerWidth')
            assert overflow <= 0, f'horizontal overflow {overflow}px'
            m.screenshot(path=f'{SHOTS}/14-mobile.png')
            m.screenshot(path=f'{SHOTS}/15-mobile-full.png', full_page=True)
            m.close()

        check('Impossible settings are explained instead of failing silently', bad_settings_explained)
        check('Reloading the page keeps the table and results', reload_keeps_table_and_results)
        check('Removing an image renumbers the frames', remove_one_image)
        check('Original files are never modified', originals_untouched)
        check('Phone-width layout has no sideways scrolling', mobile_layout)
        check('No JavaScript errors on the page', lambda: (_ for _ in ()).throw(AssertionError(page_errors)) if page_errors else None)

        browser.close()

    passed = sum(1 for _, ok, _ in results if ok)
    print(f'\n{passed}/{len(results)} browser checks passed. Screenshots: {SHOTS}')
    sys.exit(0 if passed == len(results) else 1)


if __name__ == '__main__':
    main()
