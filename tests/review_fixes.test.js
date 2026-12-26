const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const helpers = require('../extension_helpers.js');

test('folder paths preserve safe tag subfolders and Unicode', () => {
  assert.equal(helpers.sanitizeFolderPath('x.com/下着売ります'), 'x.com/下着売ります');
  assert.equal(helpers.sanitizeFolderPath('x.com\\制服売ります'), 'x.com/制服売ります');
});

test('folder paths reject traversal and invalid Windows names', () => {
  assert.equal(helpers.sanitizeFolderPath('../x.com/制服売ります'), 'x.com/制服売ります');
  assert.equal(helpers.sanitizeFolderPath('x.com/../../CON/hi:there'), 'x.com/_CON/hi_there');
});

test('page shortcut only matches outside editable controls', () => {
  const event = { key: 'I', altKey: true, shiftKey: true, ctrlKey: true, metaKey: false, target: { tagName: 'DIV', isContentEditable: false } };
  assert.equal(helpers.isFindImagesPageShortcut(event), true);
  assert.equal(helpers.isFindImagesPageShortcut({ ...event, target: { tagName: 'INPUT', isContentEditable: false } }), false);
  assert.equal(helpers.isFindImagesPageShortcut({ ...event, ctrlKey: false }), false);
});
test('filenameFromUrl returns fallback for missing or non-string URLs', () => {
  assert.equal(helpers.filenameFromUrl(null, 'fallback.jpg'), 'fallback.jpg');
  assert.equal(helpers.filenameFromUrl(undefined, 'fallback.jpg'), 'fallback.jpg');
  assert.equal(helpers.filenameFromUrl({ url: 'https://example.test/a.jpg' }, 'fallback.jpg'), 'fallback.jpg');
});

test('filenameFromUrl extracts a clean filename from valid URLs', () => {
  assert.equal(
    helpers.filenameFromUrl('https://example.test/images/product%201.jpg?width=1200#hero'),
    'product 1.jpg'
  );
});

test('getScrollStep falls back when viewport height is unavailable', () => {
  assert.equal(helpers.getScrollStep(0), 500);
  assert.equal(helpers.getScrollStep(undefined), 500);
  assert.equal(helpers.getScrollStep(720), 720);
});

test('getElementsForFixedCheck reaches nested descendants once across overlapping added nodes', () => {
  const grandchild = { nodeType: 1, children: [] };
  const child = { nodeType: 1, children: [grandchild] };
  const node = { nodeType: 1, children: [child] };
  const seen = new WeakSet();

  assert.deepEqual([...helpers.getElementsForFixedCheck(node, seen)], [node, child, grandchild]);
  assert.deepEqual([...helpers.getElementsForFixedCheck(child, seen)], []);
});

test('getScreenshotLayout accepts a complete page within both edge and area limits', () => {
  assert.deepEqual(helpers.getScreenshotLayout(1000, 3000, 2), {
    width: 2000, height: 6000, partHeight: 6000
  });
  assert.deepEqual(helpers.getScreenshotLayout(8192, 8192, 1), {
    width: 8192, height: 8192, partHeight: 8192
  });
});

test('getScreenshotLayout rejects unsupported widths and invalid heights', () => {
  assert.throws(() => helpers.getScreenshotLayout(20000, 100, 2), /canvas width.*visible-area/i);
  assert.throws(() => helpers.getScreenshotLayout(1000, Infinity, 2), /canvas height.*visible-area/i);
});

test('getScreenshotLayout limits part height by edge and area at full resolution', () => {
  assert.deepEqual(helpers.getScreenshotLayout(1000, 32000, 2),
    {width: 2000, height: 64000, partHeight: 16384});
  assert.deepEqual(helpers.getScreenshotLayout(9000, 9000, 1),
    {width: 9000, height: 9000, partHeight: 7456});
});

test('buildCaptureVisibleTabResponse propagates background capture errors', () => {
  assert.deepEqual(
    helpers.buildCaptureVisibleTabResponse({ message: 'quota exceeded' }, undefined),
    { error: 'quota exceeded' }
  );
  assert.deepEqual(
    helpers.buildCaptureVisibleTabResponse(null, 'data:image/png;base64,abc'),
    { dataUrl: 'data:image/png;base64,abc' }
  );
});

test('buildGoldCaptureSettings enables local sidecar evidence under the configured base folder', () => {
  const settings = {
    useS3: true,
    s3: {
      region: 'us-west-2',
      bucketName: 'private-bucket',
      folderPath: 'existing/',
      accessKeyId: 's3-key',
      secretAccessKey: 's3-secret',
      makePublic: true
    },
    r2: {
      accountId: 'account-id',
      bucketName: 'r2-bucket',
      folderPath: 'existing/',
      useApiToken: true,
      accessKeyId: 'r2-key',
      secretAccessKey: 'r2-secret',
      apiToken: 'r2-token',
      makePublic: true
    },
    local: {
      enabled: false,
      subfolderPerDomain: false,
      saveJson: false,
      baseFolder: 'Gold Evidence'
    },
    preserveFilenames: false,
    minFileSize: 1234
  };

  const result = helpers.buildGoldCaptureSettings(settings);

  assert.deepEqual(result.local, {
    enabled: true,
    subfolderPerDomain: true,
    saveJson: true,
    baseFolder: 'Gold Evidence'
  });
  assert.equal(result.preserveFilenames, false);
  assert.equal(result.minFileSize, 1234);
});

test('buildGoldCaptureSettings removes cloud destinations, credentials, and public access', () => {
  const result = helpers.buildGoldCaptureSettings({
    useS3: false,
    s3: {
      region: 'us-west-2',
      bucketName: 'private-bucket',
      folderPath: 'existing/',
      accessKeyId: 's3-key',
      secretAccessKey: 's3-secret',
      makePublic: true
    },
    r2: {
      accountId: 'account-id',
      bucketName: 'r2-bucket',
      folderPath: 'existing/',
      useApiToken: true,
      accessKeyId: 'r2-key',
      secretAccessKey: 'r2-secret',
      apiToken: 'r2-token',
      makePublic: true
    },
    local: { baseFolder: 'PageImageSaver' }
  });

  assert.deepEqual(result.s3, {
    region: '',
    bucketName: '',
    folderPath: '',
    accessKeyId: '',
    secretAccessKey: '',
    makePublic: false
  });
  assert.deepEqual(result.r2, {
    accountId: '',
    bucketName: '',
    folderPath: '',
    useApiToken: false,
    accessKeyId: '',
    secretAccessKey: '',
    apiToken: '',
    makePublic: false
  });
});

test('captureVisiblePart retries quota errors returned by the background script', async () => {
  const screenshotPath = path.join(__dirname, '..', 'screenshot.js');
  const source = fs.readFileSync(screenshotPath, 'utf8');
  let attempts = 0;

  const sandbox = {
    console,
    setTimeout: (fn) => fn(),
    window: { location: { href: 'https://x.com/home' } },
    document: {
      getElementById: () => null,
      createElement: () => ({ style: {}, getContext: () => ({}) }),
      documentElement: { scrollWidth: 100, scrollHeight: 100 },
      body: {}
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (message, callback) => {
          assert.equal(message.captureUrl, 'https://x.com/home');
          sandbox.window.location.href = 'https://x.com/other';
          attempts += 1;
          if (attempts === 1) {
            callback({ error: 'quota exceeded' });
          } else {
            callback({ dataUrl: 'data:image/png;base64,ok' });
          }
        }
      }
    },
    Image: function Image() {},
    MutationObserver: function MutationObserver() {
      this.observe = () => {};
      this.disconnect = () => {};
    },
    getComputedStyle: () => ({ position: 'static' })
  };
  sandbox.PageImageSaverHelpers = helpers;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(source, sandbox, { filename: screenshotPath });

  const dataUrl = await sandbox.window.PageScreenshot.captureVisiblePart();
  assert.equal(dataUrl, 'data:image/png;base64,ok');
  assert.equal(attempts, 2);
});

function loadFullPageScreenshot({ width = 100, height = 300, viewportWidth = 100,
  dpr = 1, context = { drawImage() {} }, onStyleCheck = () => {},
  bitmapSize = window => [Math.round(window.innerWidth * dpr), Math.round(window.innerHeight * dpr)],
  encode = () => 'data:image/jpeg;base64,ok', scheduleTimeout = callback => callback() } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'screenshot.js'), 'utf8');
  const container = { style: { display: 'block' } };
  let observer;
  const window = {
    location: { href: 'https://x.com/home' },
    devicePixelRatio: dpr, innerWidth: viewportWidth, innerHeight: 100,
    scrollX: 0, scrollY: 25, scrollTo(x, y) { this.scrollX = x; this.scrollY = y; }
  };
  const sandbox = {
    window,
    console: { log() {}, error() {} },
    setTimeout: scheduleTimeout,
    document: {
      getElementById: id => id === 'image-selector-container' ? container : null,
      querySelectorAll: () => [],
      createElement: () => ({
        getContext: () => context,
        toDataURL: encode
      }),
      documentElement: { scrollWidth: width, scrollHeight: height },
      body: {}
    },
    MutationObserver: class {
      constructor(callback) { observer = this; this.callback = callback; }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    Image: class {
      constructor() {
        [this.naturalWidth, this.naturalHeight] = bitmapSize(window);
      }
      set src(value) { this.onload(); }
    },
    getComputedStyle: el => { onStyleCheck(); return { position: el.position || 'static' }; },
    PageImageSaverHelpers: helpers
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'screenshot.js' });
  return { screenshot: window.PageScreenshot, container, window, getObserver: () => observer };
}

test('full-page capture pins the initial route across strips', async () => {
  const page = loadFullPageScreenshot();
  const urls = [];
  page.screenshot.captureVisiblePart = async captureUrl => {
    urls.push(captureUrl);
    page.window.location.href = 'https://x.com/other';
    return 'data:image/png;base64,ok';
  };
  await page.screenshot.captureFullPage();
  assert.deepEqual(urls, Array(3).fill('https://x.com/home'));
});

test('full-page capture hides late fixed grandchildren before the next strip and restores them', async () => {
  const page = loadFullPageScreenshot();
  const fixed = { nodeType: 1, children: [], position: 'fixed', style: { visibility: 'visible' }, dataset: {} };
  const child = { nodeType: 1, children: [fixed], style: {}, dataset: {} };
  const root = { nodeType: 1, children: [child], style: {}, dataset: {} };
  let strips = 0;
  page.screenshot.captureVisiblePart = async () => {
    strips += 1;
    if (strips === 1) {
      page.getObserver().callback([{ type: 'childList', addedNodes: [root, child] }]);
    }
    if (strips === 2) assert.equal(fixed.style.visibility, 'hidden');
    return 'data:image/png;base64,ok';
  };

  await page.screenshot.captureFullPage();

  assert.equal(strips, 3);
  assert.equal(fixed.style.visibility, 'visible');
  assert.equal(page.getObserver().disconnected, true);
  assert.equal(page.container.style.display, '');
  assert.equal(page.window.scrollY, 25);
});

test('full-page mutation callback schedules large descendant scans in bounded batches', async () => {
  let styleChecks = 0;
  const page = loadFullPageScreenshot({ onStyleCheck: () => { styleChecks++; } });
  const root = { nodeType: 1, children: [], style: {}, dataset: {} };
  let current = root;
  for (let i = 0; i < 250; i++) {
    const child = { nodeType: 1, children: [], style: {}, dataset: {} };
    current.children.push(child);
    current = child;
  }
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => {
    if (++captures === 1) {
      page.getObserver().callback([{ type: 'childList', addedNodes: [root] }]);
      assert.ok(styleChecks <= 100, `mutation callback scanned ${styleChecks} nodes`);
    }
    return 'data:image/png;base64,ok';
  };

  await page.screenshot.captureFullPage();
  assert.equal(styleChecks, 251);
});

test('aborted full-page capture does not hide nodes from a pending scan after cleanup', async () => {
  const pendingScanTimers = [];
  const page = loadFullPageScreenshot({
    scheduleTimeout: (callback, delay) => {
      if (delay === 0) pendingScanTimers.push(callback);
      else callback();
    }
  });
  const fixed = { nodeType: 1, children: [], position: 'fixed', style: { visibility: 'visible' }, dataset: {} };
  let root = fixed;
  for (let i = 0; i < 101; i++) {
    root = { nodeType: 1, children: [root], style: {}, dataset: {} };
  }
  page.screenshot.captureVisiblePart = async () => {
    page.getObserver().callback([{ type: 'childList', addedNodes: [root] }]);
    throw new Error('capture failed');
  };

  await assert.rejects(page.screenshot.captureFullPage(), /capture failed/);
  assert.equal(fixed.style.visibility, 'visible');
  for (const callback of pendingScanTimers) callback();
  await Promise.resolve();
  assert.equal(fixed.style.visibility, 'visible');
});

test('full-page capture rejects an overwide canvas before capture and restores page state', async () => {
  const page = loadFullPageScreenshot({ width: 20000, viewportWidth: 20000 });
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => { captures++; return 'data:image/png;base64,ok'; };

  await assert.rejects(page.screenshot.captureFullPage(), /canvas width/i);

  assert.equal(captures, 0);
  assert.equal(page.getObserver().disconnected, true);
  assert.equal(page.container.style.display, '');
  assert.equal(page.window.scrollY, 25);
});

test('full-page capture rejects horizontal overflow before saving a blank right edge', async () => {
  const page = loadFullPageScreenshot({width: 200, viewportWidth: 100});
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => { captures++; return 'data:image/png;base64,ok'; };

  await assert.rejects(page.screenshot.captureFullPage(), /horizontal.*visible-area/i);

  assert.equal(captures, 0);
  assert.equal(page.getObserver().disconnected, true);
  assert.equal(page.container.style.display, '');
  assert.equal(page.window.scrollX, 0);
  assert.equal(page.window.scrollY, 25);
});

test('multipart capture splits viewport rows exactly and crops final overlap', async () => {
  const strips = [];
  const parts = [];
  const page = loadFullPageScreenshot({
    width: 1000, viewportWidth: 1015, height: 18000, dpr: 2,
    context: { drawImage(_image, ...args) { strips.push(args); } },
    encode() { return `data:image/jpeg;base64,${this.width}x${this.height}`; }
  });
  page.window.innerHeight = 7000;
  page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';

  const result = await page.screenshot.captureFullPage(async (...args) => {
    await Promise.resolve();
    parts.push(args);
  });
  assert.equal(result, undefined);
  assert.deepEqual(parts, [
    ['data:image/jpeg;base64,2000x16384', 1, 3],
    ['data:image/jpeg;base64,2000x16384', 2, 3],
    ['data:image/jpeg;base64,2000x3232', 3, 3]
  ]);
  assert.deepEqual(strips, [
    [0, 0, 2000, 14000, 0, 0, 2000, 14000],
    [0, 0, 2000, 2384, 0, 14000, 2000, 2384],
    [0, 2384, 2000, 11616, 0, 0, 2000, 11616],
    [0, 6000, 2000, 4768, 0, 11616, 2000, 4768],
    [0, 10768, 2000, 3232, 0, 0, 2000, 3232]
  ]);
  assert.equal(page.window.scrollY, 25);
});

test('fractional zoom uses decoded viewport rows for the final scroll', async () => {
  const strips = [];
  const page = loadFullPageScreenshot({
    height: 202, dpr: 1.25,
    context: { drawImage(_image, ...args) { strips.push(args); } }
  });
  page.window.innerHeight = 101;
  page.window.scrollTo = (_x, y) => { page.window.scrollY = Math.min(101, y); };
  page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';
  assert.equal(await page.screenshot.captureFullPage(), 'data:image/jpeg;base64,ok');
  assert.deepEqual(strips, [
    [0, 0, 125, 126, 0, 0, 125, 126],
    [0, 0, 125, 126, 0, 126, 125, 126],
    [0, 125, 125, 1, 0, 252, 125, 1]
  ]);
});

test('multipart capture stops on a rejected part and restores page state', async () => {
  const page = loadFullPageScreenshot({ height: 32768 });
  page.window.innerHeight = 16384;
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => { captures++; return 'data:image/png;base64,ok'; };
  await assert.rejects(page.screenshot.captureFullPage(async () => {
    throw new Error('save failed');
  }), /save failed/);
  assert.equal(captures, 1);
  assert.equal(page.getObserver().disconnected, true);
  assert.equal(page.container.style.display, '');
  assert.equal(page.window.scrollY, 25);
});

test('dense screenshots retry JPEG compression at the same dimensions', async () => {
  const attempts = [];
  const page = loadFullPageScreenshot({ encode(type, quality) {
    attempts.push([this.width, this.height, quality]);
    return quality > 0.7 ? 'A'.repeat(49 * 1024 * 1024) : 'data:image/jpeg;base64,ok';
  } });
  page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';
  assert.equal(await page.screenshot.captureFullPage(), 'data:image/jpeg;base64,ok');
  assert.deepEqual(attempts, [[100, 300, 0.85], [100, 300, 0.7]]);
});

test('full-page capture rejects empty and oversized JPEGs', async () => {
  for (const output of ['data:,', 'data:image/jpeg;base64,' + 'A'.repeat(48 * 1024 * 1024)]) {
    const page = loadFullPageScreenshot({ encode: () => output });
    page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';
    await assert.rejects(page.screenshot.captureFullPage(), /JPEG/);
  }
});

test('full-page capture reports unavailable 2D context and restores page state', async () => {
  const page = loadFullPageScreenshot({ context: null });
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => { captures++; return 'data:image/png;base64,ok'; };

  await assert.rejects(page.screenshot.captureFullPage(), /2D canvas context/i);

  assert.equal(captures, 0);
  assert.equal(page.getObserver().disconnected, true);
  assert.equal(page.container.style.display, '');
  assert.equal(page.window.scrollY, 25);
});


test('fractional zoom clamps a one-pixel width rounding mismatch without changing vertical scale', async () => {
  const page = loadFullPageScreenshot({
    width: 1094, viewportWidth: 1094, height: 300, dpr: 1.25,
    bitmapSize: () => [1367, 125],
    encode() { return `data:image/jpeg;base64,${this.width}x${this.height}`; }
  });
  page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';
  assert.equal(await page.screenshot.captureFullPage(), 'data:image/jpeg;base64,1367x375');
});

test('capture rejects changed bitmap dimensions after the first viewport', async () => {
  for (const nextSize of [[101, 100], [100, 101]]) {
    let decoded = 0;
    const page = loadFullPageScreenshot({ bitmapSize: () => ++decoded === 1 ? [100, 100] : nextSize });
    page.screenshot.captureVisiblePart = async () => 'data:image/png;base64,ok';
    await assert.rejects(page.screenshot.captureFullPage(), /viewport changed/);
    assert.equal(page.window.scrollY, 25);
  }
});

test('capture rejects scroll changes during a viewport capture', async () => {
  const page = loadFullPageScreenshot();
  let captures = 0;
  page.screenshot.captureVisiblePart = async () => {
    if (++captures === 2) page.window.scrollY--;
    return 'data:image/png;base64,ok';
  };
  await assert.rejects(page.screenshot.captureFullPage(), /viewport changed/);
  assert.equal(page.window.scrollY, 25);
});
