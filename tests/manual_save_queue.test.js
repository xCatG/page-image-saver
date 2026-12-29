const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const PageImageSaverHelpers = require('../extension_helpers.js');

const readSource = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const content = readSource('content_script.js');
const background = readSource('background.js');
const imageUrl = name => `https://cdn.example.test/${name}.jpg?width=1200`;
const quiet = {log() {}, debug() {}, error() {}, warn() {}};

test('manual selection checks dimensions locally and keeps already-sent images for feedback', () => {
  const saved = {url: imageUrl('saved'), type: 'img', naturalWidth: 40, naturalHeight: 40};
  const tiny = {...saved, url: imageUrl('tiny')};
  const unknown = {url: imageUrl('unknown'), type: 'img'};
  const large = {...unknown, url: imageUrl('large'), naturalWidth: 1200, naturalHeight: 800};
  const forbidden = () => assert.fail('local selection made a network request');
  const scope = {alreadyUploadedUrls: new Set([saved.url]), fetch: forbidden, Image: forbidden};
  vm.runInNewContext(content.slice(content.indexOf('function filterManualSaveImages('),
    content.indexOf('// UI to show found images')), scope);
  assert.deepEqual(Array.from(scope.filterManualSaveImages([saved, tiny, unknown, null, large])),
    [saved, unknown, large]);
});

function runSaveQueue(statusByName, selectedNames, {sourceUrl = 'https://shop.example.test/',
  images = selectedNames.map(name => ({url: imageUrl(name), type: 'img'}))} = {}) {
  let backgroundListener;
  let contentListener;
  const fetches = [];
  const saved = [];
  const logs = [];
  const notices = [];
  const state = new Set(images.map(image => image.url));
  const contentScope = {
    alreadyUploadedUrls: state, console: quiet, setTimeout: () => 0, clearTimeout() {},
    document: {getElementById: () => null}, updateProgressIndicator() {},
    showCompletionNotification: (...notice) => notices.push(notice),
    chrome: {runtime: {onMessage: {addListener(listener) { contentListener = listener; }}}}
  };
  vm.runInNewContext(content.slice(content.indexOf('let progressListenerActive'),
    content.indexOf('// Function to save images to your storage')), contentScope);
  contentScope.ensureProgressListener();

  const completion = new Promise(resolve => {
    const scope = {
      URL, Blob, PageImageSaverHelpers, clearTimeout() {}, setTimeout: () => 0, debugLog() {},
      console: {...quiet, error: (...args) => logs.push(args)},
      requireSettingsReady: async () => {},
      CONFIG: {maxConcurrentUploads: 2, minFileSize: 5, local: {enabled: true, saveJson: true}},
      isConfigValid: () => false,
      getFilename: url => new URL(url).pathname.slice(1),
      fetch: async (url, options) => {
        fetches.push({url, method: options.method || 'GET'});
        const name = new URL(url).pathname.slice(1, -4);
        const status = statusByName[url] || statusByName[name] || 200;
        return {ok: status >= 200 && status < 300, status, statusText: status === 404 ? '<fixture>' : '',
          blob: async () => {
            assert.ok(status === 200 || status === 206);
            if (url.endsWith('.mp4')) return new Blob(['fixture video'], {type: 'video/mp4'});
            if (name === 'tiny') return new Blob(['x'], {type: 'image/jpeg'});
            return new Blob(['fixture bytes'], {type: name === 'html' ? 'text/html' : 'image/jpeg'});
          }};
      },
      createImageBitmap: async () => ({width: 1200, height: 800, close() {}}),
      saveToDownloads: async (blob, filename) => {
        saved.push({filename, blob});
        const success = filename !== 'sidecar.json';
        return {success, type: 'local', fullPath: filename, error: success ? undefined : 'fixture failed'};
      },
      chrome: {
        runtime: {onMessage: {addListener(listener) { backgroundListener = listener; }}},
        tabs: {sendMessage(tabId, message, reply) {
          contentListener(message, {}, reply);
          if (message.action === 'uploadComplete') resolve(message);
        }},
        notifications: {create() { assert.fail('Unexpected fallback notification'); }}
      }
    };
    vm.runInNewContext(background.slice(background.indexOf('function readPreloadedImageDimensions('),
      background.indexOf('// Generate a valid filename from URL')), scope);
    assert.equal(backgroundListener({action: 'saveImages', sourceUrl, images},
      {tab: {id: 9}}, () => {}), true);
  });
  return {completion, fetches, saved, state, notices, logs};
}

for (const status of [403, 429]) {
  test(`HTTP ${status} stops the queue and releases failed and unattempted URLs`, async () => {
    const {completion, fetches, saved, state, notices, logs} = runSaveQueue({blocked: status},
      ['good', 'blocked', 'later', 'other']);
    const message = await completion;
    assert.deepEqual(fetches, ['good', 'blocked'].map(name => ({url: imageUrl(name), method: 'GET'})));
    assert.deepEqual(saved.map(file => file.filename), ['good.jpg', 'good.json']);
    assert.match(logs[0][1].message, new RegExp(`Failed to download image: HTTP ${status}$`));
    assert.equal(message.success, false);
    assert.equal(message.count, 1);
    assert.equal(message.stoppedStatus, status);
    assert.deepEqual(Array.from(message.unattemptedUrls), ['later', 'other'].map(imageUrl));
    assert.deepEqual([...state], [imageUrl('good')]);
    assert.equal(notices[0][0], 1);
    assert.match(notices[0][2], new RegExp(`Save queue stopped after HTTP ${status}`));
    assert.equal(notices[0][6], true);
  });
}

test('other HTTP failures continue and completion retains validation, successes, and sidecar evidence', async () => {
  const names = ['missing', 'sidecar', 'tiny', 'html', 'good'];
  const {completion, fetches, saved, state} = runSaveQueue({missing: 404}, names);
  const message = await completion;
  assert.deepEqual(fetches, names.map(name => ({url: imageUrl(name), method: 'GET'})));
  assert.equal(message.count, 1);
  assert.equal(message.skipped, 2);
  assert.equal(message.failures, 2);
  assert.equal(message.stoppedStatus, null);
  assert.deepEqual(Array.from(message.failedUrls), [imageUrl('missing')]);
  assert.equal(message.incompleteEvidence[0].savedImagePath, 'sidecar.jpg');
  assert.match(message.error, /HTTP status: 404/);
  assert.match(message.error, /sidecar evidence is incomplete/);
  assert.doesNotMatch(message.error, /<fixture>/);
  assert.equal(state.has(imageUrl('sidecar')), true);
  assert.equal(state.has(imageUrl('good')), true);
  assert.equal(state.has(imageUrl('missing')), false);
  const goodSidecar = JSON.parse(await saved.find(file => file.filename === 'good.json').blob.text());
  assert.equal(goodSidecar.naturalWidth, 1200);
  assert.equal(goodSidecar.url, imageUrl('good'));
});

test('a stopped queue releases only pending deduplicated renditions', async () => {
  const site = 'https://www.agentprovocateur.com';
  const original = `${site}/static/media/catalog/product/a/p/good.jpg`;
  const small = `${site}/tco-images/unsafe/400x500/${original}`;
  const large = `${site}/tco-images/unsafe/1200x1500/${original}`;
  const blocked = imageUrl('blocked');
  const later = imageUrl('later');
  const {completion, state, fetches} = runSaveQueue({blocked: 429}, [], {
    sourceUrl: `${site}/us_en/bra`,
    images: [
      {url: small, width: 400, height: 500},
      {url: large, width: 1200, height: 1500},
      {url: blocked},
      {url: later}
    ]
  });
  const message = await completion;
  assert.deepEqual(fetches.map(entry => entry.url), [large, blocked]);
  assert.deepEqual(Array.from(message.unattemptedUrls), [later]);
  assert.deepEqual([...state], [small, large]);
});

test('a stopped queue releases both variants of a group it never reached', async () => {
  const site = 'https://www.agentprovocateur.com';
  const original = `${site}/static/media/catalog/product/a/p/later.jpg`;
  const small = `${site}/tco-images/unsafe/400x500/${original}`;
  const large = `${site}/tco-images/unsafe/1200x1500/${original}`;
  const blocked = imageUrl('blocked');
  const {completion, state, fetches} = runSaveQueue({blocked: 429}, [], {
    sourceUrl: `${site}/us_en/bra`,
    images: [
      {url: blocked},
      {url: small, width: 400, height: 500},
      {url: large, width: 1200, height: 1500}
    ]
  });
  const message = await completion;
  assert.deepEqual(fetches.map(entry => entry.url), [blocked]);
  assert.deepEqual(new Set(message.unattemptedUrls), new Set([small, large]));
  assert.deepEqual([...state], []);
});

test('a stop releases the failed rendition and the unattempted alias in its group', async () => {
  const site = 'https://www.agentprovocateur.com';
  const original = `${site}/static/media/catalog/product/a/p/blocked.jpg`;
  const small = `${site}/tco-images/unsafe/400x500/${original}`;
  const large = `${site}/tco-images/unsafe/1200x1500/${original}`;
  const {completion, state, fetches} = runSaveQueue({[large]: 403}, [], {
    sourceUrl: `${site}/us_en/bra`,
    images: [
      {url: small, width: 400, height: 500},
      {url: large, width: 1200, height: 1500}
    ]
  });
  const message = await completion;
  assert.deepEqual(fetches.map(entry => entry.url), [large]);
  assert.deepEqual(Array.from(message.failedUrls), [large]);
  assert.deepEqual(Array.from(message.unattemptedUrls), [small]);
  assert.deepEqual([...state], []);
});

test('manual X video saves the MP4 and sidecar and rejects an HTML response', async () => {
  const url = 'https://video.twimg.com/tweet_video/example.mp4';
  const images = [{type: 'video', url}, {type: 'video', url: imageUrl('html')}];
  const {completion, saved} = runSaveQueue({}, [], {sourceUrl: 'https://x.com/example/status/123', images});
  assert.equal((await completion).count, 1);
  assert.deepEqual(saved.map(item => item.filename), ['tweet_video/example.mp4', 'tweet_video/example.json']);
  assert.equal(await saved[0].blob.text(), 'fixture video');
  assert.equal(JSON.parse(await saved[1].blob.text()).contentType, 'video/mp4');
});

test('a playback range is not a complete MP4 download', async () => {
  const url = 'https://video.twimg.com/tweet_video/partial.mp4';
  const {completion, saved, logs} = runSaveQueue({[url]: 206}, [],
    {sourceUrl: 'https://x.com/example/status/123', images: [{type: 'video', url}]});
  assert.equal((await completion).count, 0);
  assert.deepEqual(saved, []);
  assert.match(logs[0][1].message, /HTTP 206/);
});
