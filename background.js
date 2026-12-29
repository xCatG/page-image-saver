import './extension_helpers.js';
import './receiver_transport.js';
import './takeover_runner.js';
import {putCloudObject} from './cloud_upload.mjs';

const TAKEOVER_ALARM = 'catalog-takeover-step';
const takeoverHttpStatus = new Map();
const takeoverBlockedStatus = new Map();
const takeoverBlockedWaiters = new Map();
const takeoverPublications = new Set();
let takeoverStopping = false;
let takeoverStopRevision = 0;
function observeTakeoverHttp(details) {
  if (details.type === 'main_frame' && Number.isInteger(details.tabId)) {
    takeoverHttpStatus.set(details.tabId, details.statusCode);
    if ([403, 429].includes(details.statusCode)) {
      takeoverBlockedStatus.set(details.tabId, details.statusCode);
      takeoverBlockedWaiters.get(details.tabId)?.(details.statusCode);
    }
  }
}
chrome.webRequest.onHeadersReceived?.addListener(observeTakeoverHttp,
  {urls: ['<all_urls>'], types: ['main_frame']});
chrome.webRequest.onCompleted.addListener(observeTakeoverHttp,
  {urls: ['<all_urls>'], types: ['main_frame']});

// Register at service-worker startup, not just during a click. The owned tab
// and first denial are durable in local storage independently of runner saves.
const listingMonitorKey = 'catalogTakeoverListingMonitor';
const listingApiHost = '20myln4bdk-dsn.algolia.net'; // evidenced in both saved Prima Donna listings
const listingHttpFilter = {
  urls: ['https://www.primadonna.com/*', 'https://sarrieri.com/*', 'https://' + listingApiHost + '/*'],
  types: ['main_frame', 'xmlhttprequest', 'sub_frame', 'script', 'image', 'stylesheet', 'font', 'media', 'other']
};
let listingMonitorTail = Promise.resolve();
let listingMonitorFault = null;
function queueListingMonitor(action) {
  const work = listingMonitorTail.then(action);
  listingMonitorTail = work.then(() => {}, () => {});
  return work;
}
function isCumulativeListingRun(run) {
  return run?.config?.listing?.pagination?.type === 'cumulative' &&
    ['www.primadonna.com', 'sarrieri.com'].includes(run.domain) && !!run.startedAt;
}
function monitorMatchesRun(monitor, run) {
  return isCumulativeListingRun(run) && monitor?.domain === run.domain && monitor.startedAt === run.startedAt;
}
async function readListingMonitorState() {
  return chromeCallback(callback => chrome.storage.local.get(
    [listingMonitorKey, 'catalogTakeoverRun', 'catalogTakeoverTabId'], callback));
}
async function settledListingMonitorState() {
  while (true) {
    const pending = listingMonitorTail;
    await pending;
    if (listingMonitorFault) throw listingMonitorFault;
    const state = await readListingMonitorState();
    // An event can enqueue a denial while the asynchronous storage read is
    // pending. Re-read after that write before authorizing any action.
    if (pending === listingMonitorTail) return state;
  }
}
async function listingDenial(run) {
  if (!isCumulativeListingRun(run)) return null;
  const monitor = (await settledListingMonitorState())[listingMonitorKey];
  return monitorMatchesRun(monitor, run) ? monitor.denial || null : null;
}
function assignListingMonitor(run, tabId) {
  return queueListingMonitor(async () => {
    if (listingMonitorFault) throw listingMonitorFault;
    const state = await readListingMonitorState();
    if (!monitorMatchesRun({domain: run.domain, startedAt: run.startedAt}, state.catalogTakeoverRun) ||
        state.catalogTakeoverRun.status !== 'running' || state.catalogTakeoverRun.generation !== run.generation)
      throw new Error('listing run changed before tab assignment');
    const prior = state[listingMonitorKey];
    if (monitorMatchesRun(prior, run) && prior.denial) return prior.denial;
    await chromeCallback(callback => chrome.storage.local.set({catalogTakeoverTabId: tabId,
      [listingMonitorKey]: {domain: run.domain, startedAt: run.startedAt, tabId}}, callback));
    return null;
  });
}
function persistListingDenial(tabId, host, reason, status = null, startedAt = null) {
  return queueListingMonitor(async () => {
    const state = await readListingMonitorState();
    const monitor = state[listingMonitorKey], run = state.catalogTakeoverRun;
    if (!monitorMatchesRun(monitor, run) || monitor.tabId !== tabId || state.catalogTakeoverTabId !== tabId ||
        !['running', 'paused'].includes(run.status) || (startedAt && monitor.startedAt !== startedAt) ||
        !(host === monitor.domain || monitor.domain === 'www.primadonna.com' && host === listingApiHost))
      return null;
    if (monitor.denial) return monitor.denial;
    const denial = {reason, status, host, observedAt: new Date().toISOString()};
    await chromeCallback(callback => chrome.storage.local.set({[listingMonitorKey]: {...monitor, denial}}, callback));
    if (status === 403 || status === 429) takeoverBlockedWaiters.get(tabId)?.(status);
    return denial;
  }).catch(error => { listingMonitorFault = new Error('listing denial could not be persisted: ' + error.message); throw listingMonitorFault; });
}
function observeListingHttp(details) {
  if (!Number.isInteger(details.tabId) || details.tabId < 0 || !details.url) return;
  const url = new URL(details.url);
  const headers = details.responseHeaders || [];
  const header = name => headers.find(value => value.name.toLowerCase() === name)?.value || '';
  const status = [403, 429].includes(details.statusCode) ? details.statusCode : null;
  const isChallengePath = path => path.startsWith('/cdn-cgi/challenge-platform/');
  const location = header('location');
  let redirect = null;
  try { if (location) redirect = new URL(location, url); } catch (_) {}
  const redirectedToChallenge = redirect && isChallengePath(redirect.pathname);
  const challengeHeader = /\bchallenge\b/i.test(header('cf-mitigated'));
  const contentTypes = headers.filter(value => value.name.toLowerCase() === 'content-type');
  const locations = headers.filter(value => value.name.toLowerCase() === 'location');
  const hasMitigation = headers.some(value => value.name.toLowerCase() === 'cf-mitigated');
  const javascriptMime = contentTypes.length === 1 && typeof contentTypes[0].value === 'string' &&
    contentTypes[0].binaryValue === undefined &&
    /^[ \t]*(?:application|text)\/javascript(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i.test(contentTypes[0].value);
  const scriptRedirect = locations.length === 1 && typeof locations[0].value === 'string' &&
    locations[0].binaryValue === undefined && location.length > 0 &&
    !/[\s\\,\x00-\x1f\x7f]/.test(location) && !/%(?![0-9a-f]{2})/i.test(location) &&
    redirectedToChallenge && redirect.origin === url.origin && !redirect.username && !redirect.password;
  // Prima Donna's intact product documents also load successful background
  // scripts under this path, including same-origin redirects within the path.
  // Missing or contradictory response evidence must preserve the stop.
  const ordinaryScript = url.origin === 'https://www.primadonna.com' && details.type === 'script' &&
    isChallengePath(url.pathname) && !hasMitigation &&
    (details.statusCode === 200 && javascriptMime && locations.length === 0 ||
      details.statusCode === 302 && scriptRedirect && (contentTypes.length === 0 || javascriptMime));
  // The saved intact product page also received a plain-text platform XHR.
  // Require unambiguous response headers before classifying it as ordinary.
  const ordinaryXhr = url.origin === 'https://www.primadonna.com' && details.type === 'xmlhttprequest' &&
    isChallengePath(url.pathname) && details.statusCode === 200 &&
    contentTypes.length === 1 && typeof contentTypes[0].value === 'string' &&
    contentTypes[0].binaryValue === undefined &&
    /^[ \t]*text\/plain(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i.test(contentTypes[0].value) &&
    !headers.some(value => ['location', 'cf-mitigated'].includes(value.name.toLowerCase()));
  const challenge = challengeHeader || (!ordinaryScript && !ordinaryXhr && (redirectedToChallenge || isChallengePath(url.pathname))) ||
    url.hostname === listingApiHost && /^text\/html\b/i.test(header('content-type'));
  if (!status && !challenge) return;
  const reason = status ? `listing HTTP ${status} from ${url.hostname}` : `listing challenge from ${url.hostname}`;
  // The callback can run during initial navigation or at any later interval.
  // Queue the storage write immediately and then wake the runner to pause it.
  void persistListingDenial(details.tabId, url.hostname, reason, status).then(denial => {
    if (denial) return tickAfterSettingsReady();
  }).catch(error => console.error('listing denial persistence failed', error));
}
chrome.webRequest.onHeadersReceived?.addListener(observeListingHttp, listingHttpFilter, ['responseHeaders']);
chrome.webRequest.onCompleted.addListener(observeListingHttp, listingHttpFilter, ['responseHeaders']);

function listingDenialPage(denial) {
  return {status: denial.status || 200, kind: 'challenge', error: denial.reason};
}

function chromeCallback(call) {
  return new Promise((resolve, reject) => call(result => {
    if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
    else resolve(result);
  }));
}

async function takeoverTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('page load timeout')), 30000);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      takeoverBlockedWaiters.delete(tabId);
      if (error) reject(error); else resolve(value);
    }
    function blocked(status) { finish(null, {id: tabId, blockedStatus: status}); }
    function onUpdated(changedId, info, updated) {
      if (changedId === tabId && info.status === 'complete') finish(null, updated);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    takeoverBlockedWaiters.set(tabId, blocked);
    const known = takeoverBlockedStatus.get(tabId);
    if ([403, 429].includes(known)) { blocked(known); return; }
    chrome.tabs.get(tabId, tab => {
      if (chrome.runtime.lastError) finish(new Error(chrome.runtime.lastError.message));
      else if (takeoverBlockedStatus.has(tabId)) blocked(takeoverBlockedStatus.get(tabId));
      else if (tab?.status === 'complete') finish(null, tab);
    });
  });
}

function takeoverMessage(tabId, message) {
  return chromeCallback(callback => chrome.tabs.sendMessage(tabId, message, callback)).then(reply => {
    if (!reply?.success) {
      const error = new Error(reply?.error || 'page inspection failed');
      if (message.action === 'takeoverInspect' && reply?.errorCode === 'PRODUCT_EVIDENCE_INVALID') {
        error.code = reply.errorCode;
        error.diagnostic = reply.diagnostic;
      }
      throw error;
    }
    return reply;
  });
}

function takeoverSameUrl(actual, expected) {
  return globalThis.PageImageSaverHelpers.sameDocumentUrl(actual, expected);
}

async function takeoverOwnedTab(binding) {
  if (takeoverStopping) throw new Error('take-over run/tab binding changed');
  const stopRevision = takeoverStopRevision;
  let navigated = false;
  function onRemoved(tabId) {
    if (tabId === binding.tabId) navigated = true;
  }
  function onUpdated(tabId, info) {
    if (info.status === 'loading' || info.url !== undefined) onRemoved(tabId);
  }
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  try {
    const run = await readTakeoverBinding(binding);
    if (navigated) throw new Error('take-over document changed during capture');
    if (stopRevision !== takeoverStopRevision) throw new Error('take-over run/tab binding changed');
    return run;
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  }
}

async function readTakeoverBinding(binding) {
  const expectedUrl = binding.documentUrl || binding.expectedUrl;
  const tab = await chromeCallback(callback => chrome.tabs.get(binding.tabId, callback));
  if (tab?.pendingUrl || !takeoverSameUrl(tab?.url, expectedUrl)) {
    throw new Error('take-over tab URL changed');
  }
  const document = await takeoverMessage(binding.tabId, {action: 'takeoverDocumentCheck'});
  if (!binding.documentId || document.documentId !== binding.documentId ||
      !takeoverSameUrl(document.url, expectedUrl)) {
    throw new Error('take-over document changed during capture');
  }
  const state = await chromeCallback(callback =>
    chrome.storage.local.get(['catalogTakeoverTabId', 'catalogTakeoverRun'], callback));
  const run = state.catalogTakeoverRun;
  if (state.catalogTakeoverTabId !== binding.tabId || run?.status !== 'running' ||
      run.generation !== binding.generation || run.current?.phase !== 'product' ||
      run.current.url !== binding.expectedUrl ||
      run.current.binding?.documentId !== binding.documentId ||
      run.current.binding?.documentUrl !== binding.documentUrl ||
      run.current.binding?.canonicalUrl !== binding.canonicalUrl ||
      run.current.binding.tabId !== binding.tabId ||
      run.current.binding.selectedColor !== binding.selectedColor) {
    throw new Error('take-over run/tab binding changed');
  }
  return run;
}

function trackTakeoverPublication(publication) {
  if (takeoverStopping) throw new Error('take-over run/tab binding changed');
  if (takeoverPublications.has(publication)) return;
  takeoverPublications.add(publication);
  const settled = () => takeoverPublications.delete(publication);
  void publication.then(settled, settled);
}

async function assertAutoCaptureAllowed(sender) {
  if (!sender.tab) throw new Error('automatic capture requires a page tab');
  const state = await chromeCallback(callback => chrome.storage.local.get('catalogTakeoverTabId', callback));
  if (state.catalogTakeoverTabId !== sender.tab.id) return;
  const run = await takeoverIo.read();
  if (run && ['running', 'paused', 'stopped', 'discovery_incomplete',
      'finished_with_gaps', 'complete'].includes(run.status)) {
    throw new Error('automatic capture is unavailable in a take-over tab');
  }
}

const takeoverIo = {
  now: () => Date.now(),
  read: async () => (await chromeCallback(callback => chrome.storage.local.get('catalogTakeoverRun', callback)))
    .catalogTakeoverRun || null,
  save: async run => chromeCallback(callback => chrome.storage.local.set({catalogTakeoverRun: run}, callback)),
  notify: async reason => chrome.notifications.create({type: 'basic', iconUrl: 'icons/48.png',
    title: 'Catalog take-over paused', message: reason.slice(0, 200), priority: 1}),
  alarm: async when => {
    chrome.alarms.create(TAKEOVER_ALARM, {when, periodInMinutes: 0.5});
    setTimeout(() => { void tickAfterSettingsReady().catch(console.error); }, Math.max(0, when - Date.now()));
  },
  clearAlarm: async () => chrome.alarms.clear(TAKEOVER_ALARM),
  checkReceiver: mode => checkTakeoverReceiver(mode, CONFIG.receiver),
  listingDenial,
  load: async (url, options = {}) => {
    const old = await chromeCallback(callback => chrome.storage.local.get(['catalogTakeoverTabId', listingMonitorKey], callback));
    let tab = null;
    const activeRun = await takeoverIo.read();
    const monitored = options.expect === 'listing' && isCumulativeListingRun(activeRun);
    const previous = activeRun?.listings?.visited?.at(-1);
    const checkDenial = () => listingDenial(activeRun);
    const alreadyDenied = await checkDenial();
    if (alreadyDenied) return listingDenialPage(alreadyDenied);
    async function inspected(reply, ownedTab, status = 200) {
      if (monitored && reply.page.kind === 'challenge') {
        await persistListingDenial(ownedTab.id, activeRun.domain, 'listing challenge detected', null, activeRun.startedAt);
      }
      const denial = await checkDenial();
      return denial ? listingDenialPage(denial) : {...reply.page, tabId: ownedTab.id, status};
    }
    const priorMonitor = old[listingMonitorKey];
    const sameMonitor = monitored && monitorMatchesRun(priorMonitor, activeRun) &&
      priorMonitor.tabId === old.catalogTakeoverTabId;
    if (sameMonitor && previous?.documentId && previous.next_url === url && Number.isInteger(old.catalogTakeoverTabId)) {
      const existing = await chromeCallback(callback => chrome.tabs.get(old.catalogTakeoverTabId, callback)).catch(() => null);
      if (existing && !existing.pendingUrl && takeoverSameUrl(existing.url, previous.url)) {
        const denial = await checkDenial();
        if (denial) return listingDenialPage(denial);
        try {
          const reply = await takeoverMessage(existing.id, {action: 'takeoverAdvanceListing',
            expectedUrl: url, previousUrl: previous.url, documentId: previous.documentId, listingStartedAt: activeRun.startedAt});
          return await inspected(reply, existing);
        } catch (error) {
          const blocked = await checkDenial();
          if (blocked) return listingDenialPage(blocked);
          throw error;
        }
      }
      // A worker restart after a successful click may already be on the queued page.
      if (existing && !existing.pendingUrl && takeoverSameUrl(existing.url, url)) {
        const denial = await checkDenial();
        if (denial) return listingDenialPage(denial);
        const reply = await takeoverMessage(existing.id, {action: 'takeoverInspect', mode: activeRun.mode,
          expect: 'listing', listingStartedAt: activeRun.startedAt});
        return inspected(reply, existing);
      }
    }
    if (monitored) {
      if (sameMonitor && Number.isInteger(old.catalogTakeoverTabId))
        tab = await chromeCallback(callback => chrome.tabs.get(old.catalogTakeoverTabId, callback)).catch(() => null);
      // Claim an inert tab before initial navigation, so even the earliest
      // hydration XHR is associated with its run and owned tab.
      if (!tab) tab = await chromeCallback(callback => chrome.tabs.create({url: 'about:blank', active: false}, callback));
      const denied = await assignListingMonitor(activeRun, tab.id);
      if (denied) return listingDenialPage(denied);
      const beforeNavigation = await checkDenial();
      if (beforeNavigation) return listingDenialPage(beforeNavigation);
      tab = await chromeCallback(callback => chrome.tabs.update(tab.id, {url, active: false}, callback));
    } else {
      if (Number.isInteger(old.catalogTakeoverTabId)) {
        try {
          const existing = await chromeCallback(callback => chrome.tabs.get(old.catalogTakeoverTabId, callback));
          if (existing) {
            const denied = await checkDenial();
            if (denied) return listingDenialPage(denied);
            tab = await chromeCallback(callback => chrome.tabs.update(existing.id, {url, active: false}, callback));
          }
        } catch (_) { /* A closed take-over tab can be replaced. */ }
      }
      if (!tab) {
        const denied = await checkDenial();
        if (denied) return listingDenialPage(denied);
        tab = await chromeCallback(callback => chrome.tabs.create({url, active: false}, callback));
      }
      await chromeCallback(callback => chrome.storage.local.set({catalogTakeoverTabId: tab.id}, callback));
    }
    if (old.catalogTakeoverTabId && old.catalogTakeoverTabId !== tab.id) {
      chrome.tabs.remove(old.catalogTakeoverTabId, () => { void chrome.runtime.lastError; });
    }
    const completed = await takeoverTabComplete(tab.id);
    const status = completed.blockedStatus || takeoverBlockedStatus.get(tab.id) ||
      takeoverHttpStatus.get(tab.id) || 200;
    takeoverHttpStatus.delete(tab.id);
    takeoverBlockedStatus.delete(tab.id);
    if ([403, 429].includes(status)) {
      if (monitored) await persistListingDenial(tab.id, activeRun.domain, `listing HTTP ${status} from ${activeRun.domain}`, status);
      return {status};
    }
    const denied = await checkDenial();
    if (denied) return listingDenialPage(denied);
    const run = await takeoverIo.read();
    if (completed.url && new URL(completed.url).hostname !== run.domain)
      return {status: 0, error: 'redirected outside configured site'};
    if ([404, 410].includes(status)) return {status};
    const reply = await takeoverMessage(tab.id, {action: 'takeoverInspect', mode: run.mode || 'capture',
      expect: options.expect || null, challengeOnly: status >= 400,
      ...(monitored ? {listingStartedAt: activeRun.startedAt} : {})});
    return inspected(reply, tab, status);
  },
  capture: async (url, scope, binding) => {
    if (!binding || binding.expectedUrl !== url) throw new Error('take-over capture URL binding mismatch');
    await takeoverOwnedTab(binding);
    const reply = await takeoverMessage(binding.tabId, {action: 'takeoverCapture', scope, binding});
    await takeoverOwnedTab(binding);
    return reply.result;
  },
  verify: async identity => {
    await requireSettingsReady();
    if (CONFIG.receiver?.enabled !== true) throw new Error('local receiver is unavailable for verification');
    const receiver = requireReceiverCredentials(CONFIG.receiver);
    return globalThis.PageImageSaverReceiverTransport.captureWithReceiver({identity}, receiver,
      {fetch: (...args) => fetch(...args), verifyOnly: true});
  }
};
const takeoverRunner = globalThis.PageImageSaverTakeover.createTakeoverRunner(takeoverIo);

function requireReceiverCredentials(receiver) {
  const errors = globalThis.PageImageSaverHelpers.validateReceiverSettings(receiver);
  if (errors.token) throw new Error('Enter a valid receiver token in extension settings on this device.');
  if (errors.url) throw new Error(errors.url);
  return receiver;
}

function checkTakeoverReceiver(mode, receiver) {
  if (mode === 'discovery') return;
  if (receiver?.enabled === true) requireReceiverCredentials(receiver);
  else if (mode !== 'capture-discovery')
    throw new Error('Configure the local receiver before Take over; verified skips require it.');
}

let takeoverRecovery;
function recoverTakeover() {
  if (!takeoverRecovery) takeoverRecovery = requireSettingsReady().then(() => takeoverRunner.recover?.())
    .catch(error => { takeoverRecovery = null; throw error; });
  return takeoverRecovery;
}
async function tickAfterSettingsReady() {
  await recoverTakeover();
  await requireSettingsReady();
  return takeoverRunner.tick();
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === TAKEOVER_ALARM) void tickAfterSettingsReady().catch(console.error);
});
chrome.runtime.onStartup.addListener(() => {
  void initializeContextMenus();
  void tickAfterSettingsReady().catch(console.error);
});
let takeoverControlTail = Promise.resolve();
function queueTakeoverControl(action) {
  const result = takeoverControlTail.then(action);
  takeoverControlTail = result.then(() => {}, () => {});
  return result;
}
// A browser-session reservation survives SW suspension and panel recreation.
// There is one owner-driven feed at a time; no background feed scheduler.
async function readActiveFeed() {
  return (await chromeCallback(cb => chrome.storage.session.get('activeShopifyFeed', cb))).activeShopifyFeed;
}
function clearFeedForTab(tabId) {
  void queueTakeoverControl(async () => {
    if ((await readActiveFeed())?.tabId === tabId)
      await chromeCallback(cb => chrome.storage.session.remove('activeShopifyFeed', cb));
  }).catch(console.error);
}
chrome.tabs.onRemoved.addListener(clearFeedForTab);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') clearFeedForTab(tabId);
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (['getUploaderSettings', 'saveUploaderSettings', 'saveReceiverSettings'].includes(message.action)) {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('settings.html')) return false;
    const handle = async () => {
      if (message.action === 'getUploaderSettings') return getCurrentSettings();
      try {
        const settings = await settingsStore.update(current => {
          if (message.action === 'saveUploaderSettings' &&
              JSON.stringify(message.previous) !== JSON.stringify(current)) {
            throw new Error('Settings changed. Reload the settings page and try again.');
          }
          const updated = message.action === 'saveReceiverSettings'
            ? {...current, receiver: message.receiver} : message.settings;
          if (typeof updated?.receiver?.enabled !== 'boolean') throw new Error('Invalid storage settings.');
          const errors = settingsHelpers.validateReceiverSettings(updated.receiver);
          if (Object.keys(errors).length) throw new Error(Object.values(errors).join(' '));
          return updated;
        });
        return message.action === 'saveUploaderSettings' ? settings : undefined;
      } finally {
        invalidateSettings();
      }
    };
    handle().then(settings => sendResponse({success: true, settings}),
      error => sendResponse({success: false, error: error.message}));
    return true;
  }
  // Probe unsaved options in the same worker context as real captures.
  if (message.action === 'testReceiverConnection') {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('settings.html')) return false;
    globalThis.PageImageSaverReceiverTransport.testReceiverConnection(message.receiver, {
      origin: `chrome-extension://${chrome.runtime.id}`
    }).then(sendResponse, () => sendResponse({success: false, message: 'Receiver test failed.'}));
    return true;
  }

  if (['shopifyFeedAcquire', 'shopifyFeedRelease'].includes(message.action)) {
    queueTakeoverControl(async () => {
      if (!sender.tab || !sender.documentId) throw new Error('Feed requires a browser tab document');
      const active = await readActiveFeed();
      if (message.action === 'shopifyFeedRelease') {
        if (active?.tabId === sender.tab.id && active.documentId === sender.documentId)
          await chromeCallback(cb => chrome.storage.session.remove('activeShopifyFeed', cb));
        return;
      }
      if (active) throw new Error('Shopify feed already active; wait or close its tab');
      if ((await takeoverRunner.read())?.status === 'running') throw new Error('Pause take-over before saving the feed');
      await chromeCallback(cb => chrome.storage.session.set({activeShopifyFeed: {
        tabId: sender.tab.id, documentId: sender.documentId
      }}, cb));
    }).then(() => sendResponse({success: true}))
      .catch(error => sendResponse({success: false, error: String(error?.message || error)}));
    return true;
  }
  if (message.action === 'saveShopifyFeedDownload') {
    (async () => {
      const report = message.report;
      if (!sender.tab || new URL(sender.url || sender.tab.url).hostname !== report?.host ||
          report.version !== 1 || !Array.isArray(report.pages) || !report.pages.length ||
          report.pages.length !== report.fetched?.length) throw new Error('Invalid tab feed export');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${report.host}-products-feed-${stamp}.json`;
      const dataUrl = await blobToDataUrl(new Blob([JSON.stringify(report, null, 2)], {type: 'application/json'}));
      await globalThis.PageImageSaverHelpers.saveCaptureDownload(chrome, dataUrl, filename);
      sendResponse({success: true});
    })().catch(error => sendResponse({success: false, error: String(error?.message || error)}));
    return true;
  }
  if (message.action === 'autoCaptureAllowed') {
    assertAutoCaptureAllowed(sender)
      .then(() => sendResponse({success: true, allowed: true}))
      .catch(() => sendResponse({success: true, allowed: false}));
    return true;
  }
  if (message.action === 'takeoverListingChallenge' || message.action === 'takeoverListingClickAllowed') {
    (async () => {
      const run = await takeoverIo.read();
      const tabId = sender.tab?.id;
      const host = sender.url ? new URL(sender.url).hostname : null;
      if (!isCumulativeListingRun(run) || message.listingStartedAt !== run.startedAt || host !== run.domain ||
          !Number.isInteger(tabId)) throw new Error('listing monitor sender mismatch');
      if (message.action === 'takeoverListingChallenge') {
        const denial = await persistListingDenial(tabId, host, 'listing challenge detected', null, message.listingStartedAt);
        if (denial) void tickAfterSettingsReady().catch(console.error);
        return {success: !!denial};
      }
      const denial = await listingDenial(run);
      if (denial) return {success: true, allowed: false, reason: denial.reason};
      const state = await settledListingMonitorState();
      const monitor = state[listingMonitorKey], current = state.catalogTakeoverRun;
      const allowed = monitorMatchesRun(monitor, current) && monitor.startedAt === message.listingStartedAt &&
        monitor.tabId === tabId && state.catalogTakeoverTabId === tabId && !monitor.denial &&
        current.status === 'running' && current.current?.phase === 'listing' &&
        takeoverSameUrl(current.current.url, message.expectedUrl);
      return {success: true, allowed, reason: monitor?.denial?.reason || 'listing run changed'};
    })().then(sendResponse).catch(error => sendResponse({success: false, error: String(error?.message || error)}));
    return true;
  }
  if (!['takeoverPreview', 'takeoverStart', 'takeoverPause', 'takeoverStop',
    'takeoverResume', 'takeoverStatus', 'takeoverExport', 'takeoverImportDiscovery'].includes(message.action)) return false;
  const handle = async () => {
    if (message.action !== 'takeoverStatus') await recoverTakeover();
    if (['takeoverStart', 'takeoverResume'].includes(message.action) && await readActiveFeed())
      throw new Error('Shopify feed active; wait for it to finish before take-over');
    if (['takeoverPreview', 'takeoverImportDiscovery'].includes(message.action)) {
      const fromOptions = message.action === 'takeoverImportDiscovery' &&
        sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('settings.html');
      if (!fromOptions && (!sender.tab || new URL(sender.tab.url).hostname !== message.config?.domain))
        throw new Error('preview must come from the configured site tab');
      if (message.action === 'takeoverImportDiscovery') {
        if (message.reuse !== true && !Array.isArray(message.sources)) throw new Error('discovery sources are missing');
        return takeoverRunner.importDiscovery(message.config, message.reuse === true ? undefined : message.sources,
          fromOptions ? message.maxProducts : undefined);
      }
      return takeoverRunner.preview(message.config, message.page, message.mode);
    }
    if (message.action === 'takeoverStatus') return takeoverRunner.read();
    if (message.domain) {
      const run = await takeoverRunner.read();
      if (run && run.domain !== message.domain)
        throw new Error(`saved catalog run belongs to ${run.domain}`);
    }
    if (message.action === 'takeoverExport') {
      const run = await takeoverRunner.read();
      const report = globalThis.PageImageSaverTakeover.exportTakeoverReport(run, {
        exportedUtc: new Date().toISOString(), extensionVersion: chrome.runtime.getManifest().version
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `PageImageSaver/catalog-runs/${run.domain}/${stamp}-run.json`;
      const dataUrl = await blobToDataUrl(new Blob([JSON.stringify(report, null, 2)],
        {type: 'application/json'}));
      await globalThis.PageImageSaverHelpers.saveCaptureDownload(chrome, dataUrl, filename);
      return run;
    }
    if (message.action === 'takeoverPause' || message.action === 'takeoverStop') {
      takeoverStopping = true;
      takeoverStopRevision++;
      try {
        const run = await (message.action === 'takeoverPause' ? takeoverRunner.pause() : takeoverRunner.stop());
        // A publication already sent may finish. Wait for its client-side
        // outcome before acknowledging the control, without holding up capture I/O.
        await Promise.allSettled(takeoverPublications);
        return run;
      } finally {
        takeoverStopping = false;
      }
    }
    if (message.action === 'takeoverResume') {
      await requireSettingsReady();
      const paused = await takeoverRunner.read();
      if (paused?.status === 'paused') checkTakeoverReceiver(paused.mode, CONFIG.receiver);
      const run = await takeoverRunner.resume();
      void tickAfterSettingsReady().catch(console.error);
      return run;
    }
    await requireSettingsReady();
    const preview = await takeoverRunner.read();
    if (message.mode && message.mode !== (preview?.mode || 'capture'))
      throw new Error('Please preview the selected mode before Take over.');
    checkTakeoverReceiver(preview?.mode, CONFIG.receiver);
    const run = await takeoverRunner.start();
    void tickAfterSettingsReady().catch(console.error);
    return run;
  };
  // The host check and the runner's read/write must be one ordered transition.
  const request = message.action === 'takeoverStatus' && !takeoverStopping ? handle() : queueTakeoverControl(handle);
  request.then(run => sendResponse({success: true, run, summary: globalThis.PageImageSaverTakeover.summarizeTakeover(run)}))
    .catch(error => sendResponse({success: false, error: String(error?.message || error)}));
  return true;
});

// Product capture is always local. It does not consult the S3/R2 settings or
// the existing saveImages upload path.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'captureFailureNotice') {
    chrome.notifications.create({type: 'basic', iconUrl: 'icons/48.png',
      title: 'Local product capture needs retry',
      message: String(message.reason || 'Capture failed').slice(0, 200), priority: 1});
    sendResponse({success: true});
    return false;
  }
  if (message.action !== 'captureProductLocal') return false;
  const helpers = globalThis.PageImageSaverHelpers;
  const binding = message.runBinding;
  const assertCaptureAuthority = async () => {
    if (message.autoPageLoad) await assertAutoCaptureAllowed(sender);
    if (binding) return takeoverOwnedTab(binding);
  };
  const fetchImage = async url => {
    await assertCaptureAuthority();
    const response = await fetch(url, {credentials: 'include'});
    if (!response.ok) throw new Error(`image HTTP ${response.status}: ${url}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {bytes, contentType: response.headers?.get?.('content-type') || null,
      fetched_url: response.url};
  };
  const fetchVideo = async url => {
    const run = await assertCaptureAuthority();
    return helpers.fetchNativeVideo(url, run?.config);
  };
  const download = async () => {
    await assertCaptureAuthority();
    return helpers.exportProductCapture(message.payload, {
      fetchImage, fetchVideo,
      saveBytes: async (filename, bytes) => {
        const dataUrl = await blobToDataUrl(new Blob([bytes], {type: 'application/octet-stream'}));
        await assertCaptureAuthority();
        if (binding && filename.endsWith('/complete.json')) trackTakeoverPublication(save);
        await helpers.saveCaptureDownload(chrome, dataUrl, filename);
      }
    });
  };
  const save = (async () => {
    await requireSettingsReady();
    if (binding && (sender.tab?.id !== binding.tabId ||
        (!takeoverSameUrl(sender.url || sender.tab?.url, binding.documentUrl || binding.expectedUrl) &&
         !takeoverSameUrl(sender.url || sender.tab?.url, binding.expectedUrl)))) {
      throw new Error('take-over capture sender or identity mismatch');
    }
    const run = await assertCaptureAuthority();
    if (binding) {
      if (!globalThis.PageImageSaverTakeover.captureIdentityMatches(
        message.payload?.identity, run, binding.expectedUrl, binding.selectedColor ?? null) ||
          binding.canonicalUrl && !takeoverSameUrl(message.payload.identity.product_url, binding.canonicalUrl)) {
        throw new Error('take-over capture sender or identity mismatch');
      }
      if (CONFIG.receiver?.enabled !== true && run.mode !== 'capture-discovery')
        throw new Error('take-over receiver is not configured');
    }
    const receiver = CONFIG.receiver;
    return receiver?.enabled === true
      ? globalThis.PageImageSaverReceiverTransport.captureWithReceiver(message.payload, requireReceiverCredentials(receiver), {
        fetch: async (url, options) => {
          await assertCaptureAuthority();
          if (binding && url.endsWith('/v1/completion')) trackTakeoverPublication(save);
          return fetch(url, options);
        },
        fetchImage, fetchVideo, download
      })
      : download().then(record => ({storage: 'downloads', status: 'published', record,
        ...(helpers.videoHostDenied({record}) ? {hostDenial: true} : {})})).catch(error => {
          if (!error.hostDenial) throw error;
          return {storage: 'downloads', status: 'incomplete', hostDenial: true,
            reason: 'video host denial; Downloads completion failed', record: error.record, bundle: error.bundle};
        });
  })();
  save.then(result => sendResponse({success: true, ...result}))
    .catch(error => sendResponse({success: false, error: String(error?.message || error)}));
  return true;
});

/*
  The product capture path above is intentionally separate from the legacy
  image/screenshot upload handlers below. The receiver has no S3/R2 fallback.
*/

// Helper function to check if a URL is likely a tracking pixel
function isTrackingPixel(url) {
  const trackingPatterns = [
    '/fd/ls/l?', // Bing tracking
    '/pagead/', // Google ads
    '/ga-audiences', // Google Analytics
    '/pixel', // Generic pixel trackers
    '/beacon', // Beacons
    '/track', // Generic tracking
    '/analytics', // Analytics
    '/collect', // Collection endpoints
    '/metric', // Metrics
    '/p.gif', // Tracking pixels with p.gif
    '/ping', // Ping endpoints
    '/stats', // Stats collection
    '/impression', // Ad impressions
    '/piwik', // Piwik/Matomo analytics
    '/counter', // Counters
    '/B?BF=', // Specific Bing format
    '/ClientInst', // Microsoft client instrumentation
    '/FilterFlare', // More Bing tracking
  ];
  
  return trackingPatterns.some(pattern => url.includes(pattern));
}

const redirectedImageRequests = new Map();
const imageRequestFilter = {urls: ['<all_urls>'], types: ['image']};
chrome.webRequest.onBeforeRedirect.addListener(details => {
  if (!/^https?:/.test(details.redirectUrl)) {
    redirectedImageRequests.delete(details.requestId);
    return;
  }
  if (details.tabId >= 0 && !redirectedImageRequests.has(details.requestId)) {
    redirectedImageRequests.set(details.requestId, details.url);
  }
}, imageRequestFilter);
chrome.webRequest.onErrorOccurred.addListener(details => {
  redirectedImageRequests.delete(details.requestId);
}, imageRequestFilter);

// Listen to all network requests and notify content scripts of dynamic image or video loads
chrome.webRequest.onCompleted.addListener((details) => {
  const originalUrl = redirectedImageRequests.get(details.requestId);
  redirectedImageRequests.delete(details.requestId);
  // Only forward requests from valid tabs
  if (details.tabId >= 0 && details.url) {
    if (details.type === 'image') {
      if (details.statusCode === 403 || details.statusCode === 429) return;

      // Skip tracking pixels and other tracking related images
      if (isTrackingPixel(details.url)) {
        return;
      }
      
      // Skip tiny images (likely tracking pixels) by checking content length if available
      if (details.responseHeaders) {
        const contentLengthHeader = details.responseHeaders.find(
          header => header.name.toLowerCase() === 'content-length'
        );
        if (contentLengthHeader && parseInt(contentLengthHeader.value) < 1024) {
          // Skip images smaller than 1KB (likely tracking pixels)
          return;
        }
      }
      
      // Fire-and-forget; include callback to swallow errors if no content script is listening
      chrome.tabs.sendMessage(details.tabId, {
        action: 'dynamicImageLoaded',
        url: details.url,
        ...(originalUrl && {originalUrl}),
        timestamp: details.timeStamp
      }, () => {
        if (chrome.runtime.lastError) {
          // No receiver in tab (content script not loaded); ignore
        }
      });
    } else if (details.url.startsWith('https://video.twimg.com/')) {
      // A delayed completion from a previous page must not populate a new tab document.
      if (!details.documentId || ![200, 206].includes(details.statusCode)) return;
      const extension = details.url.match(/\.(mp4|m3u8)(?:\?|$)/i)?.[1];
      if (!extension) return;
      const action = extension.toLowerCase() === 'mp4' ? 'dynamicXVideo' : 'dynamicStreamLoaded';
      chrome.tabs.sendMessage(details.tabId, {action, url: details.url},
        {documentId: details.documentId}, () => void chrome.runtime.lastError);
    } else if (details.url.includes('.m3u8')) {
      // It's an HLS stream
      chrome.tabs.sendMessage(details.tabId, {
        action: 'dynamicStreamLoaded',
        url: details.url,
        timestamp: details.timeStamp,
        type: 'm3u8'
      }, () => {
        if (chrome.runtime.lastError) {
          // ignore
        }
      });
    }
  }
}, {
  urls: ["<all_urls>"]
}, ['responseHeaders']);

const settingsHelpers = globalThis.PageImageSaverHelpers;
const settingsStore = settingsHelpers.createSettingsStore(chrome);
let CONFIG;
let settingsReady;
let settingsGeneration = 0;

function invalidateSettings() {
  settingsGeneration++;
  settingsReady = null;
}

function loadCurrentSettings() {
  if (!settingsReady) {
    const pending = settingsStore.read();
    settingsReady = pending;
    void pending.catch(() => {
      if (settingsReady === pending) settingsReady = null;
    });
  }
  return settingsReady;
}

async function requireSettingsReady() {
  let generation;
  do {
    generation = settingsGeneration;
    try {
      const settings = await loadCurrentSettings();
      if (generation === settingsGeneration) CONFIG = settings;
    } catch (error) {
      if (generation === settingsGeneration) throw error;
    }
  } while (generation !== settingsGeneration);
}

async function getCurrentSettings() {
  await requireSettingsReady();
  return CONFIG;
}

chrome.storage.onChanged.addListener((changes, namespace) => {
  if ((namespace === 'sync' && changes[settingsHelpers.SETTINGS_KEY]) ||
      (namespace === 'local' && changes[settingsHelpers.CREDENTIALS_KEY])) invalidateSettings();
});

// Initialize menus on install/update and open settings on fresh install only.
chrome.runtime.onInstalled.addListener((details) => {
  void initializeContextMenus();
  void tickAfterSettingsReady().catch(console.error);
  if (details.reason === 'install') {
    // Only open settings page on fresh install
    chrome.tabs.create({ url: 'settings.html' });
  }
});

// A worker can start without onStartup (including unpacked reload and updates).
void tickAfterSettingsReady().catch(console.error);

// Browser menus survive service-worker suspension. Rebuild only on lifecycle
// events, coalescing events while initialization is running or has succeeded.
let contextMenusInitialized = false;
async function initializeContextMenus() {
  if (contextMenusInitialized) return;
  contextMenusInitialized = true;
  try {
    await chromeCallback(callback => chrome.contextMenus.removeAll(callback));
  } catch (error) {
    contextMenusInitialized = false;
    console.error('Failed to remove context menus:', error.message);
    return;
  }

  const menus = [
    {id: 'openSettings', title: 'Settings'},
    {id: 'retryUploads', title: 'Retry Failed Uploads'},
    {id: 'debugDownloadPath', title: 'Debug: Show Download Location'}
  ];
  if (detectBrowser() === 'Edge') {
    menus.push({id: 'edgeFilenameMode', title: 'Edge Mode: Always Show Save Dialog'});
  }
  const results = await Promise.allSettled(menus.map(menu => chromeCallback(callback =>
    chrome.contextMenus.create({...menu, contexts: ['action']}, callback))));
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      contextMenusInitialized = false;
      console.error(`Failed to create context menu ${menus[index].id}:`, result.reason.message);
    }
  }
}

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'openSettings') {
    chrome.tabs.create({ url: 'settings.html' });
  } else if (info.menuItemId === 'retryUploads') {
    void retryFailedUploads();
  } else if (info.menuItemId === 'edgeFilenameMode') {
    // Toggle a flag in storage for Edge mode
    chrome.storage.local.get(['edgeMode'], (result) => {
      const currentMode = result.edgeMode || false;
      const newMode = !currentMode;
      
      chrome.storage.local.set({ edgeMode: newMode }, () => {
        chrome.notifications.create({
          type: 'basic',
          iconUrl: 'icons/48.png',
          title: 'Edge Save Mode',
          message: newMode 
            ? 'Edge Mode enabled: Save dialog will always be shown for downloads' 
            : 'Edge Mode disabled: Using normal download behavior',
          priority: 2
        });
      });
    });
  } else if (info.menuItemId === 'debugDownloadPath') {
    // Show the user where downloads are saved
    debugLog('Debug: Checking download locations');
    chrome.downloads.search({}, (downloads) => {
      if (downloads && downloads.length > 0) {
        // Show the 3 most recent download locations
        const recentDownloads = downloads.slice(0, 3);
        recentDownloads.forEach(download => {
          debugLog(`Recent download path: ${download.filename}`);
          // Extract the directory path from the full file path
          const filePath = download.filename;
          const lastSlashIndex = filePath.lastIndexOf('/');
          const lastBackslashIndex = filePath.lastIndexOf('\\');
          const lastSeparatorIndex = Math.max(lastSlashIndex, lastBackslashIndex);
          const directoryPath = lastSeparatorIndex > -1 ? filePath.substring(0, lastSeparatorIndex) : 'Unknown';
          
          // Show notification with the directory path
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Download Directory',
            message: `Chrome is saving files to:\n${directoryPath}`,
            priority: 2
          });
        });
      } else {
        debugLog('No recent downloads found');
        chrome.notifications.create({
          type: 'basic',
          iconUrl: 'icons/48.png',
          title: 'Download Directory',
          message: 'No recent downloads found to determine the directory.',
          priority: 2
        });
      }
    });
    
    // Add a test download with explicit filename to debug the Chrome downloads API behavior
    debugLog('Creating test download with explicit filename...');
    
    // Create a simple text file
    const testBlob = new Blob(['This is a test file to check filename behavior'], { type: 'text/plain' });
    
    // Convert blob to data URL
    const reader = new FileReader();
    reader.onload = function() {
      const dataUrl = reader.result;
      
      // Try to download with explicit filename
      const testFilename = `test_file_${Date.now()}.txt`;
      debugLog(`Attempting to download with filename: ${testFilename}`);
      
      chrome.downloads.download({
        url: dataUrl,
        filename: testFilename,
        saveAs: false,
        conflictAction: 'uniquify'
      }, (downloadId) => {
        debugLog(`Test download started with ID: ${downloadId}`);
        
        // Check the actual filename used
        setTimeout(() => {
          chrome.downloads.search({ id: downloadId }, (results) => {
            if (results && results.length > 0) {
              const download = results[0];
              const fullPath = download.filename;
              const lastSeparatorIndex = Math.max(fullPath.lastIndexOf('/'), fullPath.lastIndexOf('\\'));
              const actualFilename = lastSeparatorIndex > -1 ? fullPath.substring(lastSeparatorIndex + 1) : fullPath;
              
              debugLog(`Test download filename: Expected "${testFilename}", Actual: "${actualFilename}"`);
              debugLog(`Test download full path: ${fullPath}`);
              
              chrome.notifications.create({
                type: 'basic',
                iconUrl: 'icons/48.png',
                title: 'Test Download Filename',
                message: `Expected: ${testFilename}\nActual: ${actualFilename}`,
                priority: 2
              });
            }
          });
        }, 1000); // Wait a second for the download to complete
      });
    };
    reader.readAsDataURL(testBlob);
  }
});

// Initialize the extension
chrome.action.onClicked.addListener(tab => {
  // Make sure we're on a valid tab and page has finished loading
  if (tab.url && tab.url.startsWith('http')) {
    // Check if the content script is already injected
    chrome.scripting.executeScript({
      target: {tabId: tab.id},
      func: () => {
        return typeof window.PageImageSaverLoaded !== 'undefined';
      }
    }).then(results => {
      // If content script is not loaded (or the check failed)
      if (!results || !results[0] || !results[0].result) {
        // Inject content script manually
        chrome.scripting.executeScript({
          target: {tabId: tab.id},
          files: ['extension_helpers.js', 'screenshot.js', 'content_script.js']
        }).then(() => {
          // Wait a moment for the script to initialize
          setTimeout(() => {
            chrome.tabs.sendMessage(tab.id, {action: 'findImages'}, response => {
              if (chrome.runtime.lastError) {
                console.error('Error sending message after injection:', chrome.runtime.lastError);
                chrome.tabs.create({ url: 'settings.html' });
              }
            });
          }, 500);
        }).catch(error => {
          console.error('Error injecting content script:', error);
          chrome.tabs.create({ url: 'settings.html' });
        });
      } else {
        // Content script is loaded, send message directly
        chrome.tabs.sendMessage(tab.id, {action: 'findImages'}, response => {
          if (chrome.runtime.lastError) {
            console.error('Error sending message to content script:', chrome.runtime.lastError);
            if (chrome.runtime.lastError.message && chrome.runtime.lastError.message.includes('Could not establish connection')) {
              chrome.tabs.create({ url: 'settings.html' });
            }
          }
        });
      }
    }).catch(error => {
      console.error('Error checking for content script:', error);
      chrome.tabs.create({ url: 'settings.html' });
    });
  } else {
    // Not a valid URL for content script, open settings page
    chrome.tabs.create({ url: 'settings.html' });
  }
});

// Handle keyboard shortcuts
chrome.commands.onCommand.addListener(command => {
  if (command === 'find_images' || command === 'take_screenshot') {
    chrome.tabs.query({active: true, currentWindow: true}, tabs => {
      const tab = tabs[0];
      if (tab && tab.url && tab.url.startsWith('http')) {
        // Check if content script is loaded
        chrome.scripting.executeScript({
          target: {tabId: tab.id},
          func: () => {
            return typeof window.PageImageSaverLoaded !== 'undefined';
          }
        }).then(results => {
          // If content script is not loaded (or the check failed)
          if (!results || !results[0] || !results[0].result) {
            // Inject content script manually
            chrome.scripting.executeScript({
              target: {tabId: tab.id},
              files: ['extension_helpers.js', 'screenshot.js', 'content_script.js']
            }).then(() => {
              // Wait a moment for script to initialize
              setTimeout(() => {
                const action = command === 'find_images' ? 'findImages' : 'takeScreenshot';
                chrome.tabs.sendMessage(tab.id, {action: action}, response => {
                  if (chrome.runtime.lastError) {
                    console.error(`Error sending ${action} message after injection:`, chrome.runtime.lastError);
                  }
                });
              }, 500);
            }).catch(error => {
              console.error('Error injecting content script:', error);
            });
          } else {
            // Content script is loaded, send message directly
            const action = command === 'find_images' ? 'findImages' : 'takeScreenshot';
            chrome.tabs.sendMessage(tab.id, {action: action}, response => {
              if (chrome.runtime.lastError) {
                console.error(`Error sending ${action} message to content script:`, chrome.runtime.lastError);
              }
            });
          }
        }).catch(error => {
          console.error('Error checking for content script:', error);
        });
      }
    });
  }
});

// Runs in the page's world so the image request can consume its preload.
function readPreloadedImageDimensions(url, crossOrigin, referrerPolicy) {
  const loaded = Array.from(document.images).find(image =>
    (image.currentSrc || image.src) === url && image.complete && image.naturalWidth > 0);
  if (loaded) return {width: loaded.naturalWidth, height: loaded.naturalHeight};

  return new Promise(resolve => {
    const image = new Image();
    function finish(dimensions) {
      image.onload = image.onerror = null;
      resolve(dimensions);
    }
    image.onload = () => finish({width: image.naturalWidth, height: image.naturalHeight});
    image.onerror = () => finish({loadFailed: true});
    if (crossOrigin !== null) image.crossOrigin = crossOrigin;
    image.referrerPolicy = referrerPolicy;
    image.src = url;
  });
}

async function captureSenderVisibleTab(sender, captureUrl) {
  const {id: tabId, windowId} = sender.tab || {};
  if (!Number.isInteger(tabId) || !Number.isInteger(windowId) || sender.frameId !== 0) {
    throw new Error('Screenshot capture requires a top-level page tab.');
  }

  // After pushState, sender.url can still name the originally loaded route.
  // Older content scripts omit captureUrl and retain the original URL check.
  const expectedUrl = captureUrl === undefined ? sender.url : captureUrl;
  let changed = false;
  function onActivated(active) {
    if (active.windowId === windowId && active.tabId !== tabId) changed = true;
  }
  function onUpdated(id, info) {
    if (id === tabId && (info.status === 'loading' || info.url !== undefined)) changed = true;
  }
  async function assertActive() {
    const [active] = await chromeCallback(callback =>
      chrome.tabs.query({active: true, windowId}, callback));
    if (changed || active?.id !== tabId || active.pendingUrl ||
        (captureUrl !== undefined && !takeoverSameUrl(sender.tab.url, expectedUrl)) ||
        !takeoverSameUrl(active.url, expectedUrl)) {
      throw new Error('Screenshot capture stopped because the active tab or page changed.');
    }
  }

  // Check each strip and discard pixels if activation or navigation changed
  // while Chrome was capturing, even if the original tab is active again.
  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    await assertActive();
    const response = await new Promise(resolve => {
      chrome.tabs.captureVisibleTab(windowId, {format: 'png', quality: 100}, dataUrl => {
        resolve(globalThis.PageImageSaverHelpers.buildCaptureVisibleTabResponse(chrome.runtime.lastError, dataUrl));
      });
    });
    await assertActive();
    return response;
  } finally {
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

// Handle image save requests
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (['saveImages', 'processScreenshot', 'testConnection'].includes(message.action)) {
    requireSettingsReady().then(
      () => handleMediaMessage(message, sender, sendResponse),
      () => sendResponse({success: false, error: 'Could not load storage settings. Try again.'})
    ).catch(() => sendResponse({success: false, error: 'Could not start the storage operation.'}));
    return true;
  }
  return handleMediaMessage(message, sender, sendResponse);
});

function handleMediaMessage(message, sender, sendResponse) {
  if (message.action === 'collectXVideos') {
    if (!sender.tab || !sender.documentId ||
        !sender.url?.startsWith('https://x.com/')) return false;
    chrome.scripting.executeScript({
      target: {tabId: sender.tab.id, documentIds: [sender.documentId]},
      world: 'MAIN', func: () => window.pageImageSaverXVideos?.() || []
    }).then(([injection]) => sendResponse(injection?.result || []), () => sendResponse([]));
    return true;
  } else if (message.action === 'probePreloadedImage') {
    if (!sender.tab || !sender.documentId || typeof message.url !== 'string' ||
        !/^https?:\/\//i.test(message.url)) return false;
    let blockedStatus;
    const webRequest = message.allowOrdinaryFallback ? chrome.webRequest : null;
    const requestFilter = {urls: ['<all_urls>'], types: ['image'], tabId: sender.tab.id};
    const probeRequests = new Map();
    // Record each request's first URL. Redirects keep the request ID even when
    // the original response headers are unavailable.
    function observeProbeRequest(details) {
      if (!details.requestId || probeRequests.has(details.requestId)) return;
      const sameDocument = details.documentId
        ? details.documentId === sender.documentId
        : Number.isInteger(sender.frameId) && details.frameId === sender.frameId;
      probeRequests.set(details.requestId, sameDocument && details.url === message.url);
    }
    function observeProbeHeaders(details) {
      if (probeRequests.get(details.requestId) &&
          (details.statusCode === 403 || details.statusCode === 429)) {
        blockedStatus = details.statusCode;
      }
    }
    // The image error event does not expose HTTP status, and timing may be unavailable.
    webRequest?.onBeforeRequest.addListener(observeProbeRequest, requestFilter);
    webRequest?.onHeadersReceived.addListener(observeProbeHeaders, requestFilter);
    function reply(result) {
      webRequest?.onBeforeRequest.removeListener(observeProbeRequest);
      webRequest?.onHeadersReceived.removeListener(observeProbeHeaders);
      sendResponse(blockedStatus ? {blockedStatus} : result);
    }
    chrome.scripting.executeScript({
      target: {tabId: sender.tab.id, documentIds: [sender.documentId]},
      world: 'MAIN',
      func: readPreloadedImageDimensions,
      args: [message.url, message.crossOrigin, message.referrerPolicy]
    }).then(([injection]) => reply(injection?.result ?? null), () => reply(null));
    return true;
  } else if (message.action === 'saveImages') {
    const images = message.images;
    const sourceInfo = {
      url: message.sourceUrl,
      title: message.pageTitle,
      timestamp: new Date().toISOString(),
      folderName: message.folderName
    };
    
    console.log(`Processing ${images.length} images from ${sourceInfo.url}`);
    
    // Check if we have valid settings for cloud storage or local download is enabled
    if (!isConfigValid() && (!CONFIG.local || !CONFIG.local.enabled)) {
      sendResponse({
        success: false, 
        error: 'Storage settings not configured and local download is disabled. Please go to extension settings.'
      });
      
      // Open settings page
      chrome.tabs.create({ url: 'settings.html' });
      return true;
    }
    
    // Start a processing job to handle the image uploads
    // We'll immediately send a provisional response to keep the channel open,
    // but we won't send the final response until everything is done
    let processingComplete = false;
    
    // Send an immediate provisional response to acknowledge receipt
    console.log(`[UPLOAD START] Sending provisional response for ${images.length} images`);
    sendResponse({
      success: true,
      provisional: true,
      message: 'Processing started, check console for progress',
      total: images.length
    });
    
    // Process images in batches to limit concurrent uploads
    processImagesInBatches(images, sourceInfo, sender.tab.id)
      .then(({results, stoppedStatus, unattemptedUrls}) => {
        processingComplete = true;
        
        const successCount = results.filter(r => r.success).length;
        const skippedCount = results.filter(r => !r.success && r.skipped).length;
        const failedCount = results.length - successCount - skippedCount;
        const incompleteEvidence = results.filter(r => r.nonRetryable)
          .map(r => ({url: r.image?.url, savedImagePath: r.savedImagePath,
            savedSidecarPath: r.savedSidecarPath || null, error: r.error}));
        console.log(`[UPLOAD FINAL] Upload process completed. Final stats: ${successCount} successful, ${skippedCount} skipped, ${failedCount} failed`);

        // Collect URLs that failed (not just skipped) so the content script can
        // remove them from alreadyUploadedUrls and allow a retry
        const failedUrls = results
          .filter(r => !r.success && !r.skipped && !r.nonRetryable && r.image && r.image.url)
          .map(r => r.image.url);

        const httpStatuses = [...new Set(results.map(r => r.downloadHttpStatus).filter(status =>
          Number.isInteger(status) && status >= 100 && status <= 599 && status !== stoppedStatus))]
          .sort((a, b) => a - b);
        const notices = [];
        if (stoppedStatus) {
          notices.push(`Save queue stopped after HTTP ${stoppedStatus}. You can retry manually later.`);
        }
        if (httpStatuses.length) {
          notices.push(`Image download HTTP status: ${httpStatuses.join(', ')}.`);
        }
        if (incompleteEvidence.length) {
          notices.push(`JSON sidecar evidence is incomplete. Image saved at ${incompleteEvidence[0].savedImagePath || 'an unknown Downloads path'}; inspect Downloads and repair its sidecar manually.`);
        }

        // Collect skip reasons for better user messaging
        const skipReasons = [...new Set(
          results.filter(r => !r.success && r.skipped).map(r => r.error)
        )];

        // Extract the local folder path from the first successful local save, if any
        const firstLocalResult = results.flatMap(r => r.results || []).find(r => r && r.type === 'local' && r.fullPath);
        const localFolder = firstLocalResult ? firstLocalResult.fullPath.substring(0, firstLocalResult.fullPath.lastIndexOf('/') + 1) : null;

        // Send a final completion message to the tab
        try {
          console.log(`[UPLOAD COMPLETE] Sending completion message to tab ${sender.tab.id}`);
          chrome.tabs.sendMessage(sender.tab.id, {
            action: 'uploadComplete',
            success: failedCount === 0,
            count: successCount,
            skipped: skippedCount,
            skipReasons,
            failures: failedCount,
            failedUrls,
            unattemptedUrls,
            stoppedStatus,
            incompleteEvidence,
            error: notices.join(' ') || (failedCount ? 'Some images could not be saved.' : undefined),
            total: results.length,
            localFolder,
            timestamp: Date.now()
          }, response => {
            console.log(`[UPLOAD COMPLETE] Completion message response:`, response || 'No response');
          });
        } catch (sendError) {
          // If we can't send the message, show a notification
          console.warn('[UPLOAD ERROR] Could not send completion message:', sendError);
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Image Upload Complete',
            message: `Saved ${successCount} of ${results.length} images`,
            priority: 2
          });
        }
      })
      .catch(error => {
        processingComplete = true;
        console.error('[UPLOAD ERROR] Error saving images:', error);
        
        // Send error completion message to tab
        try {
          console.log(`[UPLOAD ERROR] Sending error completion message to tab ${sender.tab.id}`);
          chrome.tabs.sendMessage(sender.tab.id, {
            action: 'uploadComplete',
            success: false, 
            error: error.message,
            timestamp: Date.now()
          }, response => {
            console.log(`[UPLOAD ERROR] Error completion message response:`, response || 'No response');
          });
        } catch (sendError) {
          // If we can't send the message, show a notification
          console.warn('[UPLOAD ERROR] Could not send error message:', sendError);
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Image Upload Error',
            message: `Error: ${error.message}`,
            priority: 2
          });
          console.log(`[UPLOAD NOTIFICATION] Created error notification since tab message failed`);
        }
      });
    
    return true; // Keep the message channel open for async response
  } else if (message.action === 'captureVisibleTab') {
    captureSenderVisibleTab(sender, message.captureUrl).then(sendResponse, error => sendResponse({error: error.message}));
    return true; // Keep the message channel open for async response
  } else if (message.action === 'processScreenshot') {
    // Handle screenshot upload
    const dataUrl = message.screenshot;
    const filename = message.filename;
    const metadata = message.metadata;
    
    console.log(`Processing screenshot: ${filename}`);
    
    // Check if cloud storage is valid or local download is enabled
    if (!isConfigValid() && (!CONFIG.local || !CONFIG.local.enabled)) {
      sendResponse({
        success: false, 
        error: 'Storage settings not configured and local download is disabled. Please go to extension settings.'
      });
      
      // Open settings page
      chrome.tabs.create({ url: 'settings.html' });
      return true;
    }
    
    // Convert data URL to Blob
    const byteString = atob(dataUrl.split(',')[1]);
    const mimeType = dataUrl.split(',')[0].split(':')[1].split(';')[0];
    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);
    
    for (let i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }
    
    const blob = new Blob([ab], { type: mimeType });
    
    // Get domain for organizing in folders if enabled
    let domain = '';
    if (CONFIG.useDomainFolders && metadata && metadata.url) {
      try {
        const urlObj = new URL(metadata.url);
        domain = urlObj.hostname;
        // Domain will be sanitized in the upload function
      } catch (e) {
        console.warn('Could not parse URL for domain folder:', e);
      }
    }
    
    const promises = [];
    
    if (CONFIG.local && CONFIG.local.enabled) {
      console.log('Local saving is configured, attempting screenshot download');
      const localFolder = CONFIG.local.subfolderPerDomain ? domain : '';
      promises.push(saveToDownloads(blob, filename, localFolder));
    }
    
    // Upload to cloud storage if configured
    if (isConfigValid()) {
      console.log('Cloud storage is configured, attempting screenshot upload');
      promises.push(uploadToStorage(blob, filename, { type: 'screenshot' }, metadata, domain));
    } else {
      console.log('Cloud storage not configured or invalid settings');
    }
    
    if (promises.length === 0) {
      console.error('No storage methods enabled. Please configure cloud storage in settings.');
      sendResponse({
        success: false,
        error: 'Cloud storage not configured. Please set up S3 or R2 storage in extension settings.'
      });
      return true;
    }
    
    // Wait for all operations to complete
    Promise.allSettled(promises)
      .then(results => {
        console.log('Screenshot save operations completed:', results);
        
        // Filter successful results
        const successfulResults = results.filter(r => r.status === 'fulfilled' && r.value?.success)
          .map(r => r.value);
        const saveError = results.find(r => r.status === 'fulfilled' && !r.value?.success && r.value?.error)
          ?.value.error || results.find(r => r.status === 'rejected')?.reason?.message ||
          'Failed to save screenshot';
        console.log('Successful operations:', successfulResults.length);
        
        try {
          if (successfulResults.length > 0) {
            sendResponse({
              success: true,
              url: successfulResults[0].url || 'File saved'
            });
          } else {
            sendResponse({
              success: false,
              error: saveError
            });
          }
        } catch (responseError) {
          console.warn('Could not send screenshot response, channel may be closed:', responseError);
          
          // Show notification instead
          if (successfulResults.length > 0) {
            chrome.notifications.create({
              type: 'basic',
              iconUrl: 'icons/48.png',
              title: 'Screenshot Saved',
              message: 'Screenshot was successfully saved to your storage.',
              priority: 2
            });
          } else {
            chrome.notifications.create({
              type: 'basic',
              iconUrl: 'icons/48.png',
              title: 'Screenshot Error',
              message: saveError,
              priority: 2
            });
          }
        }
      })
      .catch(error => {
        console.error('Error processing screenshot:', error);
        
        try {
          sendResponse({
            success: false,
            error: error.message
          });
        } catch (responseError) {
          console.warn('Could not send screenshot error response, channel may be closed');
          
          // Show notification instead
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Screenshot Error',
            message: `Error: ${error.message}`,
            priority: 2
          });
        }
      });
    
    return true; // Keep the message channel open for async response
  } else if (message.action === 'testConnection') {
    // Test connection with provided settings
    const testSettings = message.settings;
    const testBlob = dataURItoBlob('data:text/plain;base64,' + btoa('test file content'));
    const testFilename = message.testFile.filename;
    
    // Set a timeout to ensure sendResponse happens even if processing takes too long
    const responseTimeout = setTimeout(() => {
      console.warn('Connection test took too long, sending preliminary response');
      sendResponse({
        success: false,
        error: 'The connection test is taking longer than expected. This usually indicates connectivity issues.'
      });
    }, 10000); // 10 second timeout
    
    // Use the provided settings for this test instead of the global CONFIG
    uploadCloudObject(testBlob, testFilename, {type: 'test'}, {test: true}, testSettings)
      .then(result => {
        // Clear the timeout
        clearTimeout(responseTimeout);
        
        try {
          sendResponse({
            success: true,
            url: result.url
          });
        } catch (responseError) {
          console.warn('Could not send test connection response, channel may be closed:', responseError);
          
          // Show notification instead
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Connection Test',
            message: 'Connection test successful! Your storage is properly configured.',
            priority: 2
          });
        }
      })
      .catch(error => {
        // Clear the timeout
        clearTimeout(responseTimeout);
        
        console.error('Error testing connection:', error);
        
        try {
          sendResponse({
            success: false,
            error: error.message
          });
        } catch (responseError) {
          console.warn('Could not send test connection error response, channel may be closed');
          
          // Show notification instead
          chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/48.png',
            title: 'Connection Test Failed',
            message: `Error: ${error.message}`,
            priority: 2
          });
        }
      });
    
    return true; // Keep the message channel open for async response
  }
}

// Process images in controlled batches
async function processImagesInBatches(images, sourceInfo, tabId) {
  const variantsByImage = new Map();
  images = globalThis.PageImageSaverHelpers.dedupeManualImages(images, sourceInfo?.url, variantsByImage);
  const results = [];
  let stoppedStatus = null;
  const batchSize = CONFIG.maxConcurrentUploads;
  let totalCompleted = 0;
  let processedInCurrentInterval = 0;
  let successCount = 0;
  const updateInterval = CONFIG.progressUpdateInterval || 5;
  
  // Function to send progress updates to content script
  async function sendProgressUpdate(forceUpdate = false) {
    // Only send updates if we have a tab ID and either it's forced or we've hit the update interval
    if (tabId && (forceUpdate || processedInCurrentInterval >= updateInterval)) {
      processedInCurrentInterval = 0; // Reset the counter
      
      // ALWAYS log progress to console for debugging
      console.log(`[UPLOAD PROGRESS] ${totalCompleted}/${images.length} images processed (${successCount} successful)`);
      
      try {
        await new Promise((resolve) => {
          debugLog(`Sending progress update: ${totalCompleted}/${images.length} (${successCount} successful)`);
          
          // Also log when we're trying to send a message
          console.log(`[UPLOAD MSG] Sending progress update to tab ${tabId}: ${totalCompleted}/${images.length}`);
          
          chrome.tabs.sendMessage(
            tabId, 
            {
              action: 'uploadProgress',
              completed: totalCompleted,
              total: images.length,
              successCount: successCount,
              timestamp: Date.now()
            },
            (response) => {
              // Log the response
              console.log(`[UPLOAD MSG] Progress update response:`, response || 'No response');
              
              // Always resolve, even if there's an error
              // We don't want to block processing if updates fail
              resolve(response || {received: false});
            }
          );
          
          // Set a longer timeout for receiving responses
          setTimeout(() => {
            console.log(`[UPLOAD MSG] Progress update timed out after 2 seconds`);
            resolve({received: false, timedOut: true});
          }, 2000);
        });
      } catch (error) {
        console.warn('[UPLOAD ERROR] Failed to send progress update:', error);
        // Continue processing even if progress updates fail
      }
    }
  }
  
  try {
    console.log(`[UPLOAD START] Starting to process ${images.length} images in batches of ${batchSize}`);
    
    // Initial progress update
    await sendProgressUpdate(true);
    
    // Process in batches
    batches: for (let i = 0; i < images.length; i += batchSize) {
      const batch = images.slice(i, i + batchSize);
      console.log(`[UPLOAD BATCH] Processing batch ${Math.floor(i/batchSize) + 1} with ${batch.length} images (${i}-${Math.min(i + batchSize, images.length)})`);
      
      // Process each image in the batch with progress tracking
      for (let j = 0; j < batch.length; j++) {
        const image = batch[j];
        const imageIndex = i + j;
        
        console.log(`[UPLOAD IMAGE] Processing image ${imageIndex + 1}/${images.length}: ${image.url.substring(0, 50)}...`);
        
        // Process this single image
        const result = await processImage(image, sourceInfo);
        results.push(result);
        
        // Update counters
        totalCompleted++;
        processedInCurrentInterval++;
        if (result.success) {
          successCount++;
          console.log(`[UPLOAD SUCCESS] Image ${imageIndex + 1} uploaded successfully`);
        } else if (result.skipped) {
          console.log(`[UPLOAD SKIP] Image ${imageIndex + 1} skipped: ${result.error || 'filtered'}`);
        } else {
          console.log(`[UPLOAD FAIL] Image ${imageIndex + 1} failed: ${result.error || 'Unknown error'}`);
        }
        
        if (result.downloadHttpStatus === 403 || result.downloadHttpStatus === 429) {
          stoppedStatus = result.downloadHttpStatus;
          break batches;
        }

        // Send progress updates at regular intervals
        await sendProgressUpdate();
      }
      
      // Force a progress update after each batch completes
      await sendProgressUpdate(true);
      console.log(`[UPLOAD BATCH DONE] Batch ${Math.floor(i/batchSize) + 1} complete. Progress: ${totalCompleted}/${images.length}`);
    }
    
    // Final progress update
    await sendProgressUpdate(true);
    
    console.log(`[UPLOAD COMPLETE] Processed ${totalCompleted}/${images.length} images. Results: ${successCount} successful, ${totalCompleted - successCount} failed`);
    
  } catch (error) {
    console.error('Error in batch processing:', error);
    // Send one final update even on error
    await sendProgressUpdate(true);
  }
  const unattemptedUrls = [];
  if (stoppedStatus) {
    const blocked = images[totalCompleted - 1];
    for (const url of variantsByImage.get(blocked) ?? []) {
      if (url !== blocked.url) unattemptedUrls.push(url);
    }
    for (const image of images.slice(totalCompleted)) {
      unattemptedUrls.push(...(variantsByImage.get(image) ?? [image.url]));
    }
  }
  return {results, stoppedStatus, unattemptedUrls};
}

// Process a single image
async function processImage(image, sourceInfo) {
  try {
    // Download the image
    const isVideo = image.type === 'video';
    const imageBlob = await downloadImage(image.url, isVideo);
    
    // Check file size
    if (imageBlob.size < CONFIG.minFileSize) {
      console.log(`Skipping small image (${imageBlob.size} bytes, min ${CONFIG.minFileSize} bytes): ${image.url}`);
      return {
        success: false,
        image,
        error: `Image too small (${Math.round(imageBlob.size / 1024 * 10) / 10} KB, min ${Math.round(CONFIG.minFileSize / 1024)} KB)`,
        skipped: true
      };
    }

    // Check if it's a valid image file (based on content type) or a video stream
    const isStream = image.type === 'stream' || image.url.includes('.m3u8') || imageBlob.type.includes('mpegurl');
    if (isVideo ? !/^video\/mp4(?:;|$)/i.test(imageBlob.type) :
        !imageBlob.type.startsWith('image/') && !isStream) {
      console.log(`Skipping non-image content type (${imageBlob.type}): ${image.url}`);
      return {
        success: false,
        image,
        error: `Not a valid image (got ${imageBlob.type || 'unknown type'})`,
        skipped: true
      };
    }
    
    // Generate a filename
    const filename = getFilename(image.url, imageBlob.type);
    
    // Get domain for organizing in folders if enabled
    let domain = '';
    let isCustomFolder = false;
    if (sourceInfo && sourceInfo.folderName) {
      domain = sourceInfo.folderName;
      try {
        const urlObj = new URL(sourceInfo.url);
        if (domain !== urlObj.hostname) {
          isCustomFolder = true;
        }
      } catch (e) {}
    } else if (CONFIG.useDomainFolders && sourceInfo && sourceInfo.url) {
      try {
        const urlObj = new URL(sourceInfo.url);
        // Get domain from the source page URL, not the image URL
        domain = urlObj.hostname;
        // Domain will be sanitized in the upload function
      } catch (e) {
        console.warn('Could not parse URL for domain folder:', e);
      }
    }
    
    const promises = [];
    
    if (CONFIG.local && CONFIG.local.enabled) {
      debugLog('Local saving is configured, attempting download');
      const localFolder = (CONFIG.local.subfolderPerDomain || isCustomFolder) ? domain : '';
      promises.push(saveToDownloads(imageBlob, filename, localFolder));
      
      if (CONFIG.local.saveJson) {
        debugLog('JSON sidecar saving is configured, attempting download');
        const jsonFilename = filename.includes('.') ? filename.substring(0, filename.lastIndexOf('.')) + '.json' : filename + '.json';
        let actualWidth = null, actualHeight = null;
        try {
          const bmp = await createImageBitmap(imageBlob);
          actualWidth = bmp.width;
          actualHeight = bmp.height;
          bmp.close();
        } catch (e) {
          debugLog(`createImageBitmap failed for sidecar dimensions: ${e.message}`);
        }
        const metadata = {
          url: image.url,
          sourceUrl: sourceInfo ? sourceInfo.url : null,
          sourceTitle: sourceInfo ? sourceInfo.title : null,
          altText: image.alt || null,
          width: actualWidth ?? image.width ?? null,
          height: actualHeight ?? image.height ?? null,
          naturalWidth: actualWidth ?? image.naturalWidth ?? null,
          naturalHeight: actualHeight ?? image.naturalHeight ?? null,
          contentType: imageBlob.type || null,
          fileSizeBytes: imageBlob.size,
          savedAt: new Date().toISOString()
        };
        const jsonStr = JSON.stringify(metadata, null, 2);
        const jsonBlob = new Blob([jsonStr], { type: 'application/json' });
        // Run separately so a JSON write failure doesn't block the image save
        promises.push(
          saveToDownloads(jsonBlob, jsonFilename, localFolder)
            .then(result => ({...result, type: 'local-json'})).catch(err => {
            debugLog(`JSON sidecar write failed for ${filename}: ${err.message}`);
            return { success: false, type: 'local-json', error: err.message };
          })
        );
      }
    }
    
    // Upload to cloud storage if configured
    if (isConfigValid()) {
      debugLog('Cloud storage is configured, attempting upload');
      promises.push(uploadToStorage(imageBlob, filename, image, sourceInfo, domain));
    } else {
      debugLog('Cloud storage not configured or invalid settings');
    }
    
    if (promises.length === 0) {
      debugLog('No storage methods enabled. Please configure cloud storage in settings.');
      throw new Error('Storage not configured. Please set up S3 or R2 storage in extension settings.');
    }
    
    // Wait for all operations to complete
    console.log(`Starting ${promises.length} save operations`);
    const results = await Promise.all(promises);
    console.log('Save operations completed:', results);
    
    // Filter successful results
    const successfulResults = results.filter(r => r && r.success);
    console.log('Successful operations:', successfulResults.length);

    const imageSave = results.find(r => r && r.type === 'local' && r.success);
    const sidecarSave = results.find(r => r && r.type === 'local-json' && r.success);
    const sidecarFailure = results.find(r => r && r.type === 'local-json' && !r.success);
    if (sidecarFailure) {
      return {
        success: false,
        image,
        nonRetryable: true,
        savedImagePath: imageSave?.fullPath || null,
        error: `JSON sidecar save failed: ${sidecarFailure.error}. Image saved at ${imageSave?.fullPath || 'an unknown Downloads path'}; evidence is incomplete. Inspect Downloads and repair the sidecar manually.`,
        results: successfulResults
      };
    }
    if (imageSave && sidecarSave) {
      const stem = savedPath => {
        const name = savedPath.split('/').pop();
        return name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
      };
      if (stem(imageSave.fullPath) !== stem(sidecarSave.fullPath)) {
        return {success: false, image, nonRetryable: true,
          savedImagePath: imageSave.fullPath, savedSidecarPath: sidecarSave.fullPath,
          error: `JSON sidecar filename differs from saved image: ${imageSave.fullPath} and ${sidecarSave.fullPath}. Evidence is incomplete; inspect Downloads and repair the pair manually.`,
          results: successfulResults};
      }
    }
    
    // If at least one operation succeeded, consider the overall process a success
    if (successfulResults.length > 0) {
      debugLog(`Successfully saved ${filename}`);
      
      // Log more detailed information about where files were saved
      successfulResults.forEach(result => {
        if (result.type === 'local' && result.fullPath) {
          debugLog(`📁 IMAGE SAVED TO LOCAL PATH: ${result.fullPath}`);
        } else if (result.url) {
          debugLog(`🌐 IMAGE SAVED TO REMOTE URL: ${result.url}`);
        }
      });
      
      return { 
        success: true, 
        image, 
        results: successfulResults 
      };
    } else {
      throw new Error(results.find(result => result?.error)?.error || 'All save operations failed');
    };
  } catch (error) {
    console.error(`Error processing ${image.url}:`, error);
    return { 
      success: false, 
      image, 
      error: error.message,
      downloadHttpStatus: error.downloadHttpStatus
    };
  }
}

// Normalize Shopify CDN URLs to fetch the original full-size image.
// Shopify serves resized variants via query params (?width=N) and filename
// suffixes (_NxN.ext). Stripping these yields the original file.
function normalizeShopifyUrl(url) {
  try {
    const u = new URL(url);
    const isShopify = u.hostname.endsWith('.myshopify.com') ||
                      u.pathname.includes('/cdn/shop/') ||
                      u.pathname.includes('/cdn/s/files/');
    if (!isShopify) return url;

    // Strip width/height query params used for server-side resizing
    u.searchParams.delete('width');
    u.searchParams.delete('height');

    // Strip _NxM or _Nx size suffixes from the filename, e.g. image_300x400.jpg → image.jpg
    u.pathname = u.pathname.replace(/_\d+x(\d+)?(\.[a-zA-Z]+)$/, '$2');

    return u.toString();
  } catch {
    return url;
  }
}

// Download an image as a blob
async function downloadImage(url, isVideo = false) {
  url = normalizeShopifyUrl(url);
  const response = await fetch(url, isVideo ? {credentials: 'omit', redirect: 'error'} : {
    // Include credentials to handle images that require cookies
    credentials: 'include',
    // Add a user agent to avoid being blocked
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
    }
  });
  
  // Playback may use ranges, but this full-file GET must return a complete video.
  if (!response.ok || (isVideo && response.status !== 200)) {
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    const error = new Error(`Failed to download image: HTTP ${response.status}${statusText}`);
    error.downloadHttpStatus = response.status;
    throw error;
  }
  
  return await response.blob();
}

// Generate a valid filename from URL
function getFilename(url, contentType) {
  debugLog(`Generating filename from URL: ${url}`);
  debugLog(`Content type: ${contentType}`);
  
  try {
    // Try to extract the original filename if available
    if (CONFIG.preserveFilenames) {
      debugLog(`Preserve filenames is enabled`);
      const urlObj = new URL(url);
      const pathname = urlObj.pathname;
      let filename = pathname.substring(pathname.lastIndexOf('/') + 1);
      
      debugLog(`Original filename from pathname: "${filename}"`);
      
      // Clean the filename (remove query parameters, etc.)
      filename = filename.split('?')[0].split('#')[0];
      debugLog(`Cleaned filename: "${filename}"`);
      
      // If filename has a valid extension, use it
      if (filename && filename.includes('.')) {
        // The proxy may encode PNG/WebP bytes behind a .jpg URL.
        const mime = (contentType || '').split(';')[0].trim().toLowerCase();
        const knownImage = /^image\/(jpeg|png|gif|webp|avif|svg\+xml|bmp|tiff)$/.test(mime);
        if (knownImage) filename = filename.slice(0, filename.lastIndexOf('.')) + getExtensionFromContentType(mime);
        const sanitized = sanitizeFilename(filename);
        debugLog(`Using sanitized original filename: "${sanitized}"`);
        return sanitized;
      } else {
        debugLog(`Filename doesn't have a valid extension, will generate one`);
      }
    } else {
      debugLog(`Preserve filenames is disabled, will generate filename`);
    }
    
    // Generate a filename based on content type and timestamp
    const ext = getExtensionFromContentType(contentType);
    const timestamp = Date.now();
    const generatedName = `image_${timestamp}${ext}`;
    debugLog(`Generated filename: "${generatedName}"`);
    return generatedName;
  } catch (error) {
    debugLog(`❌ Error generating filename: ${error.message}`);
    const fallbackName = `image_${Date.now()}.jpg`;
    debugLog(`Using fallback filename: "${fallbackName}"`);
    return fallbackName;
  }
}

// Sanitize filename to be safe for storage
function sanitizeFilename(filename) {
  debugLog(`Sanitizing filename: "${filename}"`);
  
  // Split into base and extension before truncating so we don't chop the extension
  const lastDot = filename.lastIndexOf('.');
  const base = lastDot > 0 ? filename.substring(0, lastDot) : filename;
  const ext = lastDot > 0 ? filename.substring(lastDot) : '';

  const sanitizedBase = base.replace(/[^a-zA-Z0-9._-]/g, '_').substring(0, 90);
  const sanitizedExt = ext.replace(/[^a-zA-Z0-9._-]/g, '_');
  const sanitized = sanitizedBase + (sanitizedExt || '.jpg');

  debugLog(`Sanitized result: "${sanitized}"`);
  return sanitized;
}

// Extract base domain name (identifies the main domain without common subdomains)
function extractBaseDomain(domain) {
  try {
    // Split the domain into parts
    const parts = domain.split('.');
    
    // If we have only 2 parts (like example.com) or fewer, return as is
    if (parts.length <= 2) {
      return domain;
    }
    
    // Handle special cases for country-specific TLDs
    // For domains like example.co.uk, site.ac.jp, etc.
    const commonCountryTLDs = [
      'co.uk', 'co.jp', 'co.kr', 'co.nz', 'com.au', 'com.br', 'com.cn',
      'com.mx', 'com.tr', 'com.sg', 'or.jp', 'ne.jp', 'ac.jp', 'ac.uk',
      'or.kr', 'ne.kr', 'co.za', 'co.in', 'org.uk', 'net.au', 'org.au'
    ];
    
    // Join the last 2 parts
    const lastTwoParts = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    
    // Join the last 3 parts if dealing with country-specific domain
    if (commonCountryTLDs.includes(lastTwoParts)) {
      // For cases like example.co.uk - we want to keep "example.co.uk"
      if (parts.length === 3) {
        return domain;
      }
      // For cases like www.example.co.uk - we want to return "example.co.uk"
      return parts.slice(-3).join('.');
    }
    
    // Common subdomains to remove
    const commonSubdomains = ['www', 'store', 'shop', 'blog', 'mail', 'app', 'support', 'help'];
    
    // If first part is a common subdomain, remove it
    if (commonSubdomains.includes(parts[0])) {
      return parts.slice(1).join('.');
    }
    
    // For other cases, return the domain as-is
    return domain;
  } catch (e) {
    console.warn('Error extracting base domain:', e);
    return domain;
  }
}

// Sanitize domain name for folder use
function sanitizeDomain(domain) {
  // Extract the base domain first
  domain = extractBaseDomain(domain);
  
  // Remove characters that aren't allowed in folder names
  return domain.replace(/[^a-zA-Z0-9.-]/g, '_');
}

// Get file extension from content type
function getExtensionFromContentType(contentType) {
  debugLog(`Getting file extension for content type: ${contentType}`);
  
  if (!contentType) return '.jpg';
  contentType = contentType.split(';')[0].trim().toLowerCase();
  
  if (contentType.includes('mpegurl') || contentType.includes('m3u8')) {
    return '.m3u8';
  }
  
  const typeMap = {
    'video/mp4': '.mp4',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/tiff': '.tiff',
    'text/plain': '.txt'
  };
  
  const extension = typeMap[contentType] || '.jpg';
  debugLog(`Using extension: ${extension} for content type: ${contentType}`);
  return extension;
}

// Convert a Blob to a base64 data URL without FileReader or createObjectURL,
// both of which are unavailable in MV3 service workers.
async function blobToDataUrl(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunkSize = 0x8000; // 32 KB chunks to avoid call stack limits in btoa
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

// Download image to local disk via chrome.downloads.
// Uses a data URL (not a blob URL) because URL.createObjectURL is unavailable
// in MV3 service workers. The filename field sets the full subpath inside
// Downloads/ directly, so no onDeterminingFilename indirection is needed.
async function saveToDownloads(blob, filename, domain) {
  let localPath = globalThis.PageImageSaverHelpers.sanitizeFolderPath(CONFIG.local.baseFolder) || 'PageImageSaver';
  if (domain) {
    localPath += '/' + globalThis.PageImageSaverHelpers.sanitizeFolderPath(domain);
  }
  localPath += '/' + filename;
  localPath = localPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/');

  const dataUrl = await blobToDataUrl(blob);
  const savedPath = await globalThis.PageImageSaverHelpers.saveCaptureDownload(
    chrome, dataUrl, localPath, 120000, {conflictAction: 'overwrite'});
  return {success: true, type: 'local', fullPath: savedPath};
}

// Build the full storage path with optional domain subfolder
function buildStoragePath(baseFolderPath, filename, domain, useDomainFolders) {
  let folderPath = baseFolderPath || '';
  if (useDomainFolders && domain) {
    const sanitizedDomain = sanitizeDomain(domain);
    if (!folderPath.endsWith('/')) folderPath += '/';
    folderPath += sanitizedDomain + '/';
  }
  return folderPath + filename;
}

const CLOUD_RETRY_DEFAULTS = {enabled: true, showNotification: true, maxRetries: 3};

// Only normal image and screenshot saves enqueue failures. Return the failure
// as a result so the caller can still report its local downloads.
async function uploadToStorage(blob, filename, imageInfo, sourceInfo, domain = '') {
  const settings = CONFIG;
  waitingNormalUploads++;
  return withRetryQueue(async () => {
    waitingNormalUploads--;
    const upload = {filename, imageInfo, sourceInfo, settings, domain};
    const key = retryKey(upload);
    let queue;
    try {
      ({queue} = await readRetryQueue());
      // Persist retirement before the PUT so a failed storage write or worker
      // restart cannot replay stale bytes over a successful replacement.
      if (queue.has(key)) {
        queue.delete(key);
        await writeRetryQueue(queue.values());
      }
    } catch {
      const error = 'Cloud upload paused because the retry queue could not be checked or updated.';
      retryNotice('Cloud Upload Paused', error);
      return {success: false, error};
    }

    try {
      return await uploadCloudObject(blob, filename, imageInfo, sourceInfo, settings, domain);
    } catch (error) {
      if (!(settings.retry?.enabled ?? CLOUD_RETRY_DEFAULTS.enabled)) {
        return {success: false, error: error.message};
      }
      try {
        await appendFailedUpload(queue, blob, upload);
      } catch (storageError) {
        const quota = /quota/i.test(storageError.message);
        const message = quota
          ? 'Cloud upload failed. Browser storage is full, so this upload was not queued for retry.'
          : 'Cloud upload failed. Could not store the upload for retry.';
        retryNotice(quota ? 'Cloud Retry Storage Full' : 'Cloud Retry Save Failed', message);
        return {success: false, error: message};
      }
      if (settings.retry?.showNotification ?? CLOUD_RETRY_DEFAULTS.showNotification) {
        retryNotice('Upload Failed', 'A cloud upload failed. You can retry it from the extension menu.');
      }
      return {success: false, error: error.message};
    }
  });
}

function uploadCloudObject(blob, filename, imageInfo, sourceInfo, settings, domain = '') {
  const target = settings.useS3 ? settings.s3 : settings.r2;
  const path = buildStoragePath(target.folderPath, filename, domain, settings.useDomainFolders);
  return putCloudObject(blob, path, imageInfo, sourceInfo, settings);
}

// Dedicated debug logging function that ensures visibility in console
function debugLog(message, data) {
  const timestamp = new Date().toISOString();
  const prefix = '[PAGE-IMAGE-SAVER DEBUG]';
  
  if (data) {
    console.log(prefix, timestamp, message, data);
  } else {
    console.log(prefix, timestamp, message);
  }
}

// Check if the configuration is valid for cloud storage operations
function isConfigValid(settings = CONFIG) {
  const {s3, r2} = settings;
  if (settings.useS3) {
    return !!(s3?.accessKeyId && s3.secretAccessKey && s3.bucketName);
  }
  return !!(r2?.bucketName && r2.accountId &&
    (r2.useApiToken ? r2.apiToken : r2.accessKeyId && r2.secretAccessKey));
}

let retryQueueTail = Promise.resolve();
let activeRetry;
let waitingNormalUploads = 0;

function withRetryQueue(operation) {
  const result = retryQueueTail.then(operation);
  retryQueueTail = result.catch(() => {});
  return result;
}

// Allowlist fields before writing both new and legacy entries. The saved
// destination stays fixed while credentials are resolved for each retry run.
function retryEntry(entry) {
  const {filename, dataUrl, imageInfo, sourceInfo, domain, settings} = entry || {};
  if (typeof filename !== 'string' || typeof dataUrl !== 'string' ||
      !dataUrl.startsWith('data:') || typeof settings?.useS3 !== 'boolean') return null;
  const provider = settings.useS3 ? 's3' : 'r2';
  const target = settings[provider];
  if (typeof target?.bucketName !== 'string' || !target.bucketName) return null;
  const string = value => typeof value === 'string' ? value : undefined;
  const number = value => Number.isFinite(value) ? value : undefined;
  return {
    filename, dataUrl, domain: string(domain),
    imageInfo: imageInfo && {
      alt: string(imageInfo.alt), width: number(imageInfo.width), height: number(imageInfo.height),
      naturalWidth: number(imageInfo.naturalWidth), naturalHeight: number(imageInfo.naturalHeight)
    },
    sourceInfo: sourceInfo && {
      url: string(sourceInfo.url), title: string(sourceInfo.title), timestamp: string(sourceInfo.timestamp)
    },
    settings: {
      useS3: settings.useS3, addMetadata: !!settings.addMetadata, useDomainFolders: !!settings.useDomainFolders,
      [provider]: {
        bucketName: target.bucketName, folderPath: string(target.folderPath), makePublic: !!target.makePublic,
        ...(settings.useS3 ? {region: string(target.region)} :
          {accountId: string(target.accountId), useApiToken: !!target.useApiToken})
      }
    },
    retryCount: Number.isInteger(entry.retryCount) && entry.retryCount >= 0 ? entry.retryCount : 0
  };
}

function retryKey({settings, filename, domain}) {
  const target = settings.useS3 ? settings.s3 : settings.r2;
  const path = buildStoragePath(target.folderPath, filename, domain, settings.useDomainFolders);
  return JSON.stringify([settings.useS3, settings.useS3 ? target.region || 'us-east-1' : target.accountId,
    target.bucketName, path]);
}

async function readRetryQueue() {
  const {failedUploads} = await chromeCallback(done => chrome.storage.local.get({failedUploads: []}, done));
  const queue = new Map();
  for (const value of Array.isArray(failedUploads) ? failedUploads : []) {
    const entry = retryEntry(value);
    if (entry) {
      const key = retryKey(entry);
      queue.delete(key);
      queue.set(key, entry);
    }
  }
  return {queue, failedUploads};
}

function writeRetryQueue(entries) {
  return chromeCallback(done => chrome.storage.local.set({failedUploads: [...entries]}, done));
}

function retryNotice(title, message) {
  chrome.notifications.create({type: 'basic', iconUrl: 'icons/48.png', title, message, priority: 2});
}

async function appendFailedUpload(queue, blob, upload) {
  const dataUrl = await blobToDataUrl(blob);
  const entry = retryEntry({...upload, dataUrl});
  if (!entry) throw new Error('Invalid cloud retry entry');
  await writeRetryQueue([...queue.values(), entry].slice(-50));
}

function retryScope(settings) {
  const {useS3, useDomainFolders} = settings;
  const target = useS3 ? settings.s3 : settings.r2;
  if (!target) return null;
  return JSON.stringify([useS3, target.bucketName, target.folderPath || '',
    !!target.makePublic, !!useDomainFolders,
    useS3 ? target.region || 'us-east-1' : target.accountId,
    !useS3 && !!target.useApiToken]);
}

function retryFailedUploads() {
  if (activeRetry) return activeRetry;
  activeRetry = withRetryQueue(async () => {
    const {queue, failedUploads} = await readRetryQueue();
    const entries = [...queue.values()];
    if (JSON.stringify(failedUploads) !== JSON.stringify(entries)) {
      await writeRetryQueue(entries);
    }
    if (!entries.length) {
      retryNotice('Retry Uploads', 'No failed uploads found to retry.');
      return;
    }

    const current = await getCurrentSettings();
    const currentScope = retryScope(current);
    const hasCredentials = isConfigValid(current);
    retryNotice('Retrying Uploads', `Checking ${entries.length} failed uploads.`);
    const stillFailed = [];
    let succeeded = 0;
    let failed = 0;
    let unavailable = 0;
    const batchSize = 3;
    let next = 0;
    while (next < entries.length) {
      const batch = entries.slice(next, next + batchSize);
      const results = await Promise.all(batch.map(async entry => {
        if (!hasCredentials || retryScope(entry.settings) !== currentScope) {
          unavailable++;
          return entry;
        }
        try {
          const blob = dataURItoBlob(entry.dataUrl);
          const settings = {...current, addMetadata: current.addMetadata && entry.settings.addMetadata};
          await uploadCloudObject(blob, entry.filename, entry.imageInfo, entry.sourceInfo, settings, entry.domain);
          succeeded++;
        } catch {
          failed++;
          const retryCount = entry.retryCount + 1;
          if (retryCount < (current.retry?.maxRetries ?? CLOUD_RETRY_DEFAULTS.maxRetries)) {
            return {...entry, retryCount};
          }
        }
        return null;
      }));
      stillFailed.push(...results.filter(Boolean));
      next += batch.length;
      if (waitingNormalUploads > 0) break;
    }
    const deferred = entries.slice(next);
    stillFailed.push(...deferred);
    await writeRetryQueue(stillFailed);
    retryNotice('Retry Uploads Complete',
      `${succeeded} succeeded, ${failed} failed, ${unavailable} need matching cloud settings. ${stillFailed.length} still queued.` +
      (deferred.length ? ` ${deferred.length} deferred to let pending saves proceed.` : ''));
  }).catch(() => {
    retryNotice('Retry Error', 'Could not load settings or update the failed upload queue.');
  }).finally(() => {
    activeRetry = undefined;
  });
  return activeRetry;
}

// Utility function to convert data URI to Blob
function dataURItoBlob(dataURI) {
  // Convert base64/URLEncoded data component to raw binary data
  let byteString;
  if (dataURI.split(',')[0].indexOf('base64') >= 0) {
    byteString = atob(dataURI.split(',')[1]);
  } else {
    byteString = decodeURIComponent(dataURI.split(',')[1]);
  }

  // Separate out the mime component
  const mimeString = dataURI.split(',')[0].split(':')[1].split(';')[0];

  // Write the bytes of the string to a typed array
  const ia = new Uint8Array(byteString.length);
  for (let i = 0; i < byteString.length; i++) {
    ia[i] = byteString.charCodeAt(i);
  }

  return new Blob([ia], { type: mimeString });
}

// Detect browser type
function detectBrowser() {
  const userAgent = navigator.userAgent;
  let browserName;
  
  if (userAgent.match(/chrome|chromium|crios/i)) {
    browserName = "Chrome";
    if (userAgent.match(/edg/i)) {
      browserName = "Edge";
    }
  } else if (userAgent.match(/firefox|fxios/i)) {
    browserName = "Firefox";
  } else if (userAgent.match(/safari/i)) {
    browserName = "Safari";
  } else if (userAgent.match(/opr\//i)) {
    browserName = "Opera";
  } else {
    browserName = "Unknown";
  }
  
  return browserName;
}

// Log browser information
const browserType = detectBrowser();
console.log(`Page Image Saver background script loaded in ${browserType} browser.`);
debugLog(`🌐 Browser detected: ${browserType}`);
debugLog(`🔍 Full User Agent: ${navigator.userAgent}`);
