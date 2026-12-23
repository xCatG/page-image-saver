const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const black = 'https://shop.example.test/bra-black';
const red = 'https://shop.example.test/bra-red';

test('Shopify feed download message keeps the port open and writes exactly one Downloads file', async () => {
  const b = bridge();
  const downloads = [];
  b.sandbox.Blob = Blob;
  b.sandbox.blobToDataUrl = async blob => 'data:application/json,' + await blob.text();
  b.sandbox.PageImageSaverHelpers.saveCaptureDownload = async (_chrome, data, filename) => {
    downloads.push({data, filename});
  };
  const report = {version: 1, host: 'shop.example.test', prefix: '',
    fetched: [{status: 200}], pages: [{products: [{id: 1}]}]};
  const response = await new Promise(resolve => {
    assert.equal(b.runtimeMessages[0]({action: 'saveShopifyFeedDownload', report},
      {tab: {id: 7, url: black}, url: black}, resolve), true);
  });
  assert.equal(response.success, true);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^shop\.example\.test-products-feed-.*\.json$/);
  assert.deepEqual(JSON.parse(downloads[0].data.split(',').slice(1).join(',')), report);
  const rejected = await new Promise(resolve => b.runtimeMessages[0](
    {action: 'saveShopifyFeedDownload', report: {...report, host: 'other.test'}},
    {tab: {id: 7, url: black}, url: black}, resolve));
  assert.equal(rejected.success, false);
  assert.equal(downloads.length, 1);
});

function bridge(initialStored = null) {
  const tabRemoved = [];
  const webCompleted = [];
  const webHeaders = [];
  const tabUpdated = [];
  const runtimeMessages = [];
  const messages = [];
  const tab = {id: 7, status: 'loading', url: black};
  const stored = {catalogTakeoverRun: {domain: 'shop.example.test', status: 'running', generation: 2,
    current: {phase: 'product', url: black}}, catalogTakeoverTabId: 7};
  if (initialStored) Object.assign(stored, structuredClone(initialStored));
  const controls = {beforeStop: null, documentId: 'doc-black'};
  let io;
  const event = listeners => ({addListener(fn, filter, extra) { fn.registration = {filter, extra}; listeners.push(fn); },
    removeListener(fn) { const index = listeners.indexOf(fn); if (index >= 0) listeners.splice(index, 1); }});
  const passive = () => ({addListener() {}});
  const chrome = {
    runtime: {lastError: null, onMessage: event(runtimeMessages), onStartup: passive()},
    webRequest: {onCompleted: event(webCompleted), onHeadersReceived: event(webHeaders),
      onBeforeRedirect: passive(), onErrorOccurred: passive()},
    alarms: {onAlarm: passive(), create() {}, clear() {}},
    notifications: {create() {}},
    storage: {local: {
      get(key, callback) {
        callback(Object.fromEntries([key].flat().map(name => [name, stored[name]])));
      },
      set(value, callback) { Object.assign(stored, value); callback?.(); }
    }},
    tabs: {onUpdated: event(tabUpdated), onRemoved: event(tabRemoved),
      create(_details, callback) { callback({...tab}); },
      update(_id, details, callback) { tab.url = details.url; callback({...tab}); },
      get(_id, callback) { callback({...tab}); },
      remove(_id, callback) { callback?.(); },
      sendMessage(_id, message, callback) {
        messages.push(message);
        if (message.action === 'takeoverDocumentCheck') {
          callback({success: true, documentId: controls.documentId, url: tab.url});
          return;
        }
        if (message.action === 'takeoverInspect') callback({success: true, page: {
          kind: 'product', url: black, documentId: 'doc-black',
          product: {name: 'Lace Bra', category: 'Bras'}, colorLinks: []}});
        else callback({success: true, result: {storage: 'receiver', status: 'already',
          identity: {domain: 'shop.example.test', product_url: red,
            selected_color: 'Red', color_key: 'url'}}});
      }
    }
  };
  const session = {};
  chrome.storage.session = {
    get(key, callback) { callback({[key]: session[key]}); },
    set(value, callback) { Object.assign(session, value); callback?.(); },
    remove(key, callback) { delete session[key]; callback?.(); }
  };
  const sandbox = {chrome, URL, Date, Promise, console, requireSettingsReady: async () => {},
    setTimeout() { return 1; }, clearTimeout() {},
    PageImageSaverTakeover: {...require('../takeover_runner.js'), createTakeoverRunner(value) {
      io = value;
      return {tick: async () => {}, read: async () => stored.catalogTakeoverRun,
        preview: async config => {
          stored.catalogTakeoverRun = {domain: config.domain, status: 'preview', generation: 3};
          return stored.catalogTakeoverRun;
        },
        pause: async () => {
          stored.catalogTakeoverRun.status = 'paused';
          stored.catalogTakeoverRun.generation++;
          return stored.catalogTakeoverRun;
        },
        stop: async () => {
          await controls.beforeStop?.();
          stored.catalogTakeoverRun.status = 'stopped'; return stored.catalogTakeoverRun;
        }};
    }, summarizeTakeover() { return {}; }},
    PageImageSaverHelpers: {...require('../extension_helpers.js')},
    PageImageSaverReceiverTransport: {...require('../receiver_transport.js')}};
  sandbox.globalThis = sandbox;
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8')
    .split('// Product capture is always local.')[0]
    .replace("import './extension_helpers.js';", '')
    .replace("import './receiver_transport.js';", '')
    .replace("import './takeover_runner.js';", '')
    .replace("import {putCloudObject} from './cloud_upload.mjs';", '');
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, {filename: 'background.js'});
  return {io, tab, stored, controls, chrome, messages, webCompleted, webHeaders, tabUpdated,
    runtimeMessages, sandbox, tabRemoved, session};
}

test('feed reservation prevents duplicate starts and takeover until completion or tab loss', async () => {
  const b = bridge();
  b.stored.catalogTakeoverRun.status = 'paused';
  const dispatch = (action, id = 7, documentId = 'doc-a') => new Promise(resolve => {
    const handled = b.runtimeMessages[0]({action}, {tab: {id, url: black}, url: black, documentId}, resolve);
    if (!handled) resolve({success: false, error: 'unhandled'});
  });
  assert.equal((await dispatch('shopifyFeedAcquire')).success, true);
  for (const [id, doc] of [[7, 'doc-a'], [8, 'doc-b']])
    assert.match((await dispatch('shopifyFeedAcquire', id, doc)).error, /feed.*active/i);
  for (const action of ['takeoverStart', 'takeoverResume'])
    assert.match((await dispatch(action)).error, /feed.*active/i);
  await dispatch('shopifyFeedRelease', 8, 'doc-b');
  assert.match((await dispatch('shopifyFeedAcquire')).error, /feed.*active/i);
  await dispatch('shopifyFeedRelease');
  assert.equal((await dispatch('shopifyFeedAcquire')).success, true);
  for (const listener of b.tabUpdated) listener(7, {status: 'loading'}, b.tab);
  assert.equal((await dispatch('shopifyFeedAcquire', 7, 'doc-new')).success, true);
  await dispatch('shopifyFeedRelease', 7, 'doc-a');
  assert.match((await dispatch('shopifyFeedAcquire', 8)).error, /feed.*active/i);
  for (const listener of b.tabRemoved) listener(7);
  assert.equal((await dispatch('shopifyFeedAcquire', 8)).success, true);
});

test('feed reservation refuses a running takeover', async () => {
  const b = bridge();
  const result = await new Promise(resolve => {
    if (!b.runtimeMessages[0]({action: 'shopifyFeedAcquire'},
      {tab: {id: 7, url: black}, url: black, documentId: 'doc-a'}, resolve)) resolve({error: 'unhandled'});
  });
  assert.match(result.error, /pause take-over/i);
});

function captureBridge() {
  const b = bridge();
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const captureStart = source.indexOf('chrome.runtime.onMessage.addListener(',
    source.indexOf('// Product capture is always local.'));
  const captureSource = source.slice(captureStart, source.indexOf('/*\n  The product capture path'));
  const acquisitions = [];
  const imageRequests = [];
  b.sandbox.CONFIG = {receiver: {enabled: true, url: 'http://127.0.0.1:8765', token: 'fixture-token'}};
  b.sandbox.requireSettingsReady = async () => {};
  b.sandbox.fetch = async url => {
    imageRequests.push(url);
    return {ok: true, url, arrayBuffer: async () => new Uint8Array([1]).buffer};
  };
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    await io.fetchImage(black + '.png');
    acquisitions.push('published');
    return {storage: 'receiver', status: 'published'};
  };
  vm.runInContext(captureSource, b.sandbox, {filename: 'background-capture.js'});
  const dispatch = (message, tabId = 7, tabUrl = black) => new Promise(resolve => {
    for (const listener of b.runtimeMessages) {
      if (listener(message, {tab: {id: tabId, url: tabUrl}, url: tabUrl}, resolve) === true) return;
    }
    resolve(null);
  });
  return {...b, acquisitions, imageRequests, dispatch};
}

test('query-added capture accepts original sender URL only with the exact saved document binding', async () => {
  const b=captureBridge();
  const binding={tabId:7,documentId:'doc-black',generation:2,expectedUrl:black,documentUrl:black+'?size=OS'};
  b.stored.catalogTakeoverRun.current.binding=binding;
  b.tab.url=binding.documentUrl;
  const message={action:'captureProductLocal',runBinding:binding,payload:{identity:{domain:'shop.example.test',product_url:black,color_key:'url'}}};
  assert.equal((await b.dispatch(message,7,black)).success,true);
  assert.equal((await b.dispatch(message,7,red)).success,false);
  b.tab.url=black+'?size=M';
  assert.equal((await b.dispatch(message,7,black)).success,false);
});

test('background discovery export records actual export time and manifest version in downloaded JSON', async () => {
  const b = captureBridge();
  b.stored.catalogTakeoverRun = {version: 1, mode: 'discovery', domain: 'shop.example.test',
    status: 'stopped', startedAt: '2026-10-01T10:20:30.000Z', products: [],
    config: {listing: {productLinkSelector: 'a.card', pagination: {nextSelector: 'a.next'}}},
    listings: {visited: []}, reason: 'stopped by user'};
  b.sandbox.PageImageSaverTakeover.exportTakeoverReport = require('../takeover_runner.js').exportTakeoverReport;
  b.chrome.runtime.getManifest = () => ({version: '7.8.9'});
  b.sandbox.Blob = Blob;
  b.sandbox.blobToDataUrl = async blob => 'data:application/json,' + encodeURIComponent(await blob.text());
  let downloaded;
  b.sandbox.PageImageSaverHelpers.saveCaptureDownload = async (_chrome, url) => {
    downloaded = JSON.parse(decodeURIComponent(url.split(',')[1]));
  };
  const before = Date.now();
  const reply = await b.dispatch({action: 'takeoverExport', domain: 'shop.example.test'});
  assert.equal(reply.success, true, reply.error);
  assert.equal(downloaded.started_utc, '2026-10-01T10:20:30.000Z');
  assert.equal(downloaded.extension_version, '7.8.9');
  assert.ok(Date.parse(downloaded.exported_utc) >= before);
  assert.ok(Date.parse(downloaded.exported_utc) <= Date.now());
});

test('owned runner tab blocks page-load capture after pause, challenge, or stop', async () => {
  for (const status of ['paused', 'stopped']) {
    const b = captureBridge();
    b.stored.catalogTakeoverRun.status = status;
    if (status === 'paused') b.stored.catalogTakeoverRun.current = null;
    const permission = await b.dispatch({action: 'autoCaptureAllowed'});
    assert.equal(permission.allowed, false, status);
    const result = await b.dispatch({action: 'captureProductLocal', autoPageLoad: true,
      payload: {identity: {domain: 'shop.example.test', product_url: black}}});
    assert.equal(result.success, false, status);
    assert.deepEqual(b.acquisitions, []);
    assert.deepEqual(b.imageRequests, []);
  }
});

test('catalog action from another host cannot stop the saved run', async () => {
  const b = captureBridge();
  const foreign = await b.dispatch({action: 'takeoverStop', domain: 'other.example.test'});
  assert.equal(foreign.success, false);
  assert.match(foreign.error, /saved catalog run belongs to shop\.example\.test/);
  assert.equal(b.stored.catalogTakeoverRun.status, 'running');
  const owner = await b.dispatch({action: 'takeoverStop', domain: 'shop.example.test'});
  assert.equal(owner.success, true);
  assert.equal(b.stored.catalogTakeoverRun.status, 'stopped');
});

test('old-site stop cannot overwrite a new-site preview during an async control action', async () => {
  const b = captureBridge();
  b.stored.catalogTakeoverRun.status = 'preview';
  let enteredStop;
  const stopEntered = new Promise(resolve => { enteredStop = resolve; });
  let releaseStop;
  b.controls.beforeStop = async () => {
    enteredStop();
    await new Promise(resolve => { releaseStop = resolve; });
  };
  const stopping = b.dispatch({action: 'takeoverStop', domain: 'shop.example.test'});
  await stopEntered;
  const otherUrl = 'https://other.example.test/product';
  const previewing = b.dispatch({action: 'takeoverPreview',
    config: {domain: 'other.example.test'}, page: {kind: 'product', url: otherUrl}}, 8, otherUrl);
  await new Promise(resolve => setImmediate(resolve));
  releaseStop();
  const [stopResult, previewResult] = await Promise.all([stopping, previewing]);
  assert.equal(stopResult.success, true);
  assert.equal(stopResult.run.domain, 'shop.example.test');
  assert.equal(previewResult.success, true);
  assert.equal(b.stored.catalogTakeoverRun.domain, 'other.example.test');
  assert.equal(b.stored.catalogTakeoverRun.status, 'preview');
});

test('late pause is rechecked when automatic image acquisition begins', async () => {
  const b = captureBridge();
  let release;
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    await new Promise(resolve => { release = resolve; });
    await io.fetchImage(black + '.png');
    b.acquisitions.push('published');
    return {storage: 'receiver', status: 'published'};
  };
  const pending = b.dispatch({action: 'captureProductLocal', autoPageLoad: true,
    payload: {identity: {domain: 'shop.example.test', product_url: black}}}, 8);
  while (!release) await Promise.resolve();
  b.stored.catalogTakeoverTabId = 8;
  b.stored.catalogTakeoverRun.status = 'paused';
  release();
  const result = await pending;
  assert.equal(result.success, false);
  assert.deepEqual(b.acquisitions, []);
  assert.deepEqual(b.imageRequests, []);
});

test('late pause prevents Downloads publication after data conversion', async () => {
  const b = captureBridge();
  b.sandbox.CONFIG.receiver.enabled = false;
  b.sandbox.Blob = Blob;
  let release;
  const saved = [];
  b.sandbox.blobToDataUrl = async () => new Promise(resolve => { release = () => resolve('data:example'); });
  b.sandbox.PageImageSaverHelpers.exportProductCapture = async (_payload, io) => {
    await io.saveBytes('PageImageSaver/complete.json', new Uint8Array([1]));
  };
  b.sandbox.PageImageSaverHelpers.saveCaptureDownload = async (_chrome, _url, filename) => {
    saved.push(filename);
  };
  const pending = b.dispatch({action: 'captureProductLocal', autoPageLoad: true,
    payload: {identity: {domain: 'shop.example.test', product_url: black}}}, 8);
  while (!release) await Promise.resolve();
  b.stored.catalogTakeoverTabId = 8;
  b.stored.catalogTakeoverRun.status = 'stopped';
  release();
  const result = await pending;
  assert.equal(result.success, false);
  assert.deepEqual(saved, []);
});

test('manual capture and unrelated same-site tab retain capture access', async () => {
  const b = captureBridge();
  b.stored.catalogTakeoverRun.status = 'stopped';
  const manual = await b.dispatch({action: 'captureProductLocal', payload: {
    identity: {domain: 'shop.example.test', product_url: black}}});
  assert.equal(manual.success, true);
  const other = await b.dispatch({action: 'captureProductLocal', autoPageLoad: true,
    payload: {identity: {domain: 'shop.example.test', product_url: black}}}, 8);
  assert.equal(other.success, true);
  assert.equal(b.acquisitions.length, 2);
  assert.equal(b.imageRequests.length, 2);
});

test('known 429 main-frame response settles load while tab stays loading', async () => {
  const b = bridge();
  let settled = false;
  const loading = b.io.load(black).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  b.webCompleted[0]({type: 'main_frame', tabId: 7, statusCode: 429});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true, 'known 429 must not wait for tab complete or the deadline');
  assert.equal((await loading).status, 429);
});

test('404 and 410 page loads report HTTP status without a content inspector', async () => {
  for (const status of [404, 410]) {
    const b = bridge();
    b.tab.status = 'complete';
    b.chrome.tabs.update = (_id, details, callback) => {
      b.tab.url = details.url;
      b.webCompleted[0]({type: 'main_frame', tabId: 7, statusCode: status});
      callback({...b.tab});
    };
    b.chrome.tabs.sendMessage = (_id, _message, callback) => {
      callback({success: false, error: 'content inspector unavailable'});
    };
    assert.equal((await b.io.load(black)).status, status);
  }
});

test('take-over reuses its owned tab without activating it on later pages', async () => {
  const b = bridge();
  b.tab.status = 'complete';
  const created = [];
  const updated = [];
  b.chrome.tabs.create = (details, callback) => {
    created.push(details); callback({...b.tab});
  };
  b.chrome.tabs.update = (id, details, callback) => {
    updated.push({id, ...details});
    b.tab.url = details.url;
    callback({...b.tab});
  };
  await b.io.load(black);
  await b.io.load(red);
  assert.deepEqual(created, []);
  assert.equal(updated.length, 2);
  assert.deepEqual(updated.map(entry => ({id: entry.id, url: entry.url, active: entry.active})), [
    {id: 7, url: black, active: false},
    {id: 7, url: red, active: false}
  ]);
  assert.equal(b.stored.catalogTakeoverTabId, 7);
});

test('blocked status survives later main-frame events before tab creation callback', async () => {
  const b = bridge();
  b.stored.catalogTakeoverTabId = null;
  b.chrome.tabs.create = (_details, callback) => {
    b.webCompleted[0]({type: 'main_frame', tabId: 7, statusCode: 429});
    b.webCompleted[0]({type: 'main_frame', tabId: 7, statusCode: 200});
    callback({...b.tab});
  };
  let settled = false;
  const loading = b.io.load(black).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true);
  assert.equal((await loading).status, 429);
});

test('tab navigation after inspection rejects capture before media acquisition', async () => {
  const b = bridge();
  b.tab.status = 'complete';
  const inspected = await b.io.load(black);
  assert.equal(inspected.url, black);
  b.tab.url = red;
  const before = b.messages.length;
  await assert.rejects(() => b.io.capture(black, {decision: 'include', reason: 'Bras'}, {
    tabId: 7, documentId: 'doc-black', generation: 2, expectedUrl: black
  }), /tab|URL|identity|binding/i);
  assert.equal(b.messages.length, before, 'no capture message may reach the changed tab');
});

test('query-added document binding permits capture but stays pinned to the inspected URL', async () => {
  const b=bridge();
  const binding={tabId:7,documentId:'doc-black',generation:2,expectedUrl:black,documentUrl:black+'?size=OS'};
  b.stored.catalogTakeoverRun.current.binding=binding;
  b.tab.url=binding.documentUrl;
  b.chrome.tabs.sendMessage=(_id,message,callback)=>callback(message.action==='takeoverDocumentCheck'
    ? {success:true,documentId:'doc-black',url:b.tab.url}
    : {success:true,result:{identity:{product_url:black}}});
  assert.equal((await b.io.capture(black,{},binding)).identity.product_url,black);
  b.tab.url=black+'?size=M';
  await assert.rejects(()=>b.io.capture(black,{},binding),/URL changed/);
});

test('navigation during capture prevents accepting a receiver result for the old document', async () => {
  const b = bridge();
  b.tab.status = 'complete';
  const inspected = await b.io.load(black);
  const binding = {tabId: inspected.tabId, documentId: inspected.documentId,
    generation: 2, expectedUrl: black};
  b.stored.catalogTakeoverRun.current.binding = binding;
  b.chrome.tabs.sendMessage = (_id, message, callback) => {
    if (message.action === 'takeoverCapture') {
      b.tab.url = red;
      callback({success: true, result: {storage: 'receiver', status: 'already',
        identity: {domain: 'shop.example.test', product_url: black,
          selected_color: 'Black', color_key: 'url'}}});
    } else callback({success: true, documentId: 'doc-black', url: black});
  };
  await assert.rejects(() => b.io.capture(black, {decision: 'include', reason: 'Bras'}, binding),
    /tab URL changed|document changed/);
});

test('tab URL comparison accepts real VS apostrophe encodings but not another product or query', () => {
  const b=bridge();
  for (const url of require('./fixtures/victoriassecret-apostrophe-urls.json')) {
    assert.equal(b.sandbox.takeoverSameUrl(url.replaceAll("'",'%27'),url),true);
    assert.equal(b.sandbox.takeoverSameUrl(url,url.replaceAll("'",'%27')),true);
    assert.equal(b.sandbox.takeoverSameUrl(url+'?choice=other',url),false);
  }
  assert.equal(b.sandbox.takeoverSameUrl('https://shop.example.test/a%2Fb','https://shop.example.test/a/b'),false);
  assert.equal(b.sandbox.takeoverSameUrl('https://shop.example.test/a%2527','https://shop.example.test/a%27'),false);
});

 test('bound Bravissimo color capture publishes only the inspected color under saved policy', async () => {
  const b = captureBridge();
  const f = require('./fixtures/bravissimo-fy563.json');
  const config = require('../site_config/www.bravissimo.com.json');
  const binding = {tabId:7, documentId:'doc-bravissimo', generation:2, expectedUrl:f.canonical, selectedColor:f.color};
  b.tab.url = f.canonical;
  b.controls.documentId = binding.documentId;
  b.stored.catalogTakeoverRun = {domain:config.domain, config, status:'running', generation:2,
    current:{phase:'product', url:f.canonical, binding}};
  const message = {action:'captureProductLocal', runBinding:binding, payload:{identity:{
    domain:config.domain, product_url:f.canonical, color_key:'color', selected_color:f.color}}};
  const dispatch = msg => b.dispatch(msg, 7, f.canonical);
  assert.equal((await dispatch(message)).success, true);
  for (const identity of [
    {...message.payload.identity, selected_color:'Beige/Black'},
    {...message.payload.identity, selected_color:''},
    {...message.payload.identity, color_key:'url'},
    {...message.payload.identity, domain:'other.test'},
    {...message.payload.identity, product_url:f.canonical.replace('fy563','fy564')}
  ]) assert.equal((await dispatch({...message,payload:{identity}})).success, false);
  assert.equal((await dispatch({...message,runBinding:{...binding,selectedColor:'Beige/Black'},
    payload:{identity:{...message.payload.identity,selected_color:'Beige/Black'}}})).success,false);
  delete b.stored.catalogTakeoverRun.current.binding.selectedColor;
  assert.equal((await dispatch(message)).success, false);
  b.stored.catalogTakeoverRun.config = {...config, captureColorPolicy:undefined};
  assert.equal((await dispatch(message)).success, false);
  assert.equal(b.acquisitions.length, 1);
});

function boundCapture(b) {
  const binding = {tabId: 7, documentId: 'doc-black', generation: 2, expectedUrl: black};
  b.stored.catalogTakeoverRun.current.binding = binding;
  return {action: 'captureProductLocal', runBinding: binding,
    payload: {identity: {domain: 'shop.example.test', product_url: black, color_key: 'url'}}};
}

test('bound capture rechecks pause before acquiring a second image', async () => {
  const b = captureBridge();
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    await io.fetchImage(black + '/first.png');
    b.stored.catalogTakeoverRun.status = 'paused';
    await io.fetchImage(black + '/second.png');
  };
  const result = await b.dispatch(boundCapture(b));
  assert.equal(result.success, false);
  assert.match(result.error, /binding changed/);
  assert.deepEqual(b.imageRequests, [black + '/first.png']);
});

test('bound capture blocks receiver publication after stop, tab replacement, or same-URL reload', async () => {
  const changes = [
    b => { b.stored.catalogTakeoverRun.status = 'stopped'; },
    b => { b.stored.catalogTakeoverTabId = 8; },
    b => { b.controls.documentId = 'doc-reloaded'; }
  ];
  for (const change of changes) {
    const b = captureBridge();
    const receiver = 'http://127.0.0.1:8765/v1/';
    b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
      await io.fetch(receiver + 'evidence', {method: 'PUT'});
      change(b);
      await io.fetch(receiver + 'completion', {method: 'POST'});
    };
    const result = await b.dispatch(boundCapture(b));
    assert.equal(result.success, false);
    assert.match(result.error, /binding changed|document changed/);
    assert.deepEqual(b.imageRequests, [receiver + 'evidence']);
  }
});

for (const interruption of ['navigation', 'Stop']) test(`${interruption} during the final storage read revokes receiver publication`, async () => {
  const b = captureBridge();
  const receiver = 'http://127.0.0.1:8765/v1/';
  const read = b.chrome.storage.local.get;
  let release;
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    await io.fetch(receiver + 'evidence', {method: 'PUT'});
    b.chrome.storage.local.get = (key, callback) => read(key, value => {
      if (!Array.isArray(key)) return callback(value);
      const snapshot = structuredClone(value);
      release = () => callback(snapshot);
      reading();
    });
    await io.fetch(receiver + 'completion', {method: 'POST'});
  };
  const capture = b.dispatch(boundCapture(b));
  await started;
  if (interruption === 'Stop') {
    const stop = await b.dispatch({action: 'takeoverStop'});
    assert.equal(stop.run.status, 'stopped', 'a publication still in its authority check cannot hold up Stop');
  } else {
    b.controls.documentId = 'doc-reloaded';
    b.tabUpdated.slice().forEach(listener => listener(7, {status: 'loading'}, b.tab));
  }
  release();
  const result = await capture;
  assert.equal(result.success, false);
  assert.match(result.error, interruption === 'Stop' ? /binding changed/ : /document changed/);
  assert.deepEqual(b.imageRequests, [receiver + 'evidence']);
  assert.equal(b.tabUpdated.length, 1, 'temporary navigation listener was removed');
  assert.equal(b.tabRemoved.length, 1, 'temporary removal listener was removed');
});

test('Pause waits for the receiver completion reply and blocks new publications while waiting', async () => {
  const b = captureBridge();
  let release;
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  let sent = 0;
  b.sandbox.fetch = async () => {
    sent++;
    return {json: () => new Promise(resolve => { release = resolve; reading(); })};
  };
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    const reply = await io.fetch('http://127.0.0.1:8765/v1/completion', {method: 'POST'});
    return reply.json();
  };
  const message = boundCapture(b);
  const capture = b.dispatch(message);
  await started;
  let acknowledged = false;
  const pause = b.dispatch({action: 'takeoverPause'}).then(reply => { acknowledged = true; return reply; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.stored.catalogTakeoverRun.status, 'paused');
  let statusReturned = false;
  const status = b.dispatch({action: 'takeoverStatus'}).then(reply => { statusReturned = true; return reply; });
  assert.equal((await b.dispatch(message)).success, false);
  assert.equal(sent, 1);
  assert.equal(acknowledged, false);
  assert.equal(statusReturned, false);
  release({storage: 'receiver', status: 'published'});
  assert.equal((await capture).success, true);
  assert.equal((await pause).run.status, 'paused');
  assert.equal((await status).run.status, 'paused');
});

test('Stop waits for an issued Downloads completion to settle even if it fails', async () => {
  const b = captureBridge();
  b.stored.catalogTakeoverRun.mode = 'capture-discovery';
  b.sandbox.CONFIG.receiver.enabled = false;
  b.sandbox.Blob = Blob;
  b.sandbox.blobToDataUrl = async () => 'data:example';
  b.sandbox.PageImageSaverHelpers.exportProductCapture = async (_payload, io) => {
    await io.saveBytes('PageImageSaver/complete.json', new Uint8Array([1]));
  };
  let fail;
  let startDownload;
  const started = new Promise(resolve => { startDownload = resolve; });
  b.sandbox.PageImageSaverHelpers.saveCaptureDownload = () => new Promise((_resolve, reject) => {
    fail = reject;
    startDownload();
  });
  const capture = b.dispatch(boundCapture(b));
  await started;
  let acknowledged = false;
  const stop = b.dispatch({action: 'takeoverStop'}).then(reply => { acknowledged = true; return reply; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.stored.catalogTakeoverRun.status, 'stopped');
  assert.equal(acknowledged, false);
  fail(new Error('download interrupted'));
  assert.match((await capture).error, /download interrupted/);
  assert.equal((await stop).run.status, 'stopped');
});

test('receiver transport fallback cannot start after the bound page changes', async () => {
  const b = captureBridge();
  let exports = 0;
  b.sandbox.PageImageSaverHelpers.exportProductCapture = async () => { exports++; };
  b.sandbox.PageImageSaverReceiverTransport.captureWithReceiver = async (_payload, _settings, io) => {
    b.tab.url = red;
    return io.download();
  };
  const result = await b.dispatch(boundCapture(b));
  assert.equal(result.success, false);
  assert.match(result.error, /tab URL changed/);
  assert.equal(exports, 0);
});

test('bound Downloads completion rechecks ownership after converting bytes', async () => {
  const b = captureBridge();
  b.stored.catalogTakeoverRun.mode = 'capture-discovery';
  b.sandbox.CONFIG.receiver.enabled = false;
  b.sandbox.Blob = Blob;
  const saved = [];
  b.sandbox.blobToDataUrl = async () => {
    b.controls.documentId = 'doc-reloaded';
    return 'data:example';
  };
  b.sandbox.PageImageSaverHelpers.exportProductCapture = async (_payload, io) => {
    await io.saveBytes('PageImageSaver/complete.json', new Uint8Array([1]));
  };
  b.sandbox.PageImageSaverHelpers.saveCaptureDownload = async (_chrome, _url, filename) => saved.push(filename);
  const result = await b.dispatch(boundCapture(b));
  assert.equal(result.success, false);
  assert.match(result.error, /document changed/);
  assert.deepEqual(saved, []);
});

// Real content inspector/listener → background transport → runner, with local DOM evidence.
test('structured PDP validation reaches runner through actual content inspection transport', async()=>{
 const source=fs.readFileSync(path.join(__dirname,'..','content_script.js'),'utf8');
 const row=require('./fixtures/shirohato-expected.json').find(r=>r.product_id);
 const product=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures',row.fixture),'utf8').match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
 delete product.name;
 let listener, clock=0;
 const page={URL,Date:{now:()=>clock},setTimeout:(fn,ms)=>{clock+=ms;queueMicrotask(fn);},window:{location:new URL(row.url)},document:{title:'Product',body:{innerText:''},
   documentElement:{lang:'ja'},readyState:'complete',querySelectorAll:selector=>selector==='script[type="application/ld+json"]'?[{textContent:JSON.stringify(product)},{textContent:'{'}]:[],
   querySelector:selector=>selector==='link[rel="canonical"]'?{href:row.url}:null},
   captureJsonLd:()=>[product],loadCaptureSiteConfig:async()=>({}),
   takeoverUnavailableChoice:()=>null,PageImageSaverHelpers:require('../extension_helpers'),
   chrome:{runtime:{onMessage:{addListener:fn=>{listener=fn;}}}}};
 page.globalThis=page;
 vm.createContext(page);
 vm.runInContext(source.slice(source.indexOf('function capturePageProductEvidence('),source.indexOf('function captureProductSeen(')),page);
 vm.runInContext(source.slice(source.indexOf('function takeoverChallengePresent('),source.indexOf('async function inspectTakeoverPage(')+source.slice(source.indexOf('async function inspectTakeoverPage(')).indexOf('\nfunction ')),page);
 const start=source.indexOf('function takeoverEvidenceDiagnostic(');
 vm.runInContext(source.slice(start,source.indexOf("  } else if (message.action === 'takeoverDocumentCheck')",start))+'  }\n});',page);
 const b=bridge(); b.tab.status='complete'; b.tab.url=row.url;
 b.stored.catalogTakeoverRun.domain='www.wakudoki.ne.jp';
 b.chrome.tabs.sendMessage=(_id,message,callback)=>listener(message,{},callback);
 clock=0; // Loading the script also schedules an unrelated timer.
 await assert.rejects(b.io.load(row.url,{expect:'product'}),error=>error.code==='PRODUCT_EVIDENCE_INVALID'&&/missing name/.test(error.message));
 assert.equal(clock,8000); // Invalid evidence gets the full hydration allowance.
 const update=b.chrome.tabs.update;
 for(const status of [500,503]){
  b.chrome.tabs.update=(id,details,callback)=>{
   b.webCompleted[0]({type:'main_frame',tabId:7,statusCode:status});update(id,details,callback);
  };
  const failedLoad=await b.io.load(row.url,{expect:'product'});
  assert.equal(failedLoad.status,status);assert.equal(failedLoad.errorCode,undefined);
 }
 b.chrome.tabs.update=update;

 const {createTakeoverRunner}=require('../takeover_runner');
 b.sandbox.CONFIG={receiver:{enabled:false}};
 let run;
 const runner=createTakeoverRunner({...b.io,now:()=>100000,save:async value=>{run=structuredClone(value);b.stored.catalogTakeoverRun=run;},read:async()=>structuredClone(run),alarm:async()=>{},verify:async()=>({status:'missing'})});
 const config=require('../site_config/www.wakudoki.ne.jp.json');
 // Prepare a run through the public interface, then simulate its persisted product queue.
 await runner.preview(config,{kind:'listing',url:row.url,products:[row.url]}); await runner.start();
 run.listings.queue=[];run.products=[{url:row.url,status:'pending'}];run.mode='capture-discovery';
 await runner.tick();
 assert.equal(run.products[0].status,'failed');assert.match(run.products[0].reason,/missing name/);
 assert.deepEqual(JSON.parse(JSON.stringify(run.products[0].diagnostic)),{url:row.url,title:'Product',canonical:row.url,lang:'ja',
  ready_state:'complete',jsonld:['Product','invalid JSON']});
 assert.equal(run.status,'running');assert.equal(run.loadFailures[row.url],undefined);
 // Challenge detection precedes validators, even with the same invalid JSON-LD.
 page.document.title='Captcha';
 const challenge=await b.io.load(row.url,{expect:'product'});
 assert.equal(challenge.kind,'challenge');
 // Error documents must still stop on a challenge on the first navigation.
 for (const status of [500,503]) {
  let loads=0, captures=0;
  b.chrome.tabs.update=(id,details,callback)=>{
   loads++; b.webCompleted[0]({type:'main_frame',tabId:7,statusCode:status}); update(id,details,callback);
  };
  const loaded=await b.io.load(row.url,{expect:'product'});
  assert.equal(loaded.status,status); assert.equal(loaded.kind,'challenge');
  await runner.stop();
  await runner.preview(config,{kind:'listing',url:row.url,products:[row.url]}); await runner.start();
  run.listings.queue=[];run.products=[{url:row.url,status:'pending'}];run.mode='capture-discovery';
  loads=0;
  const send=b.chrome.tabs.sendMessage;
  b.chrome.tabs.sendMessage=(id,message,callback)=>{if(message.action==='takeoverCapture')captures++;send(id,message,callback);};
  await runner.tick(); await runner.tick();
  assert.equal(run.status,'paused');assert.equal(run.products[0].status,'pending');
  assert.equal(loads,1);assert.equal(captures,0);assert.equal(run.loadFailures[row.url],undefined);
  b.chrome.tabs.sendMessage=send;
  // Missing product evidence in a plain error document must never become PDP validation.
  page.document.title='Server error';page.captureJsonLd=()=>[];
  await runner.stop();
  await runner.preview(config,{kind:'listing',url:row.url,products:[row.url]}); await runner.start();
  run.listings.queue=[];run.products=[{url:row.url,status:'pending'}];run.mode='capture-discovery';
  loads=0;
  for(let attempt=0;attempt<3;attempt++){run.nextNavigationAt=0;await runner.tick();}
  assert.equal(loads,3);assert.equal(run.status,'paused');assert.equal(run.products[0].status,'pending');
  assert.equal(run.loadFailures[row.url],3);
  page.document.title='Captcha';
 }
 b.chrome.tabs.update=update;
 page.document.title='Product';
 page.captureJsonLd=()=>{throw new Error('unexpected inspection failure');};
 await assert.rejects(b.io.load(row.url,{expect:'product'}),error=>error.code===undefined&&error.message==='unexpected inspection failure');
});

const listingConfig = require('../site_config/www.primadonna.com.json');

test('Prima Donna gallery compares eservices renditions and keeps original URLs', () => {
  const {productVideos} = require('../extension_helpers').siteHooks['primadonna-december'];
  const url = 'https://www.primadonna.com/en-us/p/fixture-red-0542551PDA';
  const hero = 'https://media.lingeriestyling.com/eservices/mocuto-0542551-red-2484769.jpg';
  const photos = Array.from({length: 6}, (_, i) => `https://images.ctfassets.net/fixture/${i}.jpg`);
  const selected = {productID: '0542551PDA', inProductGroupWithID: '0542551', color: 'red',
    url: 'https://www.primadonna.com/fixture-red-0542551PDA', image: [photos[0], photos[3]],
    offers: {price: 50, priceCurrency: 'USD'}};
  const group = {'@type': 'ProductGroup', productGroupID: '0542551', name: 'Fixture red',
    image: [...photos, hero], hasVariant: [selected]};
  const check = (renderedHero, original = hero) => {
    const resize = width => renderedHero + `?w=182&fit=fill&fm=avif&q=70&w=${width}`;
    const rendered = [photos[0], resize(273), ...photos.slice(1), resize(364)];
    const gallery = {querySelector: () => null, querySelectorAll: selector =>
      selector === 'img[srcset]:not([alt="Video | Primadonna"])'
        ? rendered.map(src => ({getAttribute: () => src + ' 480w'})) : []};
    const nodes = {'link[rel=canonical]': {href: url}, 'meta[property="og:url"]': {content: url},
      'meta[property="og:locale"]': {content: 'en-us'}, 'meta[property="og:image"]': {content: original},
      '[data-qa="style-color"]': {textContent: 'red'}, '[data-sentry-element="ProductImagesContainer"]': gallery};
    const doc = {querySelector: selector => nodes[selector] || null,
      querySelectorAll: selector => selector === '[data-qa="colors-item"][aria-pressed="true"]'
        ? [{closest: () => ({href: url, getAttribute: () => 'red'})}] : []};
    return productVideos(doc, url, listingConfig, () => [group]);
  };
  const result = check(hero);
  assert.deepEqual(result.images, [hero, ...photos]);
  assert.deepEqual(result.microdata.unbound_rendered_images, []);
  assert.throws(() => check(hero.replace('/eservices/', '/eservices/other/')), /hero_present=0/);
  assert.throws(() => check(hero.replace('media.lingeriestyling.com', 'images.ctfassets.net')), /hero_present=0/);
  assert.throws(() => check(hero, hero + '?color=white'), /hero_present=0/);
  const outside = hero.replace('/eservices/', '/other/');
  assert.throws(() => check(outside, outside), /hero_present=0/);
  group.hasVariant.push({productID: '0542551ZWA', image: [hero + '?w=640']});
  assert.throws(() => check(hero), /another variant image/);
});

test('Prima Donna gallery rejection reports counts through the exported run reason', async t => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content_script.js'), 'utf8');
  const helpers = require('../extension_helpers');
  const {createTakeoverRunner, exportTakeoverReport} = require('../takeover_runner');
  const url = 'https://www.primadonna.com/en-us/p/fixture-black-0161811ZWA';
  const image = name => `https://images.ctfassets.net/fixture/${name}.jpg?fixture=private-value`;
  const hero = image('hero');
  const images = [image('front'), image('back')];
  const manyImages = Array.from({length: 403}, (_, i) => image(`group-${i}`));
  const cases = [
    {name: 'hero missing', rendered: images, counts: 'hero_present=0, matches=2img, required=2img, rendered=2img'},
    {name: 'insufficient distinct matches', rendered: [hero, images[0], images[0] + '&w=480'],
      counts: 'hero_present=1, matches=1img, required=2img, rendered=2img'},
    {name: 'both conditions fail', rendered: [images[0]],
      counts: 'hero_present=0, matches=1img, required=2img, rendered=1img'},
    {name: 'empty rendered gallery', rendered: [],
      counts: 'hero_present=0, matches=0img, required=2img, rendered=0img'},
    {name: 'counts resembling HTTP denial statuses', groupImages: manyImages,
      rendered: [...manyImages, ...Array.from({length: 26}, (_, i) => image(`extra-${i}`))],
      counts: 'hero_present=0, matches=403img, required=2img, rendered=429img'},
    {name: 'one distinct group image requires one match', groupImages: [images[0]], rendered: [hero, images[0]]},
    {name: 'reordered hero and sufficient matches', rendered: [...images, hero]}
  ];
  for (const {name, rendered, groupImages = images, counts} of cases) await t.test(name, async () => {
    const group = {'@type': 'ProductGroup', productGroupID: '0161811', name: 'Fixture black', image: groupImages,
      hasVariant: [{productID: '0161811ZWA', url: 'https://www.primadonna.com/fixture-black-0161811ZWA',
        inProductGroupWithID: '0161811', color: 'black', image: groupImages,
        offers: {price: 50, priceCurrency: 'USD'}}]};
    const gallery = {querySelectorAll: selector => selector === 'img[srcset]:not([alt="Video | Primadonna"])'
      ? rendered.map(src => ({getAttribute: () => `${src} 480w`})) : [], querySelector: () => null};
    const nodes = {'link[rel=canonical]': {href: url}, 'link[rel="canonical"]': {href: url},
      'meta[property="og:locale"]': {content: 'en-us'}, 'meta[property="og:url"]': {content: url},
      'meta[property="og:image"]': {content: hero}, '[data-qa="style-color"]': {textContent: 'black'},
      '[data-sentry-element="ProductImagesContainer"]': gallery};
    const document = {title: 'Fixture black', body: {innerText: ''}, documentElement: {lang: 'en'}, readyState: 'complete',
      querySelector: selector => nodes[selector] || null,
      querySelectorAll: selector => selector === '[data-qa="colors-item"][aria-pressed="true"]'
        ? [{closest: () => ({href: url, getAttribute: () => 'black'})}]
        : selector === 'script[type="application/ld+json"]' ? [{textContent: JSON.stringify(group)}] : []};
    if (!counts) {
      const result = helpers.siteHooks['primadonna-december'].productVideos(document, url, listingConfig, () => [group]);
      assert.deepEqual(result.images, rendered[0] === hero ? [hero, ...groupImages] : groupImages);
      assert.deepEqual(result.microdata.unbound_rendered_images, rendered[0] === hero ? [] : [hero]);
      return;
    }
    let listener, clock = 0;
    const page = {URL, Date: {now: () => clock}, setTimeout: (fn, ms) => {clock += ms; queueMicrotask(fn);},
      window: {location: new URL(url)}, document, captureJsonLd: () => [group],
      loadCaptureSiteConfig: async () => listingConfig, takeoverUnavailableChoice: () => null,
      PageImageSaverHelpers: helpers, chrome: {runtime: {onMessage: {addListener: fn => {listener = fn;}}}}};
    page.globalThis = page;
    vm.createContext(page);
    vm.runInContext(source.slice(source.indexOf('function capturePageProductEvidence('), source.indexOf('function captureProductSeen(')), page);
    vm.runInContext(source.slice(source.indexOf('function takeoverChallengePresent('),
      source.indexOf('async function advanceCumulativeListing(')), page);
    const start = source.indexOf('function takeoverEvidenceDiagnostic(');
    vm.runInContext(source.slice(start, source.indexOf("  } else if (message.action === 'takeoverDocumentCheck')", start)) + '  }\n});', page);
    const b = bridge();
    b.tab.status = 'complete'; b.tab.url = url;
    b.stored.catalogTakeoverRun.domain = listingConfig.domain;
    b.sandbox.CONFIG = {receiver: {enabled: false}};
    b.chrome.tabs.sendMessage = (_id, message, callback) => listener(message, {}, callback);
    const reason = `Prima Donna: rendered gallery does not match ProductGroup and canonical hero (${counts})`;
    await assert.rejects(b.io.load(url, {expect: 'product'}), {code: 'PRODUCT_EVIDENCE_INVALID', message: reason});
    assert.equal(clock, 8000);
    let run;
    const runner = createTakeoverRunner({...b.io, now: () => 100000,
      save: async value => {run = structuredClone(value); b.stored.catalogTakeoverRun = run;},
      read: async () => structuredClone(run), alarm: async () => {}, verify: async () => ({status: 'missing'}),
      capture: async () => assert.fail('invalid gallery must not capture')});
    await runner.importDiscovery(listingConfig, [{sha256: 'a'.repeat(64), report: {
      format: 'page-image-saver-discovery/v1', schema_version: 1, mode: 'discovery', site: listingConfig.domain,
      listings: [{url: 'https://www.primadonna.com/en-us/lingerie', final_url: 'https://www.primadonna.com/en-us/lingerie', products: [{url}]}]}}]);
    await runner.start();
    await runner.tick();
    const report = exportTakeoverReport(run);
    assert.equal(report.products[0].status, 'failed');
    assert.equal(report.products[0].reason, reason);
    assert.deepEqual(report.products[0].diagnostic.jsonld, ['ProductGroup']);
    assert.equal(run.status, 'running');
    assert.equal(run.loadFailures[url], undefined);
  });
});
const listingUrl = 'https://www.primadonna.com/en-us/lingerie';
const listingNext = listingUrl + '?prod_pd-us_en-us%5Bpage%5D=2';
const listingApi = 'https://20myln4bdk-dsn.algolia.net/1/indexes/*/queries';
function listingRun() {
  return {domain: listingConfig.domain, config: listingConfig, mode: 'discovery', status: 'running',
    generation: 3, startedAt: '2026-12-18T20:00:00.000Z',
    current: {phase:'listing',url:listingUrl}, listings:{queue:[listingUrl],visited:[]}};
}
function settledListing() {
  return {kind:'listing',url:listingUrl,documentId:'listing-doc',products:['https://www.primadonna.com/en-us/p/a-0161811ZWA'],
    next:listingNext,end:{type:'cumulative-grid',settled:true,terminal:false,current:1}};
}
function dispatchListingHttp(b, details) {
  for (const listener of b.webHeaders) {
    const filter = listener.registration.filter;
    if (filter?.types?.includes(details.type) &&
        filter.urls.some(pattern=>pattern === '<all_urls>' || details.url.startsWith(pattern.slice(0,-1))))
      listener(details);
  }
}
function installListingMock(b, onInspect = () => {}) {
  const nav = [], clicks = [];
  b.tab.status = 'complete';
  b.chrome.tabs.create = (details,cb) => {
    assert.equal(details.url,'about:blank');
    b.tab.id = 8; b.tab.url = details.url; cb({...b.tab});
  };
  b.chrome.tabs.update = (id,details,cb) => {
    assert.equal(b.stored.catalogTakeoverListingMonitor.tabId,id);
    assert.equal(b.stored.catalogTakeoverTabId,id);
    nav.push(details.url); b.tab.url = details.url; cb({...b.tab});
  };
  b.chrome.tabs.sendMessage = (id,message,cb) => {
    if (message.action === 'takeoverAdvanceListing') clicks.push(message.expectedUrl);
    if (message.action === 'takeoverInspect') onInspect(id);
    cb({success:true,page:settledListing()});
  };
  return {nav,clicks};
}

test('initial settled grid accompanied by denied Algolia XHR is paused before any further listing action', async () => {
  const b = bridge({catalogTakeoverRun:listingRun()});
  const {nav,clicks} = installListingMock(b,id=>{
    dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id,url:listingApi,statusCode:429});
  });
  const response = await b.io.load(listingUrl,{expect:'listing'});
  assert.equal(response.status,429);
  assert.equal((await b.io.listingDenial(b.stored.catalogTakeoverRun)).status,429);
  assert.deepEqual(nav,[listingUrl]);
  const next = await b.io.load(listingNext,{expect:'listing'});
  assert.equal(next.status,429);
  assert.deepEqual(nav,[listingUrl]);
  assert.deepEqual(clicks,[]);
});

test('denial between settled pages survives worker restart and denies click permission', async () => {
  const b = bridge({catalogTakeoverRun:listingRun()});
  const initial = installListingMock(b);
  assert.equal((await b.io.load(listingUrl,{expect:'listing'})).end.settled,true);
  const run = b.stored.catalogTakeoverRun;
  run.listings.visited=[{url:listingUrl,next_url:listingNext,documentId:'listing-doc'}];
  run.listings.queue=[listingNext];run.current={phase:'listing',url:listingNext};
  const id = b.stored.catalogTakeoverTabId;
  // Unrelated tab, host and Algolia tenant cannot poison this run.
  dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id+1,url:listingApi,statusCode:429});
  dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id,url:'https://unrelated.algolia.net/query',statusCode:429});
  assert.equal(await b.io.listingDenial(run),null);
  dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id,url:listingApi,statusCode:403});
  assert.equal((await b.io.load(listingNext,{expect:'listing'})).status,403);
  assert.deepEqual(initial.clicks,[]);
  assert.equal((await b.io.listingDenial(run)).status,403);
  dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id,
    url:'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture',statusCode:200,
    responseHeaders:[{name:'content-type',value:'text/plain'}]});
  assert.equal((await b.io.listingDenial(run)).status,403);
  const restarted = bridge(b.stored);
  restarted.tab.id=id;restarted.tab.url=listingUrl;restarted.tab.status='complete';
  const afterRestart=installListingMock(restarted);
  const result=await restarted.io.load(listingNext,{expect:'listing'});
  assert.equal(result.status,403);
  assert.deepEqual(afterRestart.nav,[]);
  assert.deepEqual(afterRestart.clicks,[]);
  const permission=await new Promise(resolve=>restarted.runtimeMessages[0]({
    action:'takeoverListingClickAllowed',listingStartedAt:run.startedAt,expectedUrl:listingNext
  },{tab:{id,url:listingUrl},url:listingUrl},resolve));
  assert.equal(permission.allowed,false);
  assert.match(permission.reason,/403/);
  assert.deepEqual(initial.nav,[listingUrl]);
});

test('listing challenge header, API HTML or challenge redirect persists despite non-denial HTTP status', async () => {
  for (const [url,statusCode,responseHeaders] of [
    [listingApi,200,[{name:'cf-mitigated',value:'challenge'}]],
    [listingApi,200,[{name:'content-type',value:'text/html; charset=utf-8'}]],
    [listingUrl,302,[{name:'location',value:'/cdn-cgi/challenge-platform/fixture'}]]
  ]) {
    const b=bridge({catalogTakeoverRun:listingRun()});
    installListingMock(b,id=>dispatchListingHttp(b,{type:'xmlhttprequest',tabId:id,url,statusCode,responseHeaders}));
    const result=await b.io.load(listingUrl,{expect:'listing'});
    assert.equal(result.kind,'challenge');
    assert.match((await b.io.listingDenial(b.stored.catalogTakeoverRun)).reason,/challenge/);
  }
});

test('Prima Donna successful challenge-platform background script and same-host redirect do not pause the listing', async () => {
  const b = bridge({catalogTakeoverRun:listingRun()});
  const script = 'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture.js';
  const target = '/cdn-cgi/challenge-platform/redirected.js';
  const {nav} = installListingMock(b,id=>{
    dispatchListingHttp(b,{type:'main_frame',tabId:id,url:listingUrl,statusCode:200,
      responseHeaders:[{name:'content-type',value:'text/html'}]});
    const redirected = {type:'script',tabId:id,url:script,statusCode:302,
      responseHeaders:[{name:'location',value:target}]};
    dispatchListingHttp(b,redirected);
    for (const listener of b.webCompleted) listener(redirected);
    const completed = {type:'script',tabId:id,url:new URL(target,script).href,statusCode:200,
      responseHeaders:[{name:'content-type',value:'application/javascript'}]};
    dispatchListingHttp(b,completed);
    for (const listener of b.webCompleted) listener(completed);
  });
  const result = await b.io.load(listingUrl,{expect:'listing'});
  assert.equal(result.end?.settled,true);
  assert.equal(await b.io.listingDenial(b.stored.catalogTakeoverRun),null);
  assert.deepEqual(nav,[listingUrl]);
});

test('Prima Donna successful plain-text platform XHR does not pause the listing', async () => {
  for (const contentType of ['text/plain', 'Text/Plain; Charset=UTF-8', 'text/plain; charset="UtF-8"']) {
    const b = bridge({catalogTakeoverRun:listingRun()});
    const {nav} = installListingMock(b,id=>{
      dispatchListingHttp(b,{type:'main_frame',tabId:id,url:listingUrl,statusCode:200,
        responseHeaders:[{name:'content-type',value:'text/html'}]});
      const completed = {type:'xmlhttprequest',tabId:id,
        url:'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture',statusCode:200,
        responseHeaders:[{name:'Content-Type',value:contentType}]};
      dispatchListingHttp(b,completed);
      for (const listener of b.webCompleted) listener(completed);
    });
    const result = await b.io.load(listingUrl,{expect:'listing'});
    assert.equal(result.end?.settled,true,contentType);
    assert.equal(await b.io.listingDenial(b.stored.catalogTakeoverRun),null,contentType);
    assert.deepEqual(nav,[listingUrl]);
  }
});

test('Prima Donna platform XHR classification retains denial evidence at headers and completion', async () => {
  const url = 'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture';
  const plain = {name:'Content-Type',value:'text/plain'};
  const cases = [
    ['403',{statusCode:403}],
    ['429',{statusCode:429}],
    ['503',{statusCode:503}],
    ['redirect',{statusCode:302,responseHeaders:[plain,{name:'Location',value:url}]}],
    ['location on 200',{responseHeaders:[plain,{name:'Location',value:url}]}],
    ['empty location',{responseHeaders:[plain,{name:'location',value:''}]}],
    ['malformed location',{responseHeaders:[plain,{name:'location',value:'https://['}]}],
    ['mitigated',{responseHeaders:[plain,{name:'CF-Mitigated',value:'challenge'}]}],
    ['other mitigation',{responseHeaders:[plain,{name:'cf-mitigated',value:'other'}]}],
    ['empty mitigation',{responseHeaders:[plain,{name:'cf-mitigated',value:''}]}],
    ['missing headers',{responseHeaders:undefined}],
    ['missing content type',{responseHeaders:[]}],
    ['missing value',{responseHeaders:[{name:'Content-Type'}]}],
    ['binary value',{responseHeaders:[{name:'Content-Type',binaryValue:[0]}]}],
    ['ambiguous value',{responseHeaders:[{...plain,binaryValue:[0]}]}],
    ['duplicate plain',{responseHeaders:[plain,{name:'content-type',value:'text/plain'}]}],
    ['duplicate HTML',{responseHeaders:[plain,{name:'content-type',value:'text/html'}]}],
    ...['text/html','application/xhtml+xml','application/json','text/plainx','text/plain, text/html',
      'text/plain; charset=', 'text/plain; charset="utf-8','text/plain; charset=unknown',
      'text/plain; charset=iso-8859-1','text/plain; nonsense','text/plain\n'].map(value=>[
      value,{responseHeaders:[{name:'Content-Type',value}]}]),
    ['document',{type:'main_frame'}],
    ['iframe',{type:'sub_frame'}],
    ['API host',{url:'https://20myln4bdk-dsn.algolia.net/cdn-cgi/challenge-platform/fixture'}],
    ['non-HTTPS',{url:url.replace('https:','http:')}],
    ['alternate port',{url:url.replace('.com/','.com:8443/')}],
    ['redirect into path',{url:listingUrl,statusCode:302,responseHeaders:[plain,{name:'location',value:url}]}]
  ];
  for (const event of ['webHeaders','webCompleted']) {
    for (const [label,overrides] of cases) {
      const b = bridge({catalogTakeoverRun:listingRun()});
      // Invoke the registered monitor directly to test its own origin check,
      // independently of the browser's request URL filter.
      const observe = b[event].find(listener=>listener.registration.filter?.urls.includes('https://www.primadonna.com/*'));
      installListingMock(b,id=>observe({type:'xmlhttprequest',tabId:id,url,statusCode:200,
        responseHeaders:[plain],...overrides}));
      const result = await b.io.load(listingUrl,{expect:'listing'});
      const context = `${event}: ${label}`;
      assert.equal(result.kind,'challenge',context);
      const denial = await b.io.listingDenial(b.stored.catalogTakeoverRun);
      assert.equal(denial.status,[403,429].includes(overrides.statusCode)?overrides.statusCode:null,context);
      assert.match(denial.reason,/listing (HTTP|challenge)/,context);
    }
  }
});

test('Prima Donna challenge-platform script classification retains denial evidence', async () => {
  const script = 'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture.js';
  const target = '/cdn-cgi/challenge-platform/redirected.js';
  const cases = [
    ['403',{statusCode:403}],
    ['429',{statusCode:429}],
    ['unexpected status',{statusCode:503}],
    ['explicit challenge',{responseHeaders:[{name:'CF-Mitigated',value:'challenge'}]}],
    ['HTML',{responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}]}],
    ['navigation',{type:'main_frame'}],
    ['iframe',{type:'sub_frame'}],
    ['API',{type:'xmlhttprequest'}],
    ['API host script',{url:'https://20myln4bdk-dsn.algolia.net/cdn-cgi/challenge-platform/fixture.js'}],
    ['redirect into challenge path',{url:listingUrl,statusCode:302,responseHeaders:[{name:'location',value:target}]}],
    ['redirect out of challenge path',{statusCode:302,responseHeaders:[{name:'location',value:'/other.js'}]}],
    ['cross-host redirect',{statusCode:302,responseHeaders:[{name:'location',value:'https://sarrieri.com'+target}]}],
    ...['main_frame','sub_frame','xmlhttprequest'].map(type=>[
      type+' redirect',{type,statusCode:302,responseHeaders:[{name:'location',value:target}]}])
  ];
  for (const [label, overrides] of cases) {
    const b = bridge({catalogTakeoverRun:listingRun()});
    installListingMock(b,id=>dispatchListingHttp(b,{type:'script',tabId:id,url:script,statusCode:200,...overrides}));
    const result = await b.io.load(listingUrl,{expect:'listing'});
    assert.equal(result.kind,'challenge',label);
    const denial = await b.io.listingDenial(b.stored.catalogTakeoverRun);
    assert.equal(denial.status,[403,429].includes(overrides.statusCode)?overrides.statusCode:null,label);
    assert.match(denial.reason,/listing (HTTP|challenge)/,label);
  }
});

for (const event of ['webHeaders','webCompleted']) {
  test(`Prima Donna script classification stops on uncertain response evidence (${event})`, async () => {
    const url = 'https://www.primadonna.com/cdn-cgi/challenge-platform/fixture.js';
    const js = {name:'Content-Type',value:'application/javascript'};
    const location = {name:'Location',value:'/cdn-cgi/challenge-platform/redirected.js'};
    const cases = [
      ['missing headers',{responseHeaders:undefined}],
      ['missing MIME',{responseHeaders:[]}],
      ['missing MIME value',{responseHeaders:[{name:'Content-Type'}]}],
      ['binary MIME',{responseHeaders:[{name:'Content-Type',binaryValue:[0]}]}],
      ['mixed MIME representation',{responseHeaders:[{...js,binaryValue:[0]}]}],
      ['duplicate MIME',{responseHeaders:[js,js]}],
      ['conflicting MIME',{responseHeaders:[js,{name:'content-type',value:'text/html'}]}],
      ...['text/plain','application/json','application/javascriptx','application/javascript, text/html',
        'application/javascript; charset=', 'application/javascript; charset=unknown',
        'application/javascript\n'].map(value=>[value,{responseHeaders:[{name:'Content-Type',value}]}]),
      ['location on 200',{responseHeaders:[js,location]}],
      ['empty location on 200',{responseHeaders:[js,{name:'Location',value:''}]}],
      ['non-HTTPS',{url:url.replace('https:','http:')}],
      ['alternate port',{url:url.replace('.com/','.com:8443/')}],
      ...['', 'other', 'challenge'].map(value=>[
        `mitigation ${value}`,{responseHeaders:[js,{name:'CF-Mitigated',value}]}]),
      ['duplicate mitigation',{responseHeaders:[js,{name:'CF-Mitigated',value:''},
        {name:'cf-mitigated',value:'challenge'}]}],
      ['binary mitigation',{responseHeaders:[js,{name:'CF-Mitigated',binaryValue:[0]}]}],
      ...[
        ['missing location',[]],
        ['empty location',[{name:'Location',value:''}]],
        ['malformed location',[{name:'Location',value:'https://['}]],
        ['malformed escape',[{name:'Location',value:location.value + '%'}]],
        ['embedded whitespace',[{name:'Location',value:location.value + '\t'}]],
        ['backslash location',[{name:'Location',value:location.value.replace('/redirected','\\redirected')}]],
        ['credentials in location',[{name:'Location',value:url.replace('https://','https://user@')}]],
        ['binary location',[{name:'Location',binaryValue:[0]}]],
        ['mixed location representation',[{...location,binaryValue:[0]}]],
        ['duplicate location',[location,location]],
        ['conflicting location',[location,{name:'location',value:'/other.js'}]],
        ['combined locations',[{name:'Location',value:location.value + ', /other.js'}]],
        ['duplicate redirect MIME',[location,js,js]],
        ['conflicting redirect MIME',[location,js,{name:'content-type',value:'text/html'}]],
        ['binary redirect MIME',[location,{name:'Content-Type',binaryValue:[0]}]],
        ['missing redirect MIME value',[location,{name:'Content-Type'}]],
        ['HTML redirect MIME',[location,{name:'Content-Type',value:'text/html'}]],
        ['non-JavaScript redirect MIME',[location,{name:'Content-Type',value:'text/plain'}]],
        ['redirect mitigation',[location,{name:'CF-Mitigated',value:''}]]
      ].map(([label,responseHeaders])=>[label,{statusCode:302,responseHeaders}])
    ];
    for (const [label,overrides] of cases) {
      const b = bridge({catalogTakeoverRun:listingRun()});
      const observe = b[event].find(listener=>listener.registration.filter?.urls.includes('https://www.primadonna.com/*'));
      installListingMock(b,id=>observe({type:'script',tabId:id,url,statusCode:200,
        responseHeaders:[js],...overrides}));
      const result = await b.io.load(listingUrl,{expect:'listing'});
      assert.equal(result.kind,'challenge',label);
      assert.match((await b.io.listingDenial(b.stored.catalogTakeoverRun)).reason,/listing challenge/,label);
    }
  });
}

test('Sarrieri challenge-platform script and plain-text XHR still persist a denial', async () => {
  const config = require('../site_config/sarrieri.com.json');
  const run = {...listingRun(),domain:config.domain,config};
  for (const type of ['script','xmlhttprequest']) {
    const b = bridge({catalogTakeoverRun:run,catalogTakeoverListingMonitor:{
      domain:run.domain,startedAt:run.startedAt,tabId:7}});
    dispatchListingHttp(b,{type,tabId:7,url:'https://sarrieri.com/cdn-cgi/challenge-platform/fixture.js',statusCode:200,
      responseHeaders:type === 'xmlhttprequest' ? [{name:'content-type',value:'text/plain'}] : undefined});
    assert.match((await b.io.listingDenial(run)).reason,/challenge/,type);
  }
});


test('between-click owned DOM challenge is persisted and unrelated tab report is ignored', async () => {
  const b=bridge({catalogTakeoverRun:listingRun()});
  installListingMock(b);
  await b.io.load(listingUrl,{expect:'listing'});
  const id=b.stored.catalogTakeoverTabId, run=b.stored.catalogTakeoverRun;
  const report=tabId=>new Promise(resolve=>b.runtimeMessages[0]({
    action:'takeoverListingChallenge',listingStartedAt:run.startedAt
  },{tab:{id:tabId,url:listingUrl},url:listingUrl},resolve));
  assert.equal((await report(id+1)).success,false);
  assert.equal(await b.io.listingDenial(run),null);
  assert.equal((await report(id)).success,true);
  assert.match((await b.io.listingDenial(run)).reason,/challenge/);
  assert.equal((await b.io.load(listingNext,{expect:'listing'})).kind,'challenge');
});

test('challenge returned by advance after authorization is persisted before another listing action', async () => {
  const b = bridge({catalogTakeoverRun:listingRun()});
  const {nav} = installListingMock(b);
  await b.io.load(listingUrl,{expect:'listing'});
  const run = b.stored.catalogTakeoverRun;
  run.listings.visited = [{url:listingUrl,next_url:listingNext,documentId:'listing-doc'}];
  run.listings.queue = [listingNext];
  run.current = {phase:'listing',url:listingNext};
  let advances = 0;
  b.chrome.tabs.sendMessage = (_id,message,cb) => {
    assert.equal(message.action,'takeoverAdvanceListing');
    advances++;
    cb({success:true,page:{kind:'challenge',url:listingUrl}});
  };
  assert.equal((await b.io.load(listingNext,{expect:'listing'})).kind,'challenge');
  assert.match((await b.io.listingDenial(run)).reason,/challenge/);
  assert.equal((await b.io.load(listingNext,{expect:'listing'})).kind,'challenge');
  assert.equal(advances,1);
  assert.deepEqual(nav,[listingUrl]);
});
