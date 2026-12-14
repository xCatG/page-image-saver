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

test('Polish catalog scopes keep lingerie-style sleepwear and exclude other sleepwear', () => {
  const include = [
    'High Bikini Briefs', 'Lace Gown', 'Babydoll Mesh', 'Lace Chemise', 'Satin Slip', 'Long Nightgown', 'Lace Nightdress',
    'Koszula nocna Gaia', 'Koszulka damska nocna Elba', 'Negligée', 'Peignoir lingerie set',
    'Komplet z peniuarem i halką'
  ];
  const exclude = [
    'Pajamas', 'Pyjama set', 'Piżama damska', 'Short pajama set', 'Shortdoll',
    'Satin Robe', 'Dressing gown', 'Evening Gown', 'Wedding Gown', 'Ball Gown', 'Bridal Gown', 'Szlafrok', 'Peniuar Midnight', 'Sleep shirt',
    'Sleep tee', 'Koszulka Elba', 'Swimwear bikini top', 'Kostium kąpielowy'
  ];
  for (const fixture of fixtures) {
    const config = require('../site_config/' + new URL(fixture.url).hostname + '.json');
    for (const name of include)
      assert.equal(classifyTakeoverScope({name}, config).decision, 'include', name);
    for (const name of exclude)
      assert.equal(classifyTakeoverScope({name}, config).decision, 'exclude', name);
    assert.equal(classifyTakeoverScope({name: 'Midnight', category: 'Sleepwear'}, config).decision, 'review');
    assert.equal(classifyTakeoverScope({name: 'Lace Gown', category: 'Dressing Gowns'}, config).decision, 'exclude');
    for (const category of ['SWIMWEAR', 'Kostiumy kąpielowe', 'Stroje kąpielowe']) {
      assert.equal(classifyTakeoverScope({name: 'High Bikini Briefs', category}, config).decision, 'exclude');
    }
    for (const name of ['Pas do pończoch z koronki', 'Pas podwiązkowy', 'Lace Suspender', 'Garter Belt'])
      assert.equal(classifyTakeoverScope({name, category: 'Akcesoria'}, config).decision, 'include', name);
    for (const name of ['Pończochy do pasa', 'Rajstopy', 'Stockings', 'Tights'])
      assert.equal(classifyTakeoverScope({name, category: 'Lingerie'}, config).decision, 'exclude', name);
  }
});

test('GAIA discovery allows the nightdress category and keeps its lingerie-style cards', () => {
  const config = require('../site_config/www.gaia.com.pl.json');
  const inspect = helpers.siteHooks[config.listing.inspector].inspectListing;
  const source = 'https://www.gaia.com.pl/na-noc/';
  const filter = '/filtr/marka-1/gaia-1/';
  const cards = [
    {slug: 'koszula-nocna-luna', title: 'Koszula nocna Luna'},
    {slug: 'pizama-luna', title: 'Piżama Luna'},
    {slug: 'koszulka-elba', title: 'Koszulka Elba'},
    {slug: 'midnight', title: 'Midnight'}
  ];
  const doc = {querySelector: () => null, querySelectorAll: () => cards.map(card => ({
    href: 'https://www.gaia.com.pl/' + card.slug, getAttribute: () => card.title,
    closest: () => ({querySelector: () => ({textContent: 'GAIA'})})
  }))};
  const listing = inspect(doc, source + 'koszule-nocne' + filter, config);
  assert.deepEqual(listing.products, ['https://www.gaia.com.pl/koszula-nocna-luna']);
  assert.throws(() => inspect(doc, source + 'pizamy-damskie' + filter, config), /GAIA-filtered/);
});
