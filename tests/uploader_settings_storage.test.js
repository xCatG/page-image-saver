const assert = require('node:assert/strict');
const test = require('node:test');
const {CREDENTIALS_KEY, SETTINGS_KEY, buildGoldCaptureSettings, createSettingsStore} = require('../extension_helpers.js');

function storageFixture(settings, record, onFirstStage) {
  const data = {sync: {[SETTINGS_KEY]: settings}, local: {[CREDENTIALS_KEY]: record}};
  const writes = [];
  const failures = new Set();
  const chrome = {runtime: {}, storage: {}};
  function finish(operation, callback, result) {
    if (failures.has(operation)) chrome.runtime.lastError = {message: 'private fixture error'};
    try {
      callback(result);
    } finally {
      chrome.runtime.lastError = null;
    }
  }
  for (const area of ['sync', 'local']) {
    chrome.storage[area] = {
      get(key, callback) { finish(area + ' get', callback, {[key]: structuredClone(data[area][key])}); },
      set(value, callback) {
        writes.push({area, value: structuredClone(value)});
        if (!failures.has(area + ' set') &&
            !(area === 'local' && !value[CREDENTIALS_KEY]?.pending && failures.has('local finalize'))) {
          Object.assign(data[area], structuredClone(value));
          if (area === 'local' && value[CREDENTIALS_KEY]?.pending && onFirstStage) {
            const change = onFirstStage;
            onFirstStage = undefined;
            change(data);
          }
          finish(area + ' set', callback);
        } else {
          finish(failures.has(area + ' set') ? area + ' set' : 'local finalize', callback);
        }
      }
    };
  }
  return {data, writes, failures, open: () => createSettingsStore(chrome)};
}

const receiver = {enabled: true, url: 'http://127.0.0.1:8765', token: 'fixture-receiver'};
const legacySettings = {
  receiver, s3: {accessKeyId: 'fixture-aws-id', secretAccessKey: 'fixture-aws-key', bucketName: 'fixture-bucket'},
  r2: {accountId: 'fixture-account', accessKeyId: 'fixture-r2-id', secretAccessKey: 'fixture-r2-key',
    apiToken: 'fixture-r2-token', useApiToken: true},
  minFileSize: 0
};

function assertSyncHasNoCredentials(prefs) {
  for (const group of ['s3', 'r2', 'receiver']) {
    for (const key of ['accessKeyId', 'secretAccessKey', 'apiToken', 'token']) {
      assert.equal(Object.hasOwn(prefs[group], key), false, group + '.' + key);
    }
  }
}

test('migrates credentials to local, keeps preferences, and does not repeat the migration', async () => {
  const f = storageFixture(legacySettings);
  const loaded = await f.open().read();
  assert.deepEqual(f.writes.map(write => write.area), ['local', 'sync', 'local']);
  const prefs = f.data.sync[SETTINGS_KEY];
  assertSyncHasNoCredentials(prefs);
  assert.equal(prefs.s3.bucketName, 'fixture-bucket');
  assert.equal(prefs.r2.useApiToken, true);
  assert.equal(prefs.receiver.url, receiver.url);
  assert.equal(prefs.minFileSize, 0);
  assert.equal(loaded.s3.accessKeyId, legacySettings.s3.accessKeyId);
  assert.equal(loaded.s3.secretAccessKey, legacySettings.s3.secretAccessKey);
  assert.equal(loaded.r2.accessKeyId, legacySettings.r2.accessKeyId);
  assert.equal(loaded.r2.secretAccessKey, legacySettings.r2.secretAccessKey);
  assert.equal(loaded.r2.apiToken, legacySettings.r2.apiToken);
  assert.deepEqual(loaded.receiver, receiver);
  assert.deepEqual(await f.open().read(), loaded);
  assert.equal(f.writes.length, 3);
});

test('a rotation during migration replaces the staged legacy credentials before scrub', async () => {
  const latest = {
    ...legacySettings,
    minFileSize: 256,
    receiver: {...receiver, token: 'rotated-fixture-token'},
    s3: {...legacySettings.s3, accessKeyId: 'rotated-fixture-id', secretAccessKey: 'rotated-fixture-key'}
  };
  const f = storageFixture(legacySettings, undefined, data => { data.sync[SETTINGS_KEY] = latest; });
  const loaded = await f.open().read();
  assert.deepEqual(f.writes.map(write => write.area), ['local', 'local', 'sync', 'local']);
  assert.deepEqual(loaded.receiver, latest.receiver);
  assert.equal(loaded.s3.accessKeyId, latest.s3.accessKeyId);
  assert.equal(loaded.s3.secretAccessKey, latest.s3.secretAccessKey);
  assert.equal(loaded.minFileSize, 256);
  assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);
  assert.deepEqual(await f.open().read(), loaded);
});

test('another profile can load scrubbed preferences and supply its own receiver token', async () => {
  const first = storageFixture(legacySettings);
  await first.open().read();
  const second = storageFixture(first.data.sync[SETTINGS_KEY]);
  const store = second.open();
  const loaded = await store.read();
  assert.equal(loaded.receiver.enabled, true);
  assert.equal(loaded.receiver.url, receiver.url);
  assert.equal(loaded.receiver.token, '');
  assert.equal(loaded.s3.bucketName, legacySettings.s3.bucketName);
  assert.equal(loaded.s3.secretAccessKey, '');
  await store.update(current => ({...current, receiver: {...current.receiver, token: 'second-profile-fixture'}}));
  assert.equal((await second.open().read()).receiver.token, 'second-profile-fixture');
  assert.deepEqual(second.writes.map(write => write.area), ['local']);
  assert.equal((await first.open().read()).receiver.token, receiver.token);
});

test('receiver-only saves retain defaults and use only device-local credentials', async () => {
  const f = storageFixture(undefined);
  const store = f.open();
  await store.update(current => ({...current, receiver}));
  const loaded = await f.open().read();
  assert.deepEqual(loaded.receiver, receiver);
  assert.equal(loaded.s3.accessKeyId, '');
  assert.equal(loaded.maxConcurrentUploads, 3);
  assert.equal(loaded.minFileSize, 5120);
  assert.equal(loaded.retry.enabled, true);
  assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);

  f.data.sync[SETTINGS_KEY].receiver.url = 'http://localhost:8766';
  assert.equal((await f.open().read()).receiver.token, '');
});

test('disabled receiver URLs that embed credentials stay local', async () => {
  const invalid = {enabled: false, url: 'https://name:fixture-password@host.local/?token=fixture-query', token: ''};
  const f = storageFixture({receiver: invalid});
  assert.deepEqual((await f.open().read()).receiver, invalid);
  assert.equal(f.data.sync[SETTINGS_KEY].receiver.url, '');
  assert.doesNotMatch(JSON.stringify(f.writes.filter(write => write.area === 'sync')), /fixture-password|fixture-query/);
  assert.deepEqual((await f.open().read()).receiver, invalid);
});

for (const failure of ['sync get', 'local get', 'local set', 'sync set']) {
  test(`migration recovers after a ${failure} failure without dropping credentials`, async () => {
    const f = storageFixture(legacySettings);
    f.failures.add(failure);
    await assert.rejects(f.open().read(), error =>
      error.message.includes('Settings storage unavailable') && !error.message.includes('private fixture error'));
    assert.deepEqual(f.data.sync[SETTINGS_KEY], legacySettings);
    assert.deepEqual(f.writes.map(write => write.area),
      failure === 'local set' ? ['local'] : failure === 'sync set' ? ['local', 'sync'] : []);
    f.failures.clear();
    assert.deepEqual((await f.open().read()).receiver, receiver);
    assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);
  });
}

test('resumed migration preserves the existing local key pair and explicitly cleared token', async () => {
  const credentials = {
    s3: {accessKeyId: 'device-aws-id', secretAccessKey: 'device-aws-key'},
    receiver: {url: receiver.url, token: ''}
  };
  const f = storageFixture(legacySettings, {credentials});
  const loaded = await f.open().read();
  assert.deepEqual(loaded.s3, {...legacySettings.s3, ...credentials.s3, folderPath: 'web-images/',
    region: '', makePublic: false});
  assert.equal(loaded.receiver.token, '');
  assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);
});

for (const area of ['local', 'sync']) {
  test(`failed ${area} write leaves the previous preferences and credentials active`, async () => {
    const f = storageFixture(legacySettings);
    const store = f.open();
    const initial = await store.read();
    f.failures.add(area + ' set');
    await assert.rejects(store.update(current => ({...current, receiver: {
      ...current.receiver, url: 'http://127.0.0.1:8766', token: 'fixture-replacement'
    }})), /Settings storage unavailable/);
    f.failures.clear();
    assert.deepEqual(await f.open().read(), initial);
    assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);
  });
}

test('the next read recovers credentials after a save committed but local cleanup failed', async () => {
  const f = storageFixture(legacySettings);
  await f.open().read();
  f.failures.add('local finalize');
  const saved = await f.open().update(current => ({...current,
    receiver: {...receiver, url: 'http://localhost:8766', token: 'fixture-replacement'}}));
  assert.equal(saved.receiver.token, 'fixture-replacement');
  assert.deepEqual(await f.open().read(), saved);
  f.failures.clear();
  assert.deepEqual(await f.open().read(), saved);
  assert.equal(f.data.local[CREDENTIALS_KEY].pending, undefined);
});

test('concurrent settings updates use the latest committed values', async () => {
  const f = storageFixture(legacySettings);
  const store = f.open();
  await Promise.all([
    store.update(current => ({...current, minFileSize: 1})),
    store.update(current => ({...current, receiver: {...receiver, token: 'fixture-replacement'}}))
  ]);
  const loaded = await f.open().read();
  assert.equal(loaded.minFileSize, 1);
  assert.equal(loaded.receiver.token, 'fixture-replacement');
  assert.equal(loaded.s3.secretAccessKey, legacySettings.s3.secretAccessKey);
});

test('the gold preset clears cloud credentials locally while keeping the receiver', async () => {
  const f = storageFixture(legacySettings);
  await f.open().update(buildGoldCaptureSettings);
  const settings = await f.open().read();
  assert.deepEqual(settings.receiver, receiver);
  assert.equal(settings.local.enabled, true);
  assert.equal(settings.local.saveJson, true);
  assert.deepEqual(f.data.local[CREDENTIALS_KEY].credentials.s3, {accessKeyId: '', secretAccessKey: ''});
  assert.deepEqual(f.data.local[CREDENTIALS_KEY].credentials.r2, {accessKeyId: '', secretAccessKey: '', apiToken: ''});
  assertSyncHasNoCredentials(f.data.sync[SETTINGS_KEY]);
});
