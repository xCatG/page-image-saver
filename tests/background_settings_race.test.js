const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const receiver = {enabled: true, url: 'http://127.0.0.1:8765', token: 'test-token'};
const productUrl = 'https://shop.example.test/bra-black';

function bridge(status = 'running') {
  const startup = [];
  const installed = [];
  const settingsChanges = [];
  const createdTabs = [];
  const scheduled = [];
  const alarms = [];
  const clearedAlarms = [];
  const notices = [];
  const runtimeMessages = [];
  const requests = [];
  const errors = [];
  let releaseSettings;
  let synced;
  let syncLoaded = false;
  const stored = {catalogTakeoverRun: {
    version: 1, generation: 2, status, domain: 'shop.example.test',
    config: {takeover: {intervalMs: 10000}},
    listings: {queue: [], visited: [], discoveryComplete: true},
    products: [{url: productUrl, status: 'captured', identity: {
      domain: 'shop.example.test', product_url: productUrl,
      color_key: 'url', selected_color: null}}],
    current: null, lastNavigationStarted: null, loadFailures: {}
  }};
  const event = listeners => ({addListener(fn) { listeners.push(fn); }});
  const passive = () => ({addListener() {}, removeListener() {}});
  const chrome = {
    runtime: {id: 'test-extension', getURL: path => 'chrome-extension://test-extension/' + path,
      lastError: null, onMessage: event(runtimeMessages),
      onInstalled: event(installed), onStartup: event(startup)},
    webRequest: {onCompleted: passive(), onBeforeRedirect: passive(), onErrorOccurred: passive()},
    alarms: {onAlarm: event(alarms), create(name, options) {scheduled.push({name,options});},
      clear(name) {clearedAlarms.push(name);}},
    storage: {
      sync: {
        get(_key, callback) {
          if (syncLoaded) callback(synced);
          else releaseSettings = callback;
        },
        set(value, callback) { synced = value; callback(); }
      },
      local: {get(key, callback) { callback({[key]: stored[key]}); },
        set(value, callback) { Object.assign(stored, value); callback?.(); }},
      session: {get(_key, callback) { callback({}); }},
      onChanged: event(settingsChanges)
    },
    notifications: {create(notice) {notices.push(notice);}},
    contextMenus: {removeAll(callback) { callback(); }, create() {}, onClicked: passive()},
    action: {onClicked: passive()}, commands: {onCommand: passive()},
    scripting: {executeScript: async () => []},
    tabs: {onRemoved: passive(), onUpdated: passive(),
      create(details, callback) { createdTabs.push(details); callback?.({id:42,url:details.url}); },
      get(id, callback) { callback({id,url:createdTabs.at(-1)?.url,status:'complete'}); },
      sendMessage(_id,_message,callback) { callback({success:true,page:{kind:'challenge',error:'fixture stopped after navigation'}}); },
      query() {}, captureVisibleTab() {}},
    downloads: {search(_query, callback) { callback([]); }}
  };
  const sandbox = {chrome, URL, Date, Promise, Blob, Uint8Array, ArrayBuffer, atob, btoa,
    putCloudObject: async () => { throw new Error('S3 upload request failed'); },
    navigator: {userAgent: 'Chrome'},
    PageImageSaverHelpers: require('../extension_helpers.js'),
    PageImageSaverReceiverTransport: require('../receiver_transport.js'),
    PageImageSaverTakeover: require('../takeover_runner.js'),
    fetch: async url => {
      requests.push(url);
      return {ok: true, status: 200,
        json: async () => ({complete: true, captured_at: '2026-09-29T12:00:00Z'})};
    },
    console: {log() {}, warn() {}, error(error) { errors.push(error); }},
    setTimeout() { return 1; }, clearTimeout() {}
  };
  sandbox.globalThis = sandbox;
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8')
    .replace("import './extension_helpers.js';", '')
    .replace("import './receiver_transport.js';", '')
    .replace("import './takeover_runner.js';", '')
    .replace("import {putCloudObject} from './cloud_upload.mjs';", '');
  vm.runInNewContext(source, sandbox, {filename: 'background.js'});
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return {chrome, stored, startup, installed, scheduled, alarms, requests, errors, flush, settingsChanges, createdTabs,
    clearedAlarms, notices,
    send(message, sender = {tab: {id: 8}}) {
      return new Promise(resolve => {
        for (const listener of runtimeMessages) {
          if (listener(message, sender, resolve) === true) return;
        }
        resolve(null);
      });
    },
    capture() {
      return this.send({action: 'captureProductLocal', payload: {
        identity: {domain: 'shop.example.test', product_url: productUrl,
          color_key: 'url', selected_color: null}}});
    },
    loadSettings(receiverSettings = receiver, preferences = {}) {
      synced = {imageUploaderSettings: {...preferences, receiver: receiverSettings}};
      if (syncLoaded) settingsChanges[0]({imageUploaderSettings: {newValue: synced.imageUploaderSettings}}, 'sync');
      else {
        syncLoaded = true;
        releaseSettings(synced);
      }
    },
    failSettings() {
      chrome.runtime.lastError = {message: 'injected storage details'};
      releaseSettings({});
      chrome.runtime.lastError = null;
      syncLoaded = true;
      synced = {};
    }};

}

for (const trigger of ['startup', 'alarm']) {
  test(`${trigger} waits for receiver settings before re-verifying saved capture`, async () => {
    const b = bridge();
    if (trigger === 'startup') b.startup[0]();
    else b.alarms[0]({name: 'catalog-takeover-step'});
    await b.flush();
    assert.equal(b.stored.catalogTakeoverRun.products[0].status, 'captured');
    assert.deepEqual(b.requests, []);
    b.loadSettings();
    await b.flush();
    assert.equal(b.stored.catalogTakeoverRun.products[0].status, 'captured');
    assert.equal(b.stored.catalogTakeoverRun.status, 'complete');
    assert.equal(b.requests.length, 1);
    assert.equal(b.errors.length, 0);
  });
}

test('sync storage failure settles the gate without changing saved capture evidence', async () => {
  const b = bridge();
  b.startup[0]();
  await b.flush();
  b.failSettings();
  await b.flush();
  assert.equal(b.stored.catalogTakeoverRun.products[0].status, 'captured');
  assert.deepEqual(b.requests, []);
  assert.match(String(b.errors[0]), /Settings storage unavailable \(sync get\)/);
});

test('manual product capture waits for persisted receiver settings', async () => {
  const b = bridge();
  let response;
  const pending = b.capture().then(value => { response = value; });
  await b.flush();
  assert.equal(response, undefined);
  assert.deepEqual(b.requests, []);
  b.loadSettings();
  await pending;
  assert.equal(response.success, true);
  assert.equal(response.storage, 'receiver');
  assert.equal(b.requests.length, 1);
  await b.flush();
});

for (const status of ['running','paused']) test(`worker boot and duplicate update notifications recover ${status} once`,async()=>{
 const b=bridge(status);b.stored.catalogTakeoverRun.current={phase:'product',url:productUrl,binding:{documentId:'dead'}};
 b.installed[0]({reason:'update'});b.startup[0]();b.installed[0]({reason:'update'});
 await b.flush();b.loadSettings();await b.flush();
 assert.equal(b.errors.length,0);
 if(status==='running') {
  assert.equal(b.stored.catalogTakeoverRun.status,'complete');
  assert.equal(b.stored.catalogTakeoverRun.generation,3);
  assert.equal(b.stored.catalogTakeoverRun.current,null);
  assert.equal(b.requests.length,1);
  assert.equal(b.scheduled.length,1);
 } else {
  assert.equal(b.stored.catalogTakeoverRun.status,'paused');assert.equal(b.stored.catalogTakeoverRun.generation,2);
  assert.equal(b.requests.length,0);assert.equal(b.scheduled.length,0);
 }
});
test('worker boot alone resumes a running saved run',async()=>{
 const b=bridge();await b.flush();b.loadSettings();await b.flush();
 assert.equal(b.stored.catalogTakeoverRun.status,'complete');assert.equal(b.requests.length,1);
});

test('a restored settings value allows boot recovery to retry after storage failure',async()=>{
 const b=bridge();await b.flush();b.failSettings();await b.flush();
 assert.equal(b.stored.catalogTakeoverRun.status,'running');assert.equal(b.requests.length,0);
 b.loadSettings();
 b.alarms[0]({name:'catalog-takeover-step'});await b.flush();
 assert.equal(b.stored.catalogTakeoverRun.status,'complete');assert.equal(b.requests.length,1);
});

for(const status of ['running','paused'])test(`worker boot ${status} pending queue opens only an authorized running tab`,async()=>{
 const b=bridge(status);b.stored.catalogTakeoverRun.products[0]={url:productUrl,status:'pending'};
 b.stored.catalogTakeoverRun.current={phase:'product',url:productUrl,binding:{documentId:'dead'}};
 await b.flush();b.loadSettings();await b.flush();
 assert.equal(b.errors.length,0);assert.equal(b.createdTabs.length,status==='running'?1:0);
 if(status==='running') {
  assert.equal(b.createdTabs[0].url,productUrl);assert.equal(b.createdTabs[0].active,false);
  assert.equal(b.stored.catalogTakeoverRun.status,'paused');
  assert.match(b.stored.catalogTakeoverRun.reason,/fixture stopped after navigation/);
 } else assert.equal(b.stored.catalogTakeoverRun.status,'paused');
});

for (const trigger of ['worker boot', 'alarm']) {
  test(`${trigger} pauses saved capture before navigation when the receiver token is missing`, async () => {
    const b = bridge(trigger === 'alarm' ? 'paused' : 'running');
    await b.flush();
    if (trigger === 'alarm') {
      b.loadSettings();
      await b.flush();
    }
    const pending = {url: productUrl, status: 'pending'};
    Object.assign(b.stored.catalogTakeoverRun, {status: 'running', mode: 'capture',
      products: [pending], consecutiveFailures: 1});
    if (trigger === 'alarm') {
      const oldValue = b.stored.imageUploaderCredentials;
      b.stored.imageUploaderCredentials = undefined;
      b.settingsChanges[0]({imageUploaderCredentials: {oldValue}}, 'local');
      b.alarms[0]({name: 'catalog-takeover-step'});
    } else {
      b.loadSettings({enabled: true, url: receiver.url});
    }
    await b.flush();
    const run = b.stored.catalogTakeoverRun;
    assert.equal(run.status, 'paused');
    assert.match(run.reason, /enter a valid receiver token.*extension settings on this device/i);
    assert.deepEqual(run.products, [{url: productUrl, status: 'pending'}]);
    assert.equal(run.consecutiveFailures, 1);
    assert.deepEqual(b.createdTabs, []);
    assert.deepEqual(b.requests, []);
    assert.deepEqual(b.clearedAlarms, ['catalog-takeover-step']);
    assert.equal(b.notices[0].message, run.reason);
    assert.deepEqual(b.errors, []);
  });
}

for (const mode of ['discovery', 'capture-discovery']) {
  test(`worker boot can navigate a saved ${mode} run without receiver credentials`, async () => {
    const b = bridge();
    Object.assign(b.stored.catalogTakeoverRun, {mode, products: [{url: productUrl, status: 'pending'}]});
    const listing = 'https://shop.example.test/listing';
    if (mode === 'discovery') b.stored.catalogTakeoverRun.listings.queue = [listing];
    await b.flush();
    b.loadSettings({enabled: mode === 'discovery', url: receiver.url});
    await b.flush();
    assert.equal(b.createdTabs.length, 1);
    assert.equal(b.createdTabs[0].url, mode === 'discovery' ? listing : productUrl);
    assert.deepEqual(b.requests, []);
    assert.deepEqual(b.errors, []);
  });
}

test('cloud-only screenshot reports when quota prevents a retry from being queued', async () => {
  const b = bridge('paused');
  b.stored.imageUploaderCredentials = {credentials: {s3: {
    accessKeyId: 'fixture-key', secretAccessKey: 'fixture-secret'}}};
  const set = b.chrome.storage.local.set;
  b.chrome.storage.local.set = (value, callback) => {
    if (!('failedUploads' in value)) return set(value, callback);
    b.chrome.runtime.lastError = {message: 'QUOTA_BYTES quota exceeded'};
    callback();
    b.chrome.runtime.lastError = null;
  };
  await b.flush();
  b.loadSettings(receiver, {useS3: true, s3: {bucketName: 'fixture-bucket'},
    local: {enabled: false}});
  const response = await b.send({action: 'processScreenshot', filename: 'screenshot.png',
    screenshot: 'data:image/png;base64,YQ=='});
  assert.equal(response.success, false);
  assert.match(response.error, /storage is full.*not queued for retry/i);
  assert.equal(b.notices[0].message, response.error);
  assert.deepEqual(b.createdTabs, []);
});

for (const action of ['saveImages', 'processScreenshot']) {
  test(`${action} waits for settings and reports a failed read without opening settings`, async () => {
    const b = bridge('paused');
    let response;
    const pending = b.send({action, images: []}).then(result => { response = result; });
    await b.flush();
    assert.equal(response, undefined);
    b.failSettings();
    await pending;
    assert.equal(response.success, false);
    assert.match(response.error, /Could not load storage settings/);
    assert.deepEqual(b.createdTabs, []);
  });
}

test('only the options document can read or update credentials and stale form saves are refused', async () => {
  const b = bridge('paused');
  const options = {id: b.chrome.runtime.id, url: b.chrome.runtime.getURL('settings.html')};
  assert.equal(await b.send({action: 'getUploaderSettings'}), null);
  assert.equal(await b.send({action: 'saveReceiverSettings', receiver}, {id: options.id, url: productUrl}), null);
  await b.flush();
  b.loadSettings();
  const read = await b.send({action: 'getUploaderSettings'}, options);
  assert.equal(read.success, true);
  assert.equal(read.settings.receiver.token, receiver.token);

  const updated = {...receiver, token: 'replacement-test-token'};
  const response = await b.send({action: 'saveReceiverSettings', receiver: updated}, options);
  assert.equal(response.success, true);
  assert.equal(response.settings, undefined);
  const stale = await b.send({action: 'saveUploaderSettings', previous: read.settings, settings: read.settings}, options);
  assert.equal(stale.success, false);
  assert.match(stale.error, /Settings changed/);
  assert.equal((await b.send({action: 'getUploaderSettings'}, options)).settings.receiver.token, updated.token);
});

test('an enabled receiver without a device-local token blocks capture, start and resume', async () => {
  const b = bridge('paused');
  await b.flush();
  b.loadSettings({enabled: true, url: receiver.url});
  const replies = [await b.capture()];
  for (const action of ['takeoverStart', 'takeoverResume']) replies.push(await b.send({action}));
  for (const response of replies) {
    assert.equal(response.success, false);
    assert.match(response.error, /enter a valid receiver token.*on this device/i);
  }
  assert.deepEqual(b.requests, []);
  assert.deepEqual(b.createdTabs, []);
  assert.equal(b.stored.catalogTakeoverRun.status, 'paused');
});
