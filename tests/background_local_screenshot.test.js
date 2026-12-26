const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const helpers = require('../extension_helpers.js');

function chromeEvent(listeners = []) {
  return {
    addListener(listener) {
      listeners.push(listener);
    },
    removeListener(listener) {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    }
  };
}

test('processScreenshot waits past five seconds for a local download when cloud storage is invalid', async () => {
  const listeners = [];
  const downloads = [];
  const openedTabs = [];
  const responses = [];
  const notices = [];
  const logs = [];
  const downloadChanges = [];
  const timeouts = new Map();
  const completeDownload = id =>
    downloadChanges.slice().forEach(listener => listener({id, state: {current: 'complete'}}));
  let autoCompleteDownloads = false;
  const settings = {
    useS3: true,
    s3: {
      region: '', bucketName: '', folderPath: '', makePublic: false
    },
    r2: {
      accountId: '', bucketName: '', folderPath: '', useApiToken: false,
      makePublic: false
    },
    local: {
      enabled: true,
      subfolderPerDomain: true,
      saveJson: true,
      baseFolder: 'Gold Evidence'
    },
    retry: { enabled: true, maxRetries: 3, showNotification: true },
    preserveFilenames: true,
    addMetadata: true,
    maxConcurrentUploads: 3,
    minFileSize: 0,
    useDomainFolders: true,
    progressUpdateInterval: 5
  };
  settings.receiver = {enabled: true, url: 'http://127.0.0.1:8765'};
  const credentials = {s3: {accessKeyId: 'fixture-s3-key', secretAccessKey: 'fixture-s3-secret'},
    r2: {accessKeyId: 'fixture-r2-key', secretAccessKey: 'fixture-r2-secret', apiToken: 'fixture-r2-token'},
    receiver: {url: settings.receiver.url, token: 'must-not-log-receiver-token'}};
  const sandbox = {
    PageImageSaverHelpers: helpers,
    PageImageSaverTakeover: require('../takeover_runner.js'),
    Blob,
    URL,
    Uint8Array,
    ArrayBuffer,
    atob,
    btoa,
    decodeURIComponent,
    navigator: { userAgent: 'Chrome' },
    console: { log(...items) { logs.push(items); }, warn() {}, error() {} },
    setTimeout(fn, ms) {
      const id = Symbol();
      timeouts.set(id, {fn, ms});
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    chrome: {
      runtime: {
        onMessage: chromeEvent(listeners),
        onInstalled: chromeEvent(),
        onStartup: chromeEvent(),
        lastError: null
      },
      webRequest: {onCompleted: chromeEvent(), onBeforeRedirect: chromeEvent(), onErrorOccurred: chromeEvent()},
      alarms: {onAlarm: chromeEvent(), create() {}},
      storage: {
        sync: {
          get: (_key, callback) => callback({imageUploaderSettings: settings}),
        },
        local: {
          get: (_key, callback) => callback({imageUploaderCredentials: {credentials}, failedUploads: []}),
          set: (_value, callback) => { if (callback) callback(); }
        },
        onChanged: chromeEvent()
      },
      contextMenus: {
        removeAll: callback => callback(),
        create() {},
        onClicked: chromeEvent()
      },
      notifications: { create: notice => notices.push(notice) },
      action: { onClicked: chromeEvent() },
      commands: { onCommand: chromeEvent() },
      scripting: { executeScript: () => Promise.resolve([]) },
      tabs: {
        onRemoved: {addListener() {}}, onUpdated: {addListener() {}},
        create: tab => openedTabs.push(tab),
        sendMessage() {},
        query() {},
        captureVisibleTab() {}
      },
      downloads: {
        onChanged: chromeEvent(downloadChanges),
        search: (query, callback) => callback([{
          filename: '/tmp/Downloads/' + downloads[query.id - 1].filename
        }]),
        download: (request, callback) => {
          downloads.push(request);
          const id = downloads.length;
          callback(id);
          if (autoCompleteDownloads) setImmediate(() => completeDownload(id));
        }
      }
    }
  };
  sandbox.globalThis = sandbox;

  const backgroundPath = path.join(__dirname, '..', 'background.js');
  const source = fs.readFileSync(backgroundPath, 'utf8')
    .replace("import './extension_helpers.js';", '')
    .replace("import './receiver_transport.js';", '')
    .replace("import './takeover_runner.js';", '')
    .replace("import {putCloudObject} from './cloud_upload.mjs';", '');
  vm.runInNewContext(source, sandbox, { filename: backgroundPath });

  const message = {
    action: 'processScreenshot',
    screenshot: 'data:image/png;base64,YQ==',
    filename: 'product.png',
    metadata: { url: 'https://shop.example.com/products/one' }
  };
  for (const listener of listeners) {
    listener(message, { tab: { id: 1, windowId: 1 } }, response => responses.push(response));
  }

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedTabs.length, 0);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, 'Gold Evidence/shop.example.com/product.png');
  for (const {fn, ms} of timeouts.values()) if (ms <= 5000) fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(responses, []);
  completeDownload(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(responses)), [
    { success: true, url: 'File saved' }
  ]);
  sandbox.downloadImage = async () => new Blob(['image'], {type: 'image/png'});
  autoCompleteDownloads = true;
  const imageResult = await sandbox.processImage({url: 'https://shop.example.com/product.png'},
    {url: 'https://shop.example.com/products/one'});
  assert.equal(imageResult.success, true);
  assert.doesNotMatch(JSON.stringify(logs), /must-not-log-receiver-token|fixture-s3-|fixture-r2-/);

  for (const listener of listeners) {
    listener({ action: 'captureFailureNotice', reason: 'automatic product gallery readiness timeout' },
      { tab: { id: 1, windowId: 1 } }, () => {});
  }
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /gallery readiness timeout/);
});

test('screenshot strips verify the active sender tab and discard a strip captured during a switch', async () => {
  const activations = [];
  const updates = [];
  const url = 'https://shop.example.test/page';
  const sender = {tab: {id: 1, windowId: 10}, frameId: 0, url};
  let active = {id: 1, url};
  let captures = 0;
  let duringCapture = () => {};
  const chrome = {
    runtime: {lastError: null},
    tabs: {
      onActivated: chromeEvent(activations),
      onUpdated: chromeEvent(updates),
      query(options, callback) {
        assert.equal(options.windowId, 10);
        assert.equal(options.active, true);
        callback([active]);
      },
      captureVisibleTab(windowId, _options, callback) {
        assert.equal(windowId, 10);
        captures++;
        duringCapture();
        callback('data:image/png;base64,YQ==');
      }
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const sandbox = {chrome, PageImageSaverHelpers: helpers};
  vm.createContext(sandbox);
  for (const [from, to] of [
    ['function chromeCallback', 'async function takeoverTabComplete'],
    ['function takeoverSameUrl', 'async function takeoverOwnedTab'],
    ['async function captureSenderVisibleTab', '// Handle image save requests']
  ]) vm.runInContext(source.slice(source.indexOf(from), source.indexOf(to)), sandbox);
  const capture = () => sandbox.captureSenderVisibleTab(sender);

  assert.equal((await capture()).dataUrl, 'data:image/png;base64,YQ==');
  active = {id: 2, url};
  await assert.rejects(capture, /active tab or page changed/);
  assert.equal(captures, 1);

  active = {id: 1, url};
  duringCapture = () => {
    activations.forEach(listener => listener({tabId: 2, windowId: 10}));
    activations.forEach(listener => listener({tabId: 1, windowId: 10}));
  };
  await assert.rejects(capture, /active tab or page changed/);
  duringCapture = () => updates.forEach(listener => listener(1, {status: 'loading'}));
  await assert.rejects(capture, /active tab or page changed/);
  assert.equal(captures, 3);

  // After pushState, Chromium can still report the original sender.url.
  const post = url + '/post';
  active.url = sender.tab.url = post;
  duringCapture = () => {};
  const capturePost = () => sandbox.captureSenderVisibleTab(sender, post);
  assert.equal((await capturePost()).dataUrl, 'data:image/png;base64,YQ==');
  await assert.rejects(capture, /active tab or page changed/); // Legacy message.
  sender.tab.url = url;
  await assert.rejects(capturePost, /active tab or page changed/);
  active.url = url; // A later strip after navigating back.
  await assert.rejects(capturePost, /active tab or page changed/);
  assert.equal(captures, 4);

  active.url = sender.tab.url = post;
  duringCapture = () => { active.url = url; };
  await assert.rejects(capturePost, /active tab or page changed/);
  assert.equal(captures, 5);
  assert.deepEqual(activations, []);
  assert.deepEqual(updates, []);
});

test('screenshot UI requires a definitive success and displays runtime message errors', async () => {
  const notices = [];
  let reply;
  const runtime = {lastError: null, sendMessage(_message, callback) { callback(reply); }};
  const source = fs.readFileSync(path.join(__dirname, '..', 'screenshot.js'), 'utf8');
  const sandbox = {window: {location: {href: 'https://shop.example.test/page'}},
    document: {title: 'Page'}, chrome: {runtime}};
  vm.runInNewContext(source, sandbox);
  const screenshot = sandbox.window.PageScreenshot;
  screenshot.showSavingNotification = () => {};
  screenshot.showCompletionNotification = (...args) => notices.push(args);

  screenshot.captureVisiblePart = async () => 'data:image/png;base64,YQ==';
  reply = {success: true, provisional: true};
  await screenshot.initiateScreenshot(false);
  assert.equal(notices[0][0], false);
  assert.match(notices[0][2], /completion was not confirmed/);
  reply = {success: true, url: 'File saved'};
  await screenshot.initiateScreenshot(false);
  assert.deepEqual(notices[1], [true, 'File saved']);
  reply = undefined;
  runtime.lastError = {message: 'The message port closed'};
  await screenshot.initiateScreenshot(false);
  assert.deepEqual(notices[2], [false, null, 'The message port closed']);
});

test('selected image reports incomplete evidence when its JSON sidecar and cloud upload fail', async () => {
  const downloads = [];
  const listeners = [];
  const completionMessages = [];
  const downloadChanges = [];
  const settings = {
    useS3: true,
    s3: { region: '', bucketName: 'sample-bucket', folderPath: '', makePublic: false },
    r2: { accountId: '', bucketName: '', folderPath: '', useApiToken: false, makePublic: false },
    local: { enabled: true, subfolderPerDomain: true, saveJson: true, baseFolder: 'Gold Evidence' },
    retry: { enabled: false, maxRetries: 3, showNotification: true },
    preserveFilenames: true, addMetadata: true, maxConcurrentUploads: 3,
    minFileSize: 0, useDomainFolders: true, progressUpdateInterval: 5
  };
  let cloudAttempts = 0;
  const sandbox = {
    putCloudObject: async () => {
      cloudAttempts++;
      throw new Error('S3 upload failed (HTTP 500)');
    },
    PageImageSaverHelpers: helpers, PageImageSaverTakeover: require('../takeover_runner.js'),
    Blob, URL, Uint8Array, ArrayBuffer, atob, btoa, decodeURIComponent,
    navigator: { userAgent: 'Chrome' },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 1, clearTimeout() {},
    fetch: async () => ({ ok: true, blob: async () => new Blob(['image'], { type: 'image/jpeg' }) }),
    createImageBitmap: async () => ({ width: 100, height: 200, close() {} }),
    chrome: {
      runtime: { onMessage: chromeEvent(listeners), onInstalled: chromeEvent(),
        onStartup: chromeEvent(), lastError: null },
      webRequest: {onCompleted: chromeEvent(), onBeforeRedirect: chromeEvent(), onErrorOccurred: chromeEvent()},
      alarms: {onAlarm: chromeEvent(), create() {}},
      storage: {
        sync: {
          get: (_key, callback) => callback({imageUploaderSettings: settings}),
        },
        local: { get: (_key, callback) => callback({ failedUploads: [], imageUploaderCredentials: {credentials: {s3: {accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret'}}} }), set: (_value, callback) => { if (callback) callback(); } },
        onChanged: chromeEvent()
      },
      contextMenus: { removeAll: callback => callback(), create() {}, onClicked: chromeEvent() },
      notifications: { create() {} },
      action: { onClicked: chromeEvent() },
      commands: { onCommand: chromeEvent() },
      scripting: { executeScript: () => Promise.resolve([]) },
      tabs: {
        onRemoved: {addListener() {}}, onUpdated: {addListener() {}},
        create() {}, query() {}, captureVisibleTab() {},
        sendMessage: (_tabId, message, callback) => {
          if (message.action === 'uploadComplete') completionMessages.push(message);
          if (callback) callback({ received: true });
        }
      },
      downloads: {
        onChanged: chromeEvent(downloadChanges),
        search: (query, callback) => callback([{
          filename: '/tmp/Downloads/' + downloads[query.id - 1]
        }]),
        download: (request, callback) => {
          downloads.push(request.filename);
          if (request.filename.endsWith('.json')) {
            sandbox.chrome.runtime.lastError = { message: 'disk write failed' };
            callback(undefined);
            sandbox.chrome.runtime.lastError = null;
          } else {
            const id = downloads.length;
            callback(id);
            setImmediate(() => downloadChanges.slice().forEach(listener =>
              listener({id, state: {current: 'complete'}})));
          }
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  const backgroundPath = path.join(__dirname, '..', 'background.js');
  const source = fs.readFileSync(backgroundPath, 'utf8')
    .replace("import './extension_helpers.js';", '')
    .replace("import './receiver_transport.js';", '')
    .replace("import './takeover_runner.js';", '')
    .replace("import {putCloudObject} from './cloud_upload.mjs';", '');
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: backgroundPath });

  const result = await vm.runInContext(
    "getCurrentSettings().then(() => processImage({ url: 'https://shop.example.com/one.jpg' }, { url: 'https://shop.example.com/products/one', title: 'One' }))",
    context
  );

  assert.deepEqual(downloads, [
    'Gold Evidence/shop.example.com/one.jpg',
    'Gold Evidence/shop.example.com/one.json'
  ]);
  assert.equal(result.success, false);
  assert.equal(result.nonRetryable, true);
  assert.match(result.error, /JSON sidecar.*disk write failed/i);
  assert.match(result.error, /image.*saved/i);
  assert.equal(result.results[0].fullPath, 'Gold Evidence/shop.example.com/one.jpg');
  assert.equal(cloudAttempts, 1);

  const request = {
    action: 'saveImages',
    images: [{ url: 'https://shop.example.com/one.jpg' }],
    sourceUrl: 'https://shop.example.com/products/one',
    pageTitle: 'One'
  };
  for (const listener of listeners) listener(request, { tab: { id: 1 } }, () => {});
  for (let i = 0; i < 5 && !completionMessages.length; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.equal(completionMessages.length, 1);
  assert.equal(completionMessages[0].success, false);
  assert.equal(completionMessages[0].count, 0);
  assert.equal(completionMessages[0].failures, 1);
  assert.equal(completionMessages[0].failedUrls.length, 0);
  assert.equal(completionMessages[0].incompleteEvidence[0].savedImagePath,
    'Gold Evidence/shop.example.com/one.jpg');
  assert.match(completionMessages[0].error, /JSON sidecar/i);
  assert.doesNotMatch(completionMessages[0].error, /retry to complete evidence/i);
  assert.equal(cloudAttempts, 2);
});

test('multipart screenshot stops at an unconfirmed save and reports completed parts', async () => {
  const notices = [];
  const requests = [];
  const runtime = {sendMessage(message, callback) {
    requests.push(message);
    callback(requests.length === 1 ? {success: true} : {success: false, error: 'Disk full'});
  }};
  const sandbox = {window: {location: {href: 'https://x.com/home'}}, document: {title: 'Page'}, chrome: {runtime}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'screenshot.js'), 'utf8'), sandbox);
  const screenshot = sandbox.window.PageScreenshot;
  screenshot.showSavingNotification = () => {};
  screenshot.showCompletionNotification = (...args) => notices.push(args);
  screenshot.captureFullPage = async save => {
    for (let i = 1; i <= 3; i++) await save('data:image/jpeg;base64,YQ==', i, 3);
  };
  await screenshot.initiateScreenshot();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].action, 'processScreenshot');
  assert.equal(requests[0].metadata.captureType, 'full_page');
  assert.deepEqual(notices, [[false, null, 'Saved 1 of 3 parts. Disk full']]);
});
