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

function loadDiscovery({preloaded = true, images = [], listed = false,
  srcset = '', deferLoad = false, rejectFirst = false, preloads} = {}) {
  const links = preloads ?? (preloaded ? [{
    href: srcset ? '' : url,
    baseURI: 'https://cdn.example.test/articles/base.html',
    crossOrigin: 'anonymous',
    referrerPolicy: 'no-referrer',
    getAttribute: name => name === 'imagesrcset' ? srcset : null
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
  const injections = [];
  const pendingLoads = [];
  const timeouts = [];
  class PageImage {
    set src(value) {
      pageLoads.push({url: value, crossOrigin: this.crossOrigin, referrerPolicy: this.referrerPolicy});
      this.naturalWidth = 1240;
      this.naturalHeight = 800;
      if (deferLoad) pendingLoads.push(() => this.onload?.());
      else this.onload();
    }
  }
  const page = vm.createContext({document, Image: PageImage,
    setTimeout(callback, ms) { timeouts.push({callback, ms}); },
    clearTimeout() {}});
  let listener;
  const worker = {
    chrome: {
      runtime: {onMessage: {addListener(callback) { listener = callback; }}},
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
    document, console, URL, discoveredUrls: new Set(), dynamicImageObjs: [],
    window: {matchMedia: query => ({matches: query === '(max-width: 600px)'})},
    currentFilteredImages: listed ? [{url}] : [],
    domainSettings: {minWidth: 50, minHeight: 50}, scheduleUpdateImageList() {},
    filenameFromUrl: () => 'image.jpeg',
    Image: class {
      set src(value) {
        isolatedLoads.push(value);
        this.naturalWidth = 100;
        this.naturalHeight = 150;
        this.onload();
      }
    },
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          acknowledgements.push(new Promise(resolve => {
            assert.equal(listener(message, {tab: {id: 9}, documentId: 'page-document'}, response => {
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
  return {scope, pageLoads, isolatedLoads, injections, acknowledgements, pendingLoads, timeouts};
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
  const {scope, pageLoads, isolatedLoads, injections, acknowledgements} = loadDiscovery();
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
    srcset: 'other.jpeg?crop=1,2 640w, ../image.jpeg?width=1240 1240w'
  });
  scope.handleDynamicImage(url);
  await Promise.all(acknowledgements);
  assert.equal(pageLoads[0].url, url);
  assert.deepEqual(isolatedLoads, []);
  assert.equal(scope.dynamicImageObjs[0].width, 1240);
});

test('a slow preload-only probe keeps listening for its dimensions', async () => {
  const {scope, pendingLoads, timeouts, acknowledgements} = loadDiscovery({deferLoad: true});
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
