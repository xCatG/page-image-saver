const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const helpers = require('../extension_helpers');
const {classifyTakeoverScope} = require('../takeover_runner');
const rows = require('./fixtures/uk-storefronts-expected.json');
const source = fs.readFileSync(require.resolve('../content_script.js'), 'utf8');

function loadFixture(row) {
  const config = require(`../site_config/${row.site}.json`);
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', row.file), 'utf8');
  const attrs = tag => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)]
    .map(([, key, value]) => [key, value.replaceAll('&amp;', '&')]));
  const node = tag => {
    const fields = attrs(tag);
    return {getAttribute: key => fields[key], href: fields.href && new URL(fields.href, row.url).href};
  };
  const galleryTags = row.site.startsWith('www.')
    ? html.match(/<img id="image_[^>]+>/g)
    : [...html.matchAll(/<button aria-label="[^"]+ in full screen"><picture>(<img[^>]+>)/g)].map(m => m[1]);
  const gallery = galleryTags.map(node);
  const script = {textContent: html.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/)[1]};
  const fields = {
    'link[rel="canonical"]': node(html.match(/<link[^>]+rel="canonical"[^>]*>/)[0]),
    [config.product.pageSelector]: gallery[0]
  };
  const alternate = html.match(/<link[^>]+hreflang="en-US"[^>]*>/);
  if (alternate) fields['link[rel="alternate"][hreflang="en-US"]'] = node(alternate[0]);
  const active = html.match(/<a[^>]+router-link-exact-active[^>]*>/);
  if (active) fields['a.swatch.router-link-exact-active[aria-label]'] = node(active[0]);
  const stockWidget = html.match(/<div class="notify-panel-captcha" data-sitekey="fixture">/);
  const markers = stockWidget ? [{matches: selector =>
    selector === '.notify-panel-form .notify-panel-captcha[data-sitekey]'}] : [];
  const document = {
    title: html.match(/<title>([^<]*)<\/title>/)?.[1].trim() || row.product.name,
    body: {innerText: row.product.name},
    querySelector: selector => fields[selector] || null,
    querySelectorAll: selector => ({
      'script[type="application/ld+json"]': [script],
      'iframe[src*="captcha"], .g-recaptcha, [data-sitekey]': markers,
      [config.product.allImagesSelector]: gallery
    })[selector] || []
  };
  const state = {payload: null};
  const sandbox = {
    URL, document, window: {location: new URL(row.url)}, takeoverDocumentId: 'saved-page',
    loadCaptureSiteConfig: async () => config, previousCaptureStates: new Map(),
    PageImageSaverHelpers: {...helpers, waitForCaptureState: async read => read(),
      waitForAutoCaptureReady: async read => read()},
    chrome: {runtime: {sendMessage: ({payload}, callback) => {
      state.payload = payload;
      callback({success: true, result: {identity: payload.identity}});
    }}}
  };
  vm.runInNewContext(source.slice(source.indexOf('function captureJsonLd('),
    source.indexOf('function takeoverRequest(')), sandbox);
  vm.runInNewContext(source.slice(source.indexOf('function takeoverCategory('),
    source.indexOf('// A site must be explicitly enabled')), sandbox);
  sandbox.capturePageHtml = () => html;
  const binding = {documentId: 'saved-page', expectedUrl: row.url};
  return {config, sandbox, document, state, binding, gallery, fields, script, markers};
}

for (const row of rows) test(`${row.site} inspects and captures the saved variant with the exact gallery`, async () => {
  const {config, sandbox, state, binding} = loadFixture(row);
  const scope = classifyTakeoverScope(row.product, config);
  assert.equal(scope.decision, 'include');
  const preview = await sandbox.inspectTakeoverPage(config, 'capture', 'product');
  assert.equal(preview.kind, 'product');
  assert.equal(preview.imageCount, row.images.length);
  await sandbox.captureCurrentProduct({manual: false, binding, scopeOverride: scope});
  assert.deepEqual(state.payload.identity, {
    domain: row.site, product_url: row.url, color_key: 'url', selected_color: row.product.color
  });
  assert.deepEqual(state.payload.product, row.product);
  assert.deepEqual(Array.from(state.payload.images, image => image.original_url), row.images);
  await sandbox.captureCurrentProduct({manual: false});
  assert.equal(state.payload.identity.product_url, row.url);
  assert.equal(classifyTakeoverScope({name: 'Swim Bikini Bra', category: 'Lingerie'}, config).decision, 'exclude');
});

test('Pour Moi keeps zoom originals and ignores duplicates, logo and another style identity', async () => {
  const row = rows[0];
  const {config, sandbox, binding, gallery} = loadFixture(row);
  gallery.push(gallery[0], {getAttribute: () => row.images[0].replace('/large/', '/standard/')},
    {getAttribute: () => 'https://assets.pourmoiclothing.com/logo.png'});
  assert.deepEqual(sandbox.captureGallery(config, 'site'), row.images);
  sandbox.window.location = new URL(row.url.replace('95494', '99353'));
  binding.expectedUrl = sandbox.window.location.href;
  await assert.rejects(sandbox.captureCurrentProduct({manual: false, binding}), /differs from the visited style/);
});

const roxanne = {
  site: 'www.pourmoiclothing.com',
  file: 'pourmoi-roxanne.html',
  url: 'https://www.pourmoiclothing.com/products/roxanne-embroidered-non-padded-underwired-bra/',
  product: {name: 'Roxanne Embroidered Non-Padded Underwired Bra B-G - Black/Red/Pink'}
};

test('Pour Moi captures Roxanne with matching name and page-title colours', async () => {
  const {sandbox, state, binding} = loadFixture(roxanne);
  await sandbox.captureCurrentProduct({manual: false, binding});
  assert.equal(state.payload.identity.selected_color, 'Black/Red/Pink');
  assert.equal(state.payload.product.color, 'Black/Red/Pink');
  assert.equal(state.payload.jsonld.jsonld[0].color, undefined);
  assert.equal(state.payload.jsonld.microdata.color, 'Black/Red/Pink');
  const evidence = state.payload.jsonld;
  assert.equal(evidence.fact_source, 'microdata');
  assert.deepEqual(evidence.microdata.field_sources, {
    name: 'Product JSON-LD name',
    sku: 'Product JSON-LD sku',
    productID: 'Visited URL styleid confirmed by Product JSON-LD url',
    color: 'Product JSON-LD name suffix confirmed by the page title',
    price: 'Product JSON-LD offer price',
    priceCurrency: 'Product JSON-LD offer priceCurrency'
  });
});

test('Pour Moi rejects fallback from an earlier graph Product with a different URL', () => {
  const {config, sandbox, document, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  const other = {textContent: JSON.stringify({'@graph': [
    {...product, url: roxanne.url.replace(/roxanne[^/]+/, 'other-bra'), name: 'Other Bra - Blue', sku: 'OTHER'}
  ]})};
  script.textContent = JSON.stringify({...product, color: 'Red'});
  document.title = 'Other Bra in Blue | Pour Moi Clothing';
  const queryAll = document.querySelectorAll;
  document.querySelectorAll = selector => selector === 'script[type="application/ld+json"]'
    ? [other, script] : queryAll(selector);
  assert.throws(() => sandbox.capturePageProductEvidence(config), /missing structured colour/);
});

test('Pour Moi trims the fallback SKU for the receiver', () => {
  const {config, sandbox, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  product.sku = ` ${product.sku} `;
  script.textContent = JSON.stringify(product);
  const fallback = sandbox.capturePageProductEvidence(config);
  assert.equal(fallback.facts.sku, '22510.895');
  assert.equal(fallback.microdata.sku, fallback.facts.sku);
  script.textContent = JSON.stringify({...product, color: 'Red'});
  assert.equal(sandbox.capturePageProductEvidence(config).facts.sku, product.sku);
});

test('Pour Moi accepts a full colour containing " in " at the end of the title', () => {
  const {config, sandbox, document, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  script.textContent = JSON.stringify({...product, name: 'Roxanne Bra - Black in Bloom'});
  document.title = 'Roxanne Bra in Black in Bloom | Pour Moi Clothing';
  assert.equal(sandbox.capturePageProductEvidence(config).facts.color, 'Black in Bloom');
  for (const name of ['Roxanne Bra - Bloom', 'Other Bra - Black in Bloom']) {
    script.textContent = JSON.stringify({...product, name});
    assert.throws(() => sandbox.capturePageProductEvidence(config), /missing structured colour/);
  }
  script.textContent = JSON.stringify({...product, name: 'Roxanne Bra - Black in Bloom'});
  document.title = 'Roxanne Bra in Blue in Bloom | Pour Moi Clothing';
  assert.throws(() => sandbox.capturePageProductEvidence(config), /missing structured colour/);
});

test('Pour Moi trims whitespace around the title before comparing the name', () => {
  const {config, sandbox, document} = loadFixture(roxanne);
  document.title = ' ' + document.title.replace(' | Pour Moi', '  | Pour Moi');
  assert.equal(sandbox.capturePageProductEvidence(config).facts.color, 'Black/Red/Pink');
});

test('Pour Moi uses the last separators when structured colour is empty', () => {
  const {config, sandbox, document, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  product.name = 'Roxanne in Bloom - Non-Padded Bra B-G - Black/Red/Pink';
  document.title = 'Roxanne in Bloom - Non-Padded Bra B-G in Black/Red/Pink | Pour Moi Clothing';
  for (const color of [null, '', '   ', []]) {
    script.textContent = JSON.stringify({...product, color});
    assert.equal(sandbox.capturePageProductEvidence(config).facts.color, 'Black/Red/Pink');
  }
});

test('Pour Moi rejects missing or conflicting name and title colour evidence', () => {
  const {config, sandbox, document, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  const title = document.title;
  for (const [name, pageTitle] of [
    [product.name, title.replace('Black/Red/Pink', 'Black')],
    [product.name.replace(' - Black/Red/Pink', ''), title],
    [product.name, title.replace(' in Black/Red/Pink', '')],
    [product.name, title.replace(' | Pour Moi Clothing', '')]
  ]) {
    script.textContent = JSON.stringify({...product, name});
    document.title = pageTitle;
    assert.throws(() => sandbox.capturePageProductEvidence(config), /missing structured colour/);
  }
});

test('Pour Moi keeps existing structured colour when the name and title disagree', () => {
  const {config, sandbox, document, script} = loadFixture(roxanne);
  const product = JSON.parse(script.textContent);
  document.title = 'Roxanne in Rose | Pour Moi Clothing';
  for (const color of ['Black', ['True Blue', 'Mist']]) {
    script.textContent = JSON.stringify({...product, color});
    const evidence = sandbox.capturePageProductEvidence(config);
    assert.equal(evidence.facts.color, String(color));
    assert.equal(evidence.fact_source, 'jsonld');
    assert.equal(evidence.microdata, null);
  }
});

test('Panache ignores other SKU images and a stale colour page cannot capture as the visited URL', async () => {
  const row = rows[1];
  const {config, sandbox, fields, gallery, binding} = loadFixture(row);
  const src = gallery[0].getAttribute('src');
  gallery.push(gallery[0], {getAttribute: () => src.replace('10921_A06', '10921_A63')},
    {getAttribute: () => src.replace('1600x2127', '375x500')});
  assert.deepEqual(sandbox.captureGallery(config, 'site'), row.images);
  fields['a.swatch.router-link-exact-active[aria-label]'].href = row.url.replace('wildflower', 'mocha-animal');
  await assert.rejects(sandbox.captureCurrentProduct({manual: false, binding}), /conflicting selected colour/);
  delete fields['a.swatch.router-link-exact-active[aria-label]'];
  assert.equal(sandbox.capturePageProduct(config).color, 'Wildflower');
  sandbox.window.location = new URL(row.url.replace('wildflower', 'mocha-animal'));
  binding.expectedUrl = sandbox.window.location.href;
  await assert.rejects(sandbox.captureCurrentProduct({manual: false, binding}), /US alternate differs/);
});

test('Pour Moi stock-alert widget does not hide challenge text or unrelated challenge markers', async () => {
  const {config, sandbox, document, markers} = loadFixture(rows[0]);
  const markerSelector = 'iframe[src*="captcha"], .g-recaptcha, [data-sitekey]';
  document.querySelector = selector => selector === markerSelector ? markers[0] : null;
  const errorPage = await sandbox.inspectTakeoverPage(config, 'capture', 'product', true);
  assert.equal(errorPage.kind, 'challenge');
  markers.push({matches: () => false});
  assert.equal((await sandbox.inspectTakeoverPage(config)).kind, 'challenge');
  markers.pop();
  document.title = 'Verify you are human';
  assert.equal((await sandbox.inspectTakeoverPage(config)).kind, 'challenge');
});

for (const row of rows) test(`${row.site} applies lingerie-style sleepwear scope`, () => {
  const {config} = loadFixture(row);
  const category = 'Nightwear / Sleepwear';
  for (const name of [
    'For Your Eyes Only Lace Gown', 'Dusk Satin and Lace Kimono Sleeve Gown',
    'Lace Babydoll', 'Satin Chemise', 'Silk Slip', 'Mesh Nightgown', 'Lace Night Dress',
    'Lace Négligée', 'Peignoir Robe and Chemise Set', 'Camisola de renda', 'Koszula nocna',
    'Koszulka nocna',
  ]) assert.equal(classifyTakeoverScope({name, category}, config).decision, 'include', name);
  for (const name of [
    'Pajama Set', 'Pyjamas', 'Short Pajamas', 'Shortdoll', 'Short-Doll Set',
    'Kimono Sleeve Dressing Gown', 'Evening Gown', 'Wedding Gown', 'Ball Gown', 'Bridal Gown', 'Lace Robe', 'Sleep Shirt', 'Sleep Tee', 'Sleep T-Shirt',
    'Nightshirt', 'Pijama', 'Piżama', 'Roupão', 'Koszulka', 'Bikini Slip',
    'Matching Pajamas and Chemise Set',
  ]) assert.equal(classifyTakeoverScope({name, category}, config).decision, 'exclude', name);
  assert.equal(classifyTakeoverScope({name: 'Satin Set', category}, config).decision, 'exclude');
  for (const name of ['India Lace Suspender', 'Lace Garter Belt', 'Lace Suspender Belt'])
    assert.equal(classifyTakeoverScope({name, category: 'Accessories'}, config).decision, 'include', name);
  for (const name of ['Lace Stockings', 'Opaque Tights', 'Sheer Hold-Ups'])
    assert.equal(classifyTakeoverScope({name, category: 'Accessories'}, config).decision, 'exclude', name);
  assert.equal(classifyTakeoverScope({name: 'Midnight Sequin Bra', category: 'Bras'}, config).decision, 'include');
});

test('a fixed product queue reports missing product markers without inspecting listings', async () => {
  const {config, sandbox, fields} = loadFixture(rows[0]);
  delete fields[config.product.pageSelector];
  let now = 0;
  sandbox.Date = {now: () => (now += 9000)};
  await assert.rejects(sandbox.inspectTakeoverPage(config, 'capture-discovery', 'product'),
    error => error.code === 'PRODUCT_EVIDENCE_INVALID' && /product page marker missing/.test(error.message));
  await assert.rejects(sandbox.inspectTakeoverPage(config, 'discovery'),
    /Discovery needs saved listing evidence/);
});

test('late structured data is captured, and a late challenge is not a product failure', async () => {
  for (const challenge of [false, true]) {
    const {config, sandbox, document, script} = loadFixture(rows[1]);
    const complete = script.textContent;
    script.textContent = '{}';
    let now = 0;
    sandbox.Date = {now: () => now};
    sandbox.setTimeout = (resolve, ms) => {
      now += ms;
      if (now === 2000) {
        if (challenge) document.title = 'Verify you are human';
        else script.textContent = complete;
      }
      queueMicrotask(resolve);
    };
    const page = await sandbox.inspectTakeoverPage(config, 'capture-discovery', 'product');
    assert.equal(page.kind, challenge ? 'challenge' : 'product');
    assert.equal(now, 2000);
    if (!challenge) assert.equal(page.imageCount, rows[1].images.length);
  }
});
