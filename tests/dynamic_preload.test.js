const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readSource = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const content = readSource('content_script.js');
const background = readSource('background.js');
const url = 'https://cdn.example.test/image.jpeg?width=1240';
const preloadSelector = 'link[rel~="preload" i][as="image" i]';

test('background image completions suppress sidebar preview URLs across redirects', () => {
  const events = {};
  const event = name => ({addListener(listener) { events[name] = listener; }});
  const discovered = [];
  const scope = {
    thumbnailRequestUrls: new Set([url]),
    handleDynamicImage(imageUrl) { discovered.push(imageUrl); },
    chrome: {
      runtime: {onMessage: event('message')},
      tabs: {sendMessage(_tab, data, callback) { events.message(data, {}, callback); }},
      webRequest: {onBeforeRedirect: event('redirect'), onCompleted: event('complete'),
        onErrorOccurred: event('error')}
    }
  };
  vm.createContext(scope);
  const listenerStart = content.indexOf('\nchrome.runtime.onMessage.addListener(');
  vm.runInContext(content.slice(listenerStart, content.indexOf('// Log that the content script has loaded')), scope);
  vm.runInContext(content.slice(content.indexOf('function imageRequestUrl('),
    content.indexOf('// Extract a clean filename')), scope);
  vm.runInContext(background.slice(background.indexOf('function isTrackingPixel('),
    background.indexOf('const settingsHelpers =')), scope);

  const request = {tabId: 4, type: 'image', url};
  events.complete({...request, requestId: 'direct'});
  const redirectedUrl = 'https://cdn.example.test/redirected.jpeg';
  events.redirect({...request, requestId: 'redirect', redirectUrl: redirectedUrl});
  events.complete({...request, requestId: 'redirect', url: redirectedUrl});
  assert.deepEqual(discovered, []);

  const variant = 'https://cdn.example.test/image.jpeg?width=640';
  events.complete({...request, requestId: 'page', url: variant});
  events.redirect({...request, requestId: 'error', redirectUrl: redirectedUrl});
  events.error({requestId: 'error'});
  assert.deepEqual(discovered, [variant]);
  assert.equal(vm.runInContext('redirectedImageRequests.size', scope), 0);
});

function loadDiscovery({preloaded = true, images = [], listed = false,
  srcset = '', deferLoad = false, rejectFirst = false, failPageProbe = false, failOrdinaryProbe = false,
  disconnected = false, pageStatus, redirected = false, preloads, timings = []} = {}) {
  const links = preloads ?? (preloaded ? [{
    href: srcset ? '' : url,
    baseURI: 'https://cdn.example.test/articles/base.html',
    crossOrigin: 'anonymous',
    referrerPolicy: 'no-referrer',
    imageSrcset: srcset
  }] : []);
  const document = {
    images,
    querySelectorAll(selector) {
      assert.equal(selector, preloadSelector);
      return links;
    }
  };
  const pageLoads = [];
  const isolatedLoads = [];
  const isolatedCrossOrigins = [];
  const injections = [];
  const pendingLoads = [];
  const timeouts = [];
  const requestListeners = new Set();
  const headerListeners = new Set();
  const emitRequest = details => {
    for (const observe of requestListeners) observe({documentId: 'page-document', frameId: 0, ...details});
  };
  const emitHeaders = details => {
    for (const observe of headerListeners) observe(details);
  };
  function imageRequestEvent(listeners) {
    return {
      addListener(callback, filter) {
        assert.equal(filter.tabId, 9);
        assert.deepEqual(Array.from(filter.types), ['image']);
        listeners.add(callback);
      },
      removeListener(callback) { listeners.delete(callback); }
    };
  }
  class PageImage {
    set src(value) {
      pageLoads.push({url: value, crossOrigin: this.crossOrigin, referrerPolicy: this.referrerPolicy});
      this.naturalWidth = 1240;
      this.naturalHeight = 800;
      emitRequest({url: value, requestId: 'probe'});
      if (pageStatus) {
        const responseUrl = redirected ? value + '&dest=1' : value;
        if (redirected) {
          // The initial request can be observable even when its headers are not.
          if (pageStatus === 403) emitHeaders({url: value, statusCode: 302, requestId: 'probe'});
          emitRequest({url: responseUrl, requestId: 'probe'});
        }
        emitHeaders({url: responseUrl, statusCode: pageStatus, requestId: 'probe'});
      }
      const finish = () => failPageProbe ? this.onerror() : this.onload();
      if (deferLoad) pendingLoads.push(finish);
      else finish();
    }
  }
  const page = vm.createContext({document, Image: PageImage,
    setTimeout(callback, ms) { timeouts.push({callback, ms}); },
    clearTimeout() {}});
  let listener;
  const worker = {
    chrome: {
      runtime: {onMessage: {addListener(callback) { listener = callback; }}},
      webRequest: {
        onBeforeRequest: imageRequestEvent(requestListeners),
        onHeadersReceived: imageRequestEvent(headerListeners)
      },
      scripting: {
        async executeScript(injection) {
          injections.push(injection);
          if (rejectFirst && injections.length === 1) throw new Error('fixture injection failure');
          const probe = vm.runInContext(`(${injection.func})`, page);
          return [{result: await probe(...injection.args)}];
        }
      }
    }
  };
  vm.runInNewContext(background.slice(background.indexOf('function readPreloadedImageDimensions('),
    background.indexOf('// Process images in controlled batches')), worker);

  const acknowledgements = [];
  const scope = {
    document, console, URL, location: new URL(url), discoveredUrls: new Set(), dynamicImageObjs: [],
    window: {matchMedia: query => ({matches: query === '(max-width: 600px)'})},
    performance: {
      getEntriesByName: (name, type) => {
        assert.equal(type, 'resource');
        return timings.filter(entry => entry.name === name);
      }
    },
    allImagesCache: [], currentFilteredImages: listed ? [{url}] : [],
    domainSettings: {minWidth: 50, minHeight: 50}, scheduleUpdateImageList() {},
    filenameFromUrl: () => 'image.jpeg',
    Image: class {
      set src(value) {
        isolatedLoads.push(value);
        isolatedCrossOrigins.push(this.crossOrigin ?? null);
        this.naturalWidth = 100;
        this.naturalHeight = 150;
        if (failOrdinaryProbe) this.onerror();
        else this.onload();
      }
    },
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          if (disconnected) {
            this.lastError = {message: 'fixture connection closed'};
            callback();
            this.lastError = undefined;
            return;
          }
          acknowledgements.push(new Promise(resolve => {
            assert.equal(listener(message, {tab: {id: 9}, documentId: 'page-document', frameId: 0}, response => {
              callback(response);
              resolve();
            }), true);
          }));
        }
      }
    }
  };
  vm.runInNewContext(content.slice(content.indexOf('function matchesImagePreload('),
    content.indexOf('function findAllImages(')), scope);
  return {scope, pageLoads, isolatedLoads, isolatedCrossOrigins, injections,
    acknowledgements, pendingLoads, timeouts, requestListeners, headerListeners,
    emitRequest, emitHeaders};
}

test('a completed page image supplies dimensions without a second image request', async () => {
  const img = {src: 'https://cdn.example.test/placeholder.jpeg', currentSrc: url,
    complete: true, naturalWidth: 640, naturalHeight: 480};
  const {scope, pageLoads, isolatedLoads, injections, acknowledgements} =
    loadDiscovery({images: [img], listed: true});
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.equal(scope.dynamicImageObjs[0].width, 640);
  assert.equal(scope.currentFilteredImages.length, 1);
  assert.equal(pageLoads.length, 0);
  assert.equal(isolatedLoads.length, 0);
  assert.equal(injections[0].world, 'MAIN');
  assert.equal(injections[0].target.tabId, 9);
  assert.deepEqual(Array.from(injections[0].target.documentIds), ['page-document']);
});

test('a preload without an img is discovered once using the page world and preload request settings', async () => {
  const {scope, pageLoads, isolatedLoads, injections, acknowledgements} = loadDiscovery({
    timings: [{name: url, initiatorType: 'img', startTime: 50}]
  });
  scope.handleDynamicImage(url);
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.equal(injections.length, 1);
  assert.deepEqual(pageLoads, [{url, crossOrigin: 'anonymous', referrerPolicy: 'no-referrer'}]);
  assert.deepEqual(isolatedLoads, []);
  assert.equal(scope.dynamicImageObjs.length, 1);
  assert.equal(scope.dynamicImageObjs[0].height, 800);
  assert.equal(scope.currentFilteredImages.length, 1);
});

test('nonpreloaded images keep the existing probe and URL deduplication', () => {
  const {scope, isolatedLoads, injections} = loadDiscovery({preloaded: false});
  scope.handleDynamicImage(url);
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(injections.length, 0);
  assert.equal(scope.dynamicImageObjs.length, 1);
  assert.equal(scope.dynamicImageObjs[0].width, 100);
});

test('an inactive media preload leaves discovery on the ordinary image path', () => {
  const {scope, isolatedLoads, injections} = loadDiscovery({
    preloads: [{href: url, media: '(min-width: 601px)', crossOrigin: 'anonymous'}]
  });
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(injections.length, 0);
  assert.equal(scope.dynamicImageObjs.length, 1);
});

test('a matching media preload supplies request settings when an inactive link comes first', async () => {
  const {scope, pageLoads, isolatedLoads, acknowledgements} = loadDiscovery({
    preloads: [
      {href: url, media: '(min-width: 601px)', crossOrigin: 'anonymous', referrerPolicy: 'no-referrer'},
      {href: url, media: '(max-width: 600px)', crossOrigin: 'use-credentials', referrerPolicy: 'origin'}
    ]
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.deepEqual(pageLoads, [{url, crossOrigin: 'use-credentials', referrerPolicy: 'origin'}]);
  assert.deepEqual(isolatedLoads, []);
});

test('responsive preloads with a relative candidate reach the page probe without an href', async () => {
  const {scope, pageLoads, isolatedLoads, acknowledgements} = loadDiscovery({
    srcset: 'other.jpeg?crop=1,2 640w, ../image.jpeg?width=1240 1240w',
    timings: [{name: url, initiatorType: 'img', startTime: 50},
      {name: url, initiatorType: 'link', startTime: 20}]
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.equal(pageLoads[0].url, url);
  assert.deepEqual(isolatedLoads, []);
  assert.equal(scope.dynamicImageObjs[0].width, 1240);
});

for (const initiatorType of ['img', 'css']) {
  test(`a responsive candidate fetched by ${initiatorType} uses the ordinary probe`, () => {
    const {scope, isolatedLoads, injections} = loadDiscovery({
      srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x',
      timings: [{name: url, initiatorType, startTime: 50},
        {name: 'https://cdn.example.test/articles/small.jpeg', initiatorType: 'link', startTime: 20}]
    });
    scope.handleDynamicImage(url);
    assert.deepEqual(isolatedLoads, [url]);
    assert.equal(injections.length, 0);
    assert.equal(scope.dynamicImageObjs[0].width, 100);
  });
}

test('independent timing for a responsive link href also selects the ordinary probe', () => {
  const {scope, isolatedLoads, injections} = loadDiscovery({
    preloads: [{href: url, imageSrcset: 'small.jpeg 1x, large.jpeg 2x'}],
    timings: [{name: url, initiatorType: 'css', startTime: 50}]
  });
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(injections.length, 0);
});

test('late timing for an earlier independent request recovers a failed responsive probe once', async () => {
  const timings = [];
  const {scope, isolatedLoads, injections, acknowledgements} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', timings, failPageProbe: true
  });
  scope.handleDynamicImage(url);
  timings.push({name: url, initiatorType: 'img', startTime: 50});
  await Promise.all(acknowledgements);
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(injections.length, 1);
  assert.equal(scope.dynamicImageObjs.length, 1);
});

test('a failed responsive CORS probe recovers when timing entries are unavailable', async () => {
  const {scope, isolatedLoads, isolatedCrossOrigins, injections, acknowledgements} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', failPageProbe: true
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.deepEqual(isolatedCrossOrigins, [null]);
  assert.equal(injections.length, 1);
  assert.equal(scope.dynamicImageObjs[0].width, 100);
});

test('the ordinary fallback runs only once when it also fails', async () => {
  const {scope, isolatedLoads, injections, acknowledgements} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x',
    failPageProbe: true, failOrdinaryProbe: true
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(injections.length, 1);
  assert.equal(scope.dynamicImageObjs.length, 0);
  assert.equal(scope.discoveredUrls.has(url), true);
});

for (const pageStatus of [403, 429]) {
  test(`HTTP ${pageStatus} after a redirect prevents another request`, async () => {
    const {scope, isolatedLoads, acknowledgements, requestListeners, headerListeners} = loadDiscovery({
      srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', failPageProbe: true, pageStatus, redirected: true
    });
    scope.handleDynamicImage(url);
    await Promise.all(acknowledgements);
    scope.handleDynamicImage(url);
    assert.deepEqual(isolatedLoads, []);
    assert.equal(requestListeners.size, 0);
    assert.equal(headerListeners.size, 0);
    assert.equal(scope.discoveredUrls.has(url), true);
  });

  test(`HTTP ${pageStatus} on a responsive CORS probe prevents fallback`, async () => {
    const {scope, isolatedLoads, injections, acknowledgements, headerListeners} = loadDiscovery({
      srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', failPageProbe: true, pageStatus
    });
    scope.handleDynamicImage(url);
    await Promise.all(acknowledgements);
    scope.handleDynamicImage(url);
    assert.deepEqual(isolatedLoads, []);
    assert.equal(injections.length, 1);
    assert.equal(headerListeners.size, 0);
    assert.equal(scope.discoveredUrls.has(url), true);
  });
}

test('blocked responses on unrelated request IDs do not suppress the fallback', async () => {
  const {scope, isolatedLoads, acknowledgements, pendingLoads, emitRequest, emitHeaders} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', deferLoad: true, failPageProbe: true
  });
  const destination = url + '&dest=1';
  scope.handleDynamicImage(url);
  emitHeaders({url, statusCode: 302, requestId: 'probe'});
  emitRequest({url: destination, requestId: 'probe'});
  emitRequest({url: destination, requestId: 'independent'});
  emitHeaders({url: destination, statusCode: 403, requestId: 'independent'});
  emitRequest({url: 'https://cdn.example.test/other.jpeg', requestId: 'redirecting'});
  emitRequest({url, requestId: 'redirecting'});
  emitHeaders({url, statusCode: 429, requestId: 'redirecting'});
  emitRequest({url, requestId: 'different-document', documentId: 'other-page'});
  emitHeaders({url, statusCode: 403, requestId: 'different-document'});
  emitHeaders({url: destination, statusCode: 200, requestId: 'probe'});
  pendingLoads[0]();
  await Promise.all(acknowledgements);
  assert.deepEqual(isolatedLoads, [url]);
  assert.equal(scope.dynamicImageObjs[0].width, 100);
});

test('a disconnected runtime releases a responsive URL without a fallback', () => {
  const {scope, isolatedLoads, injections} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', disconnected: true
  });
  scope.handleDynamicImage(url);
  assert.deepEqual(isolatedLoads, []);
  assert.equal(injections.length, 0);
  assert.equal(scope.discoveredUrls.has(url), false);
});

test('a failed responsive probe without CORS releases the URL without a fallback', async () => {
  const {scope, isolatedLoads, acknowledgements} = loadDiscovery({
    preloads: [{href: url, imageSrcset: 'small.jpeg 1x, large.jpeg 2x', crossOrigin: null}],
    failPageProbe: true
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.deepEqual(isolatedLoads, []);
  assert.equal(scope.discoveredUrls.has(url), false);
});

test('a slow responsive preload without timing entries keeps listening for dimensions', async () => {
  const {scope, pendingLoads, timeouts, acknowledgements} = loadDiscovery({
    srcset: 'small.jpeg 1x, ../image.jpeg?width=1240 2x', deferLoad: true
  });
  scope.handleDynamicImage(url);
  assert.equal(pendingLoads.length, 1);
  for (const {callback, ms} of timeouts) if (ms <= 6000) callback();
  pendingLoads[0]();
  await Promise.all(acknowledgements);
  assert.equal(scope.dynamicImageObjs[0].width, 1240);
});

test('a missing page probe result releases the URL for a later discovery notification', async () => {
  const {scope, injections, acknowledgements} = loadDiscovery({rejectFirst: true});
  scope.handleDynamicImage(url);
  await acknowledgements[0];
  assert.equal(scope.discoveredUrls.has(url), false);
  scope.handleDynamicImage(url);
  await acknowledgements[1];
  assert.equal(injections.length, 2);
  assert.equal(scope.dynamicImageObjs.length, 1);
});

test('X media completions target only the requesting document and skip failed requests', () => {
  let complete;
  const sent = [];
  const event = {addListener() {}};
  const chrome = {
    webRequest: {onBeforeRedirect: event, onErrorOccurred: event,
      onCompleted: {addListener(listener) { complete = listener; }}},
    tabs: {sendMessage(tab, message, target) { sent.push([tab, message.action, target.documentId]); }}
  };
  vm.runInNewContext(background.slice(background.indexOf('function isTrackingPixel('),
    background.indexOf('const settingsHelpers =')), {chrome});
  const request = {tabId: 5, documentId: 'old', statusCode: 206, url: 'https://video.twimg.com/tweet_video/v.mp4?tag=1'};
  complete(request);
  complete({...request, url: 'https://video.twimg.com/amplify_video/1/pl/master.m3u8', statusCode: 200});
  complete({...request, documentId: undefined});
  complete({...request, statusCode: 403});
  complete({...request, statusCode: 429});
  assert.deepEqual(sent, [[5, 'dynamicXVideo', 'old'], [5, 'dynamicStreamLoaded', 'old']]);
});
