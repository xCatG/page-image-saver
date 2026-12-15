const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const helpers = require('../extension_helpers.js');

class FakeElement {
  constructor() {
    this.checked = false;
    this.value = '';
    this.innerHTML = '';
    this.listeners = {};
    this.classList = { toggle: () => {} };
  }

  addEventListener(type, listener) {
    this.listeners[type] = this.listeners[type] || [];
    this.listeners[type].push(listener);
  }

  dispatchEvent(event) {
    event.target = this;
    for (const listener of this.listeners[event.type] || []) listener(event);
  }

  appendChild() {}
  replaceChildren(...children) { this.children = children; }
  querySelectorAll() { return []; }
}

async function loadSettingsPage({ writeError = null, readError = null, missingCredentials = false } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'settings.js'), 'utf8');
  const elements = new Map();
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id);
  };
  const initialSettings = {
    useS3: true,
    s3: {
      region: 'us-east-1', bucketName: 'bucket', folderPath: 'cloud/',
      accessKeyId: 'access', secretAccessKey: 'secret', makePublic: true
    },
    r2: {
      accountId: 'account', bucketName: 'bucket', folderPath: 'cloud/',
      useApiToken: true, accessKeyId: '', secretAccessKey: '',
      apiToken: 'token', makePublic: true
    },
    local: {
      enabled: false, subfolderPerDomain: false, saveJson: false,
      baseFolder: 'My Gold Evidence'
    },
    receiver: {enabled: true, url: 'http://192.168.1.100:8765', token: 'fixture-token'},
    retry: { enabled: true, showNotification: true, maxRetries: 3 },
    preserveFilenames: true,
    addMetadata: true,
    useDomainFolders: true,
    maxConcurrentUploads: 3,
    minFileSize: 0,
    progressUpdateInterval: 5
  };
  if (missingCredentials) {
    initialSettings.receiver.token = '';
    initialSettings.s3.accessKeyId = '';
    initialSettings.s3.secretAccessKey = '';
    initialSettings.r2.apiToken = '';
  }
  const writes = [];
  let onReady;
  const sandbox = {
    PageImageSaverHelpers: helpers,
    Event: class Event { constructor(type) { this.type = type; } },
    Blob,
    console,
    confirm: () => true,
    setTimeout: () => 1,
    document: {
      addEventListener: (type, listener) => { if (type === 'DOMContentLoaded') onReady = listener; },
      getElementById: getElement,
      getElementsByName: name => name === 'r2AuthMethod'
        ? [getElement('r2-auth-api-keys'), getElement('r2-auth-token')]
        : [],
      createElement: () => new FakeElement(),
      querySelectorAll: () => []
    },
    chrome: {
      storage: {
        sync: {get: (_keys, callback) => callback({domainSizeFilters: {}, ignoredImageUrls: []})}
      },
      runtime: {
        sendMessage: (message, callback) => {
          if (message.action === 'getUploaderSettings') {
            callback(readError ? {success: false, error: readError} : {success: true, settings: initialSettings});
          } else if (message.action === 'saveUploaderSettings') {
            writes.push(message);
            callback(writeError ? {success: false, error: writeError} : {success: true, settings: message.settings});
          }
        }
      }
    }
  };

  vm.runInNewContext(source, sandbox, { filename: 'settings.js' });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  onReady();
  await flush();
  return {getElement, writes, flush};
}

test('gold capture preset saves a local-only sidecar configuration from the settings page', async () => {
  const { getElement, writes } = await loadSettingsPage();
  getElement('gold-capture-preset').dispatchEvent({ type: 'click' });

  assert.equal(writes.length, 1);
  const saved = writes[0].settings;
  assert.equal(saved.receiver.enabled, true);
  assert.equal(saved.receiver.url, 'http://192.168.1.100:8765');
  assert.equal(saved.receiver.token, 'fixture-token');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.local)), {
    enabled: true,
    subfolderPerDomain: true,
    saveJson: true,
    baseFolder: 'My Gold Evidence'
  });
  assert.equal(saved.s3.bucketName, '');
  assert.equal(saved.s3.accessKeyId, '');
  assert.equal(saved.s3.secretAccessKey, '');
  assert.equal(saved.s3.makePublic, false);
  assert.equal(saved.r2.accountId, '');
  assert.equal(saved.r2.bucketName, '');
  assert.equal(saved.r2.apiToken, '');
  assert.equal(saved.r2.makePublic, false);
});

test('receiver settings survive form save independently of the gold preset', async () => {
  const {getElement, writes} = await loadSettingsPage();
  assert.equal(getElement('receiver-enabled').checked, true);
  assert.equal(getElement('min-file-size').value, 0);
  assert.equal(getElement('r2-api-token').value, 'token');
  assert.equal(getElement('receiver-url').value, 'http://192.168.1.100:8765');
  assert.equal(getElement('receiver-token').value, 'fixture-token');
  getElement('receiver-url').value = 'http://127.0.0.1:8765';
  getElement('settings-form').dispatchEvent({type: 'submit', preventDefault() {}});
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].settings.receiver)), {
    enabled: true, url: 'http://127.0.0.1:8765', token: 'fixture-token'
  });
});

test('gold capture preset leaves old cloud fields visible and reports sync write failure', async () => {
  const { getElement, writes, flush } = await loadSettingsPage({ writeError: 'Settings storage unavailable (sync set). Policy details omitted.' });
  getElement('gold-capture-preset').dispatchEvent({ type: 'click' });

  assert.equal(writes.length, 1);
  assert.equal(getElement('s3-bucket').value, 'bucket');
  assert.equal(getElement('s3-access-key').value, 'access');
  assert.equal(getElement('local-enabled').checked, false);
  await flush();
  const [alert] = getElement('status-message').children;
  assert.match(alert.className, /alert-error/);
  assert.match(alert.textContent, /Settings storage unavailable/);
  assert.doesNotMatch(alert.textContent, /applied and saved/i);
});

test('enabled invalid receiver refuses save without changing other form values', async () => {
  const {getElement,writes}=await loadSettingsPage();
  getElement('receiver-url').value='';
  getElement('receiver-token').value='';
  getElement('settings-form').dispatchEvent({type:'submit',preventDefault(){}});
  assert.equal(writes.length,0);
  assert.match(getElement('receiver-url-error').textContent,/URL invalid/);
  assert.match(getElement('receiver-token-error').textContent,/token/);
  assert.equal(getElement('s3-bucket').value,'bucket');
  getElement('receiver-enabled').checked=false;
  getElement('receiver-url').value='invalid URL';
  getElement('settings-form').dispatchEvent({type:'submit',preventDefault(){}});
  assert.equal(writes.length,1);
  assert.equal(writes[0].settings.receiver.enabled,false);
});

test('failed load prevents submit and preset from overwriting the stored profile', async () => {
  const {getElement, writes} = await loadSettingsPage({readError: 'Settings storage unavailable'});
  assert.equal(getElement('save-settings').disabled, true);
  getElement('settings-form').dispatchEvent({type: 'submit', preventDefault() {}});
  getElement('gold-capture-preset').dispatchEvent({type: 'click'});
  assert.equal(writes.length, 0);
  assert.match(getElement('status-message').children[0].textContent, /Settings storage unavailable/);
});

test('options explain which credentials must be entered on a second device', async () => {
  const {getElement} = await loadSettingsPage({missingCredentials: true});
  const [notice] = getElement('status-message').children;
  assert.match(notice.textContent, /saved per device.*receiver token, S3 access keys, R2 API token.*then save/);
  assert.equal(getElement('receiver-enabled').checked, true);
  assert.equal(getElement('receiver-token').value, '');
  assert.equal(getElement('save-settings').disabled, false);
});
