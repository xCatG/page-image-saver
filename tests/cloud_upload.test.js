const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const s3 = {bucketName: 'fixture-bucket', region: 'us-west-2', folderPath: 'images/',
  accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key'};
const r2 = {bucketName: 'fixture-bucket', accountId: 'abc123', folderPath: 'images/',
  accessKeyId: 'fixture-r2-id', secretAccessKey: 'fixture-r2-key', apiToken: 'fixture-token'};
const retry = {enabled: true, maxRetries: 3, showNotification: true};
const config = {useS3: true, s3, r2, addMetadata: true, retry};
const tokenConfig = {...config, useS3: false, r2: {...r2, useApiToken: true}};
const blob = new Blob(['image'], {type: 'image/png'});

test('S3, R2 keys and R2 bearer perform one encoded PUT with consistent results', async t => {
  const {putCloudObject} = await import('../cloud_upload.mjs');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    calls.push(args);
    return new Response(null, {status: 200});
  });
  const path = "catalog/新 +#?%!.png";
  const encoded = 'catalog/%E6%96%B0%20%2B%23%3F%25%21.png';
  const image = {alt: '新', width: 2, height: 3, naturalWidth: 20, naturalHeight: 30};
  const source = {url: 'https://fixture.example/product', title: 'Example', timestamp: '2026-01-01'};
  const signedCases = [
    [config, 'https://fixture-bucket.s3.us-west-2.amazonaws.com/' + encoded, 'us-west-2', s3, 's3'],
    [{...config, useS3: false}, 'https://abc123.r2.cloudflarestorage.com/fixture-bucket/' + encoded,
      'auto', r2, 'r2'],
    [{...config, s3: {...s3, bucketName: 'dotted.bucket', makePublic: true}},
      'https://s3.us-west-2.amazonaws.com/dotted.bucket/' + encoded, 'us-west-2',
      {...s3, bucketName: 'dotted.bucket'}, 's3']
  ];
  for (const [settings, url, region, target, provider] of signedCases) {
    const result = await putCloudObject(blob, path, image, source, settings);
    const [request] = calls.at(-1);
    assert.equal(request.method, 'PUT');
    assert.equal(request.url, url);
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.equal(await request.text(), 'image');
    const signature = request.headers.get('authorization');
    assert.ok(signature.startsWith('AWS4-HMAC-SHA256 Credential=' + target.accessKeyId + '/'));
    assert.ok(signature.includes('/' + region + '/s3/aws4_request'));
    assert.match(signature, /Signature=[0-9a-f]{64}$/);
    assert.equal(request.headers.get('x-amz-acl'), settings.s3.makePublic ? 'public-read' : null);
    assert.equal(request.headers.get('x-amz-meta-width'), '20');
    assert.equal(request.headers.get('x-amz-meta-height'), '30');
    assert.equal(request.headers.get('x-amz-meta-alt-text'), '%E6%96%B0');
    assert.deepEqual(result, {success: true,
      url: settings.s3.makePublic ? url : provider + '://' + target.bucketName + '/' + encoded,
      size: 5, type: 'image/png', path, bucket: target.bucketName, sourceInfo: source});
  }

  const result = await putCloudObject(blob, path, image, source,
    {...config, useS3: false, r2: {...r2, useApiToken: true}});
  const [url, init] = calls.at(-1);
  assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/abc123/r2/buckets/fixture-bucket/objects/' +
    encoded.replace('/', '%2F'));
  assert.equal(init.redirect, 'error');
  assert.equal(init.method, 'PUT');
  assert.equal(init.body, blob);
  assert.equal(init.headers.authorization, 'Bearer fixture-token');
  assert.equal(init.headers['x-amz-meta-source-title'], 'Example');
  assert.equal(init.headers['x-amz-meta-alt-text'], '%E6%96%B0');
  assert.deepEqual(result, {success: true, url: 'r2://fixture-bucket/' + encoded,
    size: 5, type: 'image/png', path, bucket: r2.bucketName, sourceInfo: source});
  assert.equal(calls.length, 4);
});

test('HTTP errors and redirect responses cause no automatic repeats or credential fallback', async t => {
  const {putCloudObject} = await import('../cloud_upload.mjs');
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response('fixture-private-body', {status}));
  const tokenSettings = {...config, useS3: false, r2: {...r2, useApiToken: true}};
  const keySettings = {...config, useS3: false};
  let status;
  for (const [index, failure] of [302, 403, 429, 500, 520].entries()) {
    status = failure;
    const expected = failure === 302 ? 'upload redirect refused' : 'upload failed (HTTP ' + status + ')';
    for (const settings of [config, keySettings, tokenSettings]) {
      await assert.rejects(putCloudObject(blob, 'one.png', {}, {}, settings),
        {message: (settings.useS3 ? 'S3 ' : 'R2 ') + expected});
    }
    assert.equal(calls.mock.callCount(), (index + 1) * 3);
  }
  await assert.rejects(putCloudObject(blob, 'images/../one.png', {}, {}, config), /dot segment/);
  assert.equal(calls.mock.callCount(), 15);
});

test('the PUT deadline aborts stalled S3, R2 key, and R2 bearer uploads', {timeout: 3000}, async t => {
  const {putCloudObject} = await import('../cloud_upload.mjs');
  let controller;
  let markStarted;
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 25000);
    controller = new AbortController();
    return controller.signal;
  });
  const fetch = t.mock.method(globalThis, 'fetch', (request, init) => new Promise((resolve, reject) => {
    const signal = init?.signal || request.signal;
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    markStarted(signal);
  }));
  for (const settings of [config, {...config, useS3: false}, tokenConfig]) {
    const started = new Promise(resolve => { markStarted = resolve; });
    const upload = putCloudObject(blob, 'stalled.png', {}, {}, settings);
    const rejected = assert.rejects(upload, {message: (settings.useS3 ? 'S3' : 'R2') + ' upload request timed out'});
    const signal = await started;
    controller.abort();
    await rejected;
    assert.equal(signal.aborted, true);
  }
  assert.equal(timeout.mock.callCount(), 3);
  assert.equal(fetch.mock.callCount(), 3);
});

const background = fs.readFileSync(require.resolve('../background.js'), 'utf8');
function queueWorker(failedUploads = []) {
  const calls = [];
  const notices = [];
  const writes = [];
  const errors = {};
  const runtime = {};
  const sandbox = {
    Blob, Uint8Array, atob, btoa, console: {warn() {}},
    CONFIG: config,
    sanitizeDomain: domain => domain,
    getCurrentSettings: async () => {
      if (errors.settings) throw new Error('fixture settings read failure');
      return sandbox.currentSettings;
    },
    chrome: {
      runtime,
      notifications: {create: notice => notices.push(notice)},
      storage: {local: {
        get: (_key, done) => setImmediate(() => finish(errors.read, done, {failedUploads})),
        set: (value, done) => setImmediate(() => {
          const writeError = errors.write ||
            (errors.quota && Buffer.byteLength(JSON.stringify(value)) > errors.quota
              ? 'QUOTA_BYTES quota exceeded' : undefined);
          if (!writeError) {
            failedUploads = structuredClone(value.failedUploads);
            writes.push(failedUploads);
          }
          finish(writeError, done);
        })
      }}
    },
    currentSettings: config,
    putCloudObject: async (_blob, path, image, source, settings) => {
      calls.push({path, image, source, settings});
      throw new Error('R2 upload failed (HTTP 520)');
    }
  };
  function finish(message, done, value) {
    runtime.lastError = message && {message};
    done(value);
    runtime.lastError = undefined;
  }
  const region = (start, end) => background.slice(background.indexOf(start), background.indexOf(end));
  vm.runInNewContext([
    region('function chromeCallback(', 'async function takeoverTabComplete('),
    region('async function blobToDataUrl(', '// Download image to local disk'),
    region('function buildStoragePath(', '// Detect browser type')
  ].join('\n'), sandbox);
  return {sandbox, calls, notices, writes, errors, entries: () => failedUploads};
}

function legacyEntry() {
  return {
    filename: 'legacy.png', dataUrl: 'data:image/png;base64,aW1hZ2U=', domain: '',
    settings: {useS3: false, addMetadata: true, r2: {...r2, useApiToken: true, apiToken: 'old-api-token'},
      receiver: {token: 'old-receiver-token'}},
    sourceInfo: {title: 'Fixture', apiToken: 'old-source-token'}, imageInfo: {secret: 'old-image-secret'},
    lastError: 'old-error-secret', retryCount: 1
  };
}

test('serializes concurrent queue appends and deduplicates the destination object', async () => {
  const worker = queueWorker();
  const {uploadToStorage} = worker.sandbox;
  const results = await Promise.all(['one.png', 'two.png', 'one.png'].map(name =>
    uploadToStorage(blob, name, {alt: 'Fixture', secretAccessKey: 'extra-key'}, {title: 'One'})));
  assert.ok(results.every(result => !result.success));
  assert.equal(worker.calls.length, 3);
  assert.deepEqual(worker.entries().map(entry => entry.filename), ['two.png', 'one.png']);
  assert.equal(worker.entries()[0].dataUrl, 'data:image/png;base64,aW1hZ2U=');
  assert.doesNotMatch(JSON.stringify(worker.writes), /fixture-key|fixture-id|extra-key|secretAccessKey/);
});

test('coalesces retry clicks and retains concurrent appends while rewriting legacy entries safely', async () => {
  const worker = queueWorker([legacyEntry()]);
  const {sandbox} = worker;
  sandbox.currentSettings = tokenConfig;
  let startLegacy;
  const started = new Promise(resolve => { startLegacy = resolve; });
  let releaseLegacy;
  const pending = new Promise(resolve => { releaseLegacy = resolve; });
  const fail = sandbox.putCloudObject;
  sandbox.putCloudObject = async (...args) => {
    if (args[1].endsWith('legacy.png')) {
      startLegacy();
      await pending;
    }
    return fail(...args);
  };
  const first = sandbox.retryFailedUploads();
  assert.equal(sandbox.retryFailedUploads(), first);
  await started;
  const append = sandbox.uploadToStorage(blob, 'new.png', {}, {});
  releaseLegacy();
  await Promise.all([first, append]);
  const legacyAttempts = worker.calls.filter(call => call.path.endsWith('legacy.png'));
  assert.equal(legacyAttempts.length, 1);
  assert.equal(legacyAttempts[0].settings.r2.apiToken, r2.apiToken);
  assert.equal(legacyAttempts[0].settings.r2.bucketName, r2.bucketName);
  assert.deepEqual(worker.entries().map(entry => [entry.filename, entry.retryCount]),
    [['legacy.png', 2], ['new.png', 0]]);
  assert.doesNotMatch(JSON.stringify(worker.writes),
    /old-|fixture-token|fixture-key|fixture-r2-key|accessKeyId|secretAccessKey|apiToken/);
});

test('manual retry yields after its current batch to a waiting normal save', async () => {
  const entries = ['one', 'two', 'three', 'four', 'five'].map(name =>
    ({...legacyEntry(), filename: name + '.png'}));
  const worker = queueWorker(entries);
  const {sandbox} = worker;
  sandbox.CONFIG = sandbox.currentSettings = tokenConfig;
  const attempts = [];
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let releaseBatch;
  const pending = new Promise(resolve => { releaseBatch = resolve; });
  sandbox.putCloudObject = async (_body, path) => {
    attempts.push(path);
    if (path === 'images/one.png' && attempts.length === 1) {
      markStarted();
      await pending;
      throw new Error('fixture PUT failure');
    }
    return {success: true};
  };

  const retrying = sandbox.retryFailedUploads();
  await started;
  const saving = sandbox.uploadToStorage(blob, 'new.png', {}, {});
  assert.equal(sandbox.retryFailedUploads(), retrying);
  releaseBatch();
  const [, result] = await Promise.all([retrying, saving]);
  assert.equal(result.success, true);
  assert.deepEqual(attempts, ['images/one.png', 'images/two.png', 'images/three.png', 'images/new.png']);
  assert.deepEqual(worker.entries().map(entry => [entry.filename, entry.retryCount, entry.dataUrl]), [
    ['one.png', 2, entries[0].dataUrl],
    ['four.png', 1, entries[3].dataUrl],
    ['five.png', 1, entries[4].dataUrl]
  ]);
  assert.match(worker.notices.at(-1).message, /2 succeeded, 1 failed, 0 need matching cloud settings\. 3 still queued\. 2 deferred/);

  await sandbox.retryFailedUploads();
  assert.deepEqual(attempts.slice(4), ['images/one.png', 'images/four.png', 'images/five.png']);
  assert.deepEqual(worker.entries(), []);
});

test('handles queue read, write and settings errors and releases serialization after each failure', async () => {
  const worker = queueWorker([legacyEntry()]);
  const {sandbox, errors} = worker;
  sandbox.currentSettings = tokenConfig;
  errors.read = 'fixture read error';
  const failed = await sandbox.uploadToStorage(blob, 'one.png', {}, {});
  assert.match(failed.error, /retry queue could not be checked/i);
  await sandbox.retryFailedUploads();
  errors.read = undefined;
  errors.write = 'fixture quota error';
  await sandbox.retryFailedUploads();
  const unsaved = await sandbox.uploadToStorage(blob, 'two.png', {}, {});
  assert.match(unsaved.error, /browser storage is full/i);
  errors.write = undefined;
  errors.settings = true;
  await sandbox.retryFailedUploads();
  assert.equal(worker.calls.filter(call => call.path.endsWith('legacy.png')).length, 0);
  assert.equal(worker.notices.filter(notice => notice.title === 'Retry Error').length, 3);
  assert.doesNotMatch(JSON.stringify(worker.entries()), /old-|fixture-token|accessKeyId|apiToken/);
  errors.settings = false;
  sandbox.putCloudObject = async () => ({success: true});
  await sandbox.retryFailedUploads();
  assert.equal(worker.entries().length, 0);
  assert.match(worker.notices.at(-1).message, /1 succeeded/);
});

test('successful normal save retires the old payload by destination and leaves other entries queued', async () => {
  const worker = queueWorker([legacyEntry(), {...legacyEntry(), filename: 'other.png'}]);
  const {sandbox} = worker;
  sandbox.CONFIG = {...tokenConfig, r2: {...tokenConfig.r2, useApiToken: false}};
  sandbox.currentSettings = tokenConfig;
  const remote = new Map();
  sandbox.putCloudObject = async (body, path) => {
    remote.set(path, await body.text());
    return {success: true};
  };
  const result = await sandbox.uploadToStorage(new Blob(['replacement']), 'legacy.png', {}, {});
  assert.equal(result.success, true);
  assert.deepEqual(worker.entries().map(entry => entry.filename), ['other.png']);
  await sandbox.retryFailedUploads();
  assert.equal(remote.get('images/legacy.png'), 'replacement');
  assert.equal(remote.get('images/other.png'), 'image');
});

test('normal save waits for an in-flight retry of the same destination', async () => {
  const worker = queueWorker([legacyEntry()]);
  const {sandbox} = worker;
  sandbox.CONFIG = tokenConfig;
  sandbox.currentSettings = tokenConfig;
  let startRetry;
  const started = new Promise(resolve => { startRetry = resolve; });
  let releaseRetry;
  const pending = new Promise(resolve => { releaseRetry = resolve; });
  const attempts = [];
  const committed = [];
  sandbox.putCloudObject = async (body, path) => {
    assert.equal(path, 'images/legacy.png');
    const content = await body.text();
    attempts.push(content);
    if (content === 'image') {
      startRetry();
      await pending;
    }
    committed.push(content);
    return {success: true};
  };
  const retrying = sandbox.retryFailedUploads();
  await started;
  const saving = sandbox.uploadToStorage(new Blob(['replacement']), 'legacy.png', {}, {});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, ['image']);
  releaseRetry();
  const [, result] = await Promise.all([retrying, saving]);
  assert.equal(result.success, true);
  assert.deepEqual(committed, ['image', 'replacement']);
  assert.deepEqual(worker.entries(), []);
});

test('a storage failure retiring a stale payload prevents an unsafe replacement PUT', async () => {
  const worker = queueWorker([legacyEntry()]);
  worker.sandbox.CONFIG = tokenConfig;
  worker.errors.write = 'fixture storage write failure';
  const result = await worker.sandbox.uploadToStorage(blob, 'legacy.png', {}, {});
  assert.equal(result.success, false);
  assert.match(result.error, /retry queue could not be checked or updated/i);
  assert.equal(worker.calls.length, 0);
  assert.deepEqual(worker.entries(), [legacyEntry()]);
});

test('an over-quota append reports the missing retry and keeps the existing queue', async () => {
  const worker = queueWorker();
  const {sandbox} = worker;
  await sandbox.uploadToStorage(blob, 'one.png', {}, {});
  const queued = structuredClone(worker.entries());
  worker.errors.quota = Buffer.byteLength(JSON.stringify({failedUploads: queued}));
  const result = await sandbox.uploadToStorage(blob, 'two.png', {}, {});
  assert.equal(result.success, false);
  assert.match(result.error, /storage is full.*not queued for retry/i);
  assert.deepEqual(worker.entries(), queued);
  assert.equal(worker.writes.length, 1);
  assert.equal(worker.notices.at(-1).title, 'Cloud Retry Storage Full');
  assert.match(worker.notices.at(-1).message, /not queued for retry/i);
});

test('a committed replacement with a lost PUT reply cannot be overwritten by a stale retry', async () => {
  const worker = queueWorker();
  const {sandbox} = worker;
  await sandbox.uploadToStorage(blob, 'one.png', {}, {});
  await sandbox.uploadToStorage(blob, 'two.png', {}, {});
  const queued = structuredClone(worker.entries());
  worker.errors.quota = Buffer.byteLength(JSON.stringify({failedUploads: queued}));
  const remote = new Map();
  const replacement = 'larger replacement'.repeat(20);
  sandbox.putCloudObject = async (payload, path) => {
    remote.set(path, await payload.text());
    if (path === 'images/one.png') throw new Error('PUT response lost');
  };
  const result = await sandbox.uploadToStorage(new Blob([replacement]), 'one.png', {}, {});
  assert.equal(result.success, false);
  assert.match(result.error, /storage is full.*not queued for retry/i);
  assert.deepEqual(worker.entries(), [queued[1]]);
  await sandbox.retryFailedUploads();
  assert.equal(remote.get('images/one.png'), replacement);
  assert.equal(remote.get('images/two.png'), 'image');
  assert.deepEqual(worker.entries(), []);
});

test('holds saved uploads when current credentials are for a different destination or access mode', async () => {
  const worker = queueWorker([legacyEntry()]);
  const {sandbox} = worker;
  const differentSettings = [config, {...tokenConfig, useDomainFolders: true},
    ...[{accountId: 'def456'}, {bucketName: 'other-bucket'}, {folderPath: 'different/'},
      {useApiToken: false}, {makePublic: true}, {apiToken: ''}].map(change =>
      ({...tokenConfig, r2: {...tokenConfig.r2, ...change}}))];
  for (const settings of differentSettings) {
    sandbox.currentSettings = settings;
    await sandbox.retryFailedUploads();
    assert.equal(worker.calls.length, 0);
    assert.equal(worker.entries()[0].retryCount, 1);
    assert.match(worker.notices.at(-1).message, /1 need matching cloud settings/);
  }
  sandbox.currentSettings = {...tokenConfig, r2: {...tokenConfig.r2, apiToken: 'rotated-fixture-token'}};
  await sandbox.retryFailedUploads();
  assert.equal(worker.calls.length, 1);
  assert.equal(worker.calls[0].settings.r2.apiToken, 'rotated-fixture-token');
  assert.equal(worker.entries()[0].retryCount, 2);
  assert.doesNotMatch(JSON.stringify(worker.writes), /rotated-fixture-token/);
});
