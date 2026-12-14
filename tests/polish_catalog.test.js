const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const helpers = require('../extension_helpers');
const {classifyTakeoverScope, endCheckPasses} = require('../takeover_runner');
const fixtures = require('./fixtures/polish-catalog-probes.json');

const source = fs.readFileSync(path.join(__dirname, '..', 'content_script.js'), 'utf8');
const captureSource = source.slice(source.indexOf('function captureJsonLd()'),
  source.indexOf('function captureSwatchColor()'));

function page(fixture, config, images = fixture.images, product = fixture.product) {
  const value = textContent => ({textContent});
  const attribute = (key, content) => ({
    getAttribute: name => name === key ? content : null,
  });
  const selectors = {
    'link[rel="canonical"]': {href: fixture.url},
    [config.product.pageSelector]: {},
    '.button-option-variants[data-selected="true"][title]': attribute('title', fixture.swatch)
  };
  const rows = {
    '.traits__item': fixture.trait ? [{
      querySelector: selector => value(selector === '.traits__label' ? 'Colour' : fixture.trait)
    }] : [],
    'script[type="application/ld+json"]': [value(JSON.stringify(product))],
    [config.product.allImagesSelector]: images.map(raw => attribute(config.product.galleryAttribute, raw))
  };
  const sandbox = {document: {
    querySelector: selector => selectors[selector] || null,
    querySelectorAll: selector => rows[selector] || []
  }, PageImageSaverHelpers: helpers, URL, window: {location: new URL(fixture.url)}};
  vm.runInNewContext(captureSource, sandbox);
  return sandbox;
}

for (const fixture of fixtures) {
  const config = require('../site_config/' + new URL(fixture.url).hostname + '.json');
  test(config.domain + ' probe facts and exact full-size gallery', () => {
    const browser = page(fixture, config, [...fixture.images, fixture.images[0]]);
    const evidence = browser.capturePageProductEvidence(config);
    assert.deepEqual(evidence.facts, fixture.facts);
    assert.deepEqual(browser.captureGallery(config, 'site'), fixture.expectedImages);
    assert.equal(browser.captureProductSeen(config), true);
    assert.equal(classifyTakeoverScope(evidence.facts, config).decision, 'include');
  });
  test(config.domain + ' gallery rejects foreign images and thumbnails', () => {
    for (const bad of [fixture.thumbnail, 'https://example.test/foreign.jpg']) {
      const browser = page(fixture, config, [fixture.images[0], bad]);
      assert.throws(() => browser.captureGallery(config, 'site'), /invalid original URL/);
    }
  });
}

test('GAIA rejects a non-GAIA PDP imported in a fixed queue', () => {
  const gaia = fixtures.find(fixture => fixture.product.sku === 'BS0059-CZA');
  const config = require('../site_config/www.gaia.com.pl.json');
  const browser = page(gaia, config, gaia.images, {...gaia.product, brand: {name: 'BELLA MISTERIA'}});
  assert.throws(() => browser.capturePageProductEvidence(config), /outside GAIA scope/);
});

test('GAIA accepts sequential filter-preserving pagination and a positive final pager', () => {
  const config = require('../site_config/www.gaia.com.pl.json');
  const inspect = helpers.siteHooks[config.listing.inspector].inspectListing;
  const seed = 'https://www.gaia.com.pl/biustonosz/filtr/marka-1/gaia-1/';
  const product = 'https://www.gaia.com.pl/biustonosz-nancy-art-059-125779';
  function listing({next = null, current = '1', last = false, brand = 'GAIA'} = {}) {
    const anchor = {href: product, getAttribute: () => 'Biustonosz Nancy (059)',
      closest: () => ({querySelector: () => ({textContent: brand})})};
    return {querySelectorAll: () => [anchor], querySelector(selector) {
      if (selector === config.listing.pagination.nextSelector) return next && {href: next};
      if (selector === config.listing.endCheck.selector) return last ? {} : null;
      return current && {textContent: current};
    }};
  }
  const first = inspect(listing({next: seed + '?p=2'}), seed, config);
  assert.deepEqual(first.products, [product]);
  assert.equal(first.next, seed + '?p=2');
  assert.equal(endCheckPasses(config, first, [], 1), false);
  const last = inspect(listing({current: '2', last: true}), seed + '?p=2', config);
  assert.equal(endCheckPasses(config, last, [], 1), true);
  const missing = inspect(listing({current: null}), seed, config);
  assert.equal(endCheckPasses(config, missing, [], 1), false);
  assert.throws(() => inspect(listing(), 'https://www.gaia.com.pl/biustonosz/', config), /GAIA-filtered/);
  assert.throws(() => inspect(listing({next: seed + '?p=3'}), seed, config), /unexpected next/);
  assert.throws(() => inspect(listing({brand: 'BELLA MISTERIA'}), seed, config), /brand filter/);
});
