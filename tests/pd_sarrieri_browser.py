"""Offline excerpts of all December owner-saved Prima Donna and Sarrieri pages."""
import json
from pathlib import Path
import unittest
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests/fixtures"
ROWS = json.loads((FIXTURES / "pd-sarrieri-expected.json").read_text())


class SavedPages(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        cls.browser = cls.playwright.chromium.launch(args=[
            "--disable-background-networking", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        cls.addClassCleanup(cls.browser.close)

    def open(self, row):
        config = json.loads((ROOT / "site_config" / (urlsplit(row["url"]).hostname + ".json")).read_text())
        context = self.browser.new_context(service_workers="block")
        self.addCleanup(context.close)
        body = (FIXTURES / row["file"]).read_text()
        context.route("**/*", lambda route: route.fulfill(body=body, content_type="text/html")
                      if route.request.url == row["url"] and route.request.is_navigation_request()
                      else route.abort())
        page = context.new_page()
        page.goto(row["url"])
        page.add_script_tag(path=ROOT / "extension_helpers.js")
        page.add_script_tag(path=ROOT / "takeover_runner.js")
        content = (ROOT / "content_script.js").read_text()
        inspector = content[content.index("function takeoverCategory()"):
                            content.index("// A site must be explicitly enabled")]
        product = content[content.index("function captureJsonLd()"):
                          content.index("function captureSwatchColor()")]
        canonical = content[content.index("function captureCanonicalUrl("):
                            content.index("function capturePageHtml(")]
        unavailable = content[content.index("function takeoverUnavailableChoice("):
                              content.index("function assertTakeoverBinding(")]
        page.add_script_tag(content='const takeoverDocumentId = "fixture";' + product + canonical + unavailable + inspector)
        return page, config

    def test_listing_counts_and_urls(self):
        for row in ROWS:
            if row["kind"] != "listing":
                continue
            with self.subTest(file=row["file"]):
                page, config = self.open(row)
                result = page.evaluate("config => inspectTakeoverPage(config, 'discovery')", config)
                self.assertEqual(result["kind"], "listing")
                self.assertEqual(len(result["products"]), row["count"])
                self.assertTrue(all(not urlsplit(url).query for url in result["products"]))
                param = config["listing"]["pagination"]["parameter"]
                current = int(parse_qs(urlsplit(row["url"]).query).get(param, ["1"])[0])
                self.assertEqual(result["end"]["type"], "cumulative-grid")
                self.assertEqual(result["end"]["current"], current)
                if row["file"] == "primadonna-listing-20.html":
                    self.assertFalse(result["end"]["settled"])
                    self.assertEqual(result["end"]["total"], 694)
                    self.assertEqual(result["end"]["batches"], 18)
                    self.assertIsNone(result["next"])
                elif row["file"] == "sarrieri-listing-8.html":
                    self.assertTrue(result["end"]["settled"])
                    self.assertTrue(result["end"]["terminal"])
                    self.assertIsNone(result["next"])
                else:
                    self.assertTrue(result["end"]["settled"])
                    self.assertEqual(parse_qs(urlsplit(result["next"]).query)[param], [str(current + 1)])

    def test_every_pdp_identity_gallery_and_native_video(self):
        for row in ROWS:
            if row["kind"] != "product":
                continue
            with self.subTest(file=row["file"]):
                page, config = self.open(row)
                result = page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
                self.assertEqual(result["product"]["product_id"], row["id"])
                self.assertEqual(result["product"]["offers"]["currency"], "USD")
                self.assertTrue(result["product"]["color"])
                media = page.evaluate("""config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver]
                    .productVideos(document, location.href, config, captureJsonLd)""", config)
                self.assertEqual(len(media["images"]), row.get("count", 8 if row["id"] == "0161811ZWA" else 12))
                expected_video = "royal-jewel" in row["file"] or "villa-deste-balconette" in row["file"]
                self.assertEqual(len(media["videos"]), int(expected_video))
                if expected_video:
                    self.assertEqual(media["videos"][0]["rendition"]["height"], 1080)
                    self.assertIn(".HD-1080p-7.2Mbps-", media["videos"][0]["source_url"])
                self.assertEqual(len(media["videoGaps"]), int(row["id"] == "0141886ZWA"))
                if row["id"] == "0141886ZWA":
                    self.assertEqual(media["videoGaps"][0]["video_id"], "6274739943001")
                if config.get("canonicalProductAlias"):
                    self.assertEqual(result["canonicalUrl"], row["canonical"])

    def test_legacy_prima_donna_pdp_still_preserves_gallery(self):
        rows = json.loads((FIXTURES / "vdv-expected.json").read_text())
        for row in rows:
            if row["brand"] != "primadonna":
                continue
            with self.subTest(file=row["fixture"]):
                page, config = self.open({"file": row["fixture"], "url": row["url"]})
                result = page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
                self.assertEqual(result["product"]["product_id"], row["product_id"])
                images = page.evaluate("config => captureGallery(config, 'site')", config)
                self.assertEqual(images, row["images"])

    def test_stale_and_partial_listing_grids_do_not_settle(self):
        for name in ("primadonna-listing-1.html", "sarrieri-listing-4.html"):
            row = next(r for r in ROWS if r["file"] == name)
            with self.subTest(name=name):
                page, config = self.open(row)
                page.evaluate("""config => {
                  const url = new URL(location.href);
                  const param = config.listing.pagination.parameter;
                  url.searchParams.set(param, String(Number(url.searchParams.get(param) || 1) + 1));
                  history.replaceState({}, '', url);
                }""", config)
                proof = page.evaluate("config => PageImageSaverHelpers.siteHooks[config.listing.inspector].inspectListing(document, location.href, config)", config)
                self.assertFalse(proof["end"]["settled"])
                self.assertIsNone(proof["next"])
                # Restore URL but remove a legitimate card. Counts must no longer reconcile.
                page.evaluate("""({config, url}) => {
                    history.replaceState({}, '', url);
                    document.querySelector(config.listing.productLinkSelector).remove();
                }""", {"config": config, "url": row["url"]})
                proof = page.evaluate("config => PageImageSaverHelpers.siteHooks[config.listing.inspector].inspectListing(document, location.href, config)", config)
                self.assertFalse(proof["end"]["settled"])

    def test_sarrieri_load_more_advances_existing_cumulative_grid(self):
        row = next(r for r in ROWS if r["file"] == "sarrieri-listing-4.html")
        page, config = self.open(row)
        p8 = (FIXTURES / "sarrieri-listing-8.html").read_text()
        page.evaluate("""({config, p8}) => {
            const source = new DOMParser().parseFromString(p8, 'text/html');
            const nextCards = Array.from(source.querySelectorAll(config.listing.productLinkSelector)).slice(144,180);
            const button = document.querySelector('collection-load-more button.js-btn-load-more');
            button.addEventListener('click', () => {
                button.disabled = true;
                setTimeout(() => {
                    for (const card of nextCards) document.querySelector('#product-grid').append(card);
                    history.replaceState({}, '', button.dataset.href);
                    button.dataset.href = '/en-us/collections/lingerie?page=6';
                    button.disabled = false;
                }, 100);
            });
        }""", {"config":config,"p8":p8})
        result = page.evaluate("""({config, previous}) => advanceCumulativeListing(
            config, 'https://sarrieri.com/en-us/collections/lingerie?page=5', previous, 'fixture', async () => true)""",
            {"config":config,"previous":row["url"]})
        self.assertTrue(result["end"]["settled"])
        self.assertEqual(len(result["products"]),180)
        self.assertEqual(result["end"]["current"],5)
        self.assertEqual(result["next"],"https://sarrieri.com/en-us/collections/lingerie?page=6")

    def test_listing_click_requires_fresh_denial_authorization(self):
        row = next(r for r in ROWS if r["file"] == "sarrieri-listing-4.html")
        page, config = self.open(row)
        page.evaluate("""() => { window.fixtureClicks = 0;
            document.querySelector('collection-load-more button').addEventListener('click', () => window.fixtureClicks++); }""")
        with self.assertRaisesRegex(Exception, "listing HTTP 429"):
            page.evaluate("""({config, previous}) => advanceCumulativeListing(config,
               'https://sarrieri.com/en-us/collections/lingerie?page=5', previous, 'fixture',
               async () => { throw new Error('listing HTTP 429'); })""", {"config":config,"previous":row["url"]})
        self.assertEqual(page.evaluate("window.fixtureClicks"), 0)

    def test_listing_challenge_appears_during_authorization(self):
        row = next(r for r in ROWS if r["file"] == "sarrieri-listing-4.html")
        for mode in ("text", "marker"):
            with self.subTest(mode=mode):
                page, config = self.open(row)
                result = page.evaluate("""async ({config, previous, mode}) => {
                    let clicks = 0;
                    const button = document.querySelector('collection-load-more button');
                    button.addEventListener('click', () => clicks++);
                    const result = await advanceCumulativeListing(config,
                        'https://sarrieri.com/en-us/collections/lingerie?page=5', previous, 'fixture',
                        async () => {
                            await Promise.resolve();
                            const overlay = document.createElement('div');
                            if (mode === 'text') overlay.textContent = 'Verify you are human';
                            else overlay.setAttribute('data-sitekey', 'fixture');
                            document.body.prepend(overlay);
                        });
                    return {result, clicks, connected: button.isConnected, disabled: button.disabled};
                }""", {"config":config,"previous":row["url"],"mode":mode})
                self.assertEqual(result["result"]["kind"], "challenge")
                self.assertEqual(result["clicks"], 0)
                self.assertTrue(result["connected"])
                self.assertFalse(result["disabled"])

    def test_prima_donna_hero_second_preserves_gallery(self):
        row = next(r for r in ROWS if r.get("id") == "0161811ZWA")
        page, config = self.open(row)
        original = page.evaluate("config => captureGallery(config, 'site')", config)
        page.evaluate("""() => {
          const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
          const [first, second] = gallery.querySelectorAll('img[srcset]');
          second.after(first);
        }""")
        result = page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
        self.assertEqual(result["product"]["product_id"], row["id"])
        self.assertEqual(page.evaluate("config => captureGallery(config, 'site')", config), original)

    def test_prima_donna_selected_set_gallery_without_hero(self):
        # Reproduce the owner's 0161817FDP evidence on the saved Deauville DOM.
        row = next(r for r in ROWS if r.get("id") == "0161811ZWA")
        page, config = self.open(row)
        photos = page.evaluate("""() => {
            const script = document.querySelector('script[type="application/ld+json"]');
            const group = JSON.parse(script.textContent);
            group.image = group.image.slice(0, 6);
            const selected = group.hasVariant.find(v => v.productID === '0161811ZWA');
            selected.image = [group.image[0], group.image[3]];
            group.hasVariant = [selected];
            script.textContent = JSON.stringify(group);
            document.querySelector('meta[property="og:image"]').content = group.image[0];
            const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
            gallery.replaceChildren(...[3, 5, 4].map(i => {
                const img = document.createElement('img');
                img.srcset = group.image[i] + '?w=480 480w, ' + group.image[i] + '?w=960 960w';
                return img;
            }));
            return group.image;
        }""")
        result = page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
        self.assertEqual(result["product"]["product_id"], row["id"])
        self.assertEqual(page.evaluate("config => captureGallery(config, 'site')", config), photos[3:])
        evidence = page.evaluate("""config => {
            const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
            const poster = 'https://cf-images.eu-west-1.prod.boltdns.net/v1/jit/fixture/image.jpg';
            gallery.insertAdjacentHTML('beforeend', `<picture>
                <source media="(min-width: 0px)" srcset="${poster}?w=182 182w, ${poster}?w=364 364w">
                <img alt="Video | Primadonna" src="${poster}" srcset="${poster}?w=182 182w">
            </picture>`);
            return PageImageSaverHelpers.siteHooks[config.product.renditionResolver]
                .productVideos(document, location.href, config, captureJsonLd);
        }""", config)
        self.assertEqual(evidence["images"], photos[3:])
        self.assertEqual(evidence["videoGaps"][0]["provider"], "brightcove")
        for case in ("unselected hero", "no selected lead", "duplicate", "foreign", "other color",
                     "shared lead", "mixed srcset", "unbound src", "foreign picture", "mixed picture"):
            with self.subTest(case=case), self.assertRaisesRegex(Exception, "Prima Donna:"):
                page.evaluate("""({config, scenario}) => {
                    const doc = document.cloneNode(true);
                    const group = captureJsonLd()[0];
                    const selected = group.hasVariant[0];
                    const gallery = doc.querySelector('[data-sentry-element="ProductImagesContainer"]');
                    const [first, second, last] = gallery.querySelectorAll('img');
                    const foreign = 'https://images.ctfassets.net/fixture/foreign.jpg';
                    if (scenario === 'unselected hero') selected.image = [group.image[3]];
                    if (scenario === 'no selected lead') selected.image = [group.image[0], group.image[1]];
                    if (scenario === 'duplicate') last.srcset = second.srcset;
                    if (scenario === 'foreign') last.srcset = foreign;
                    if (scenario === 'other color' || scenario === 'shared lead')
                        group.hasVariant.push({productID: '0161811BLU',
                            image: [group.image[scenario === 'other color' ? 4 : 3]]});
                    if (scenario === 'mixed srcset') first.srcset += ', ' + foreign + ' 1440w';
                    if (scenario === 'unbound src') gallery.appendChild(doc.createElement('img')).src = foreign;
                    if (scenario === 'foreign picture' || scenario === 'mixed picture') {
                        const picture = gallery.querySelector('picture');
                        picture.querySelector('source').srcset = foreign;
                        if (scenario === 'foreign picture') picture.querySelector('img').remove();
                        picture.append(first);
                        gallery.prepend(picture);
                    }
                    return PageImageSaverHelpers.siteHooks[config.product.renditionResolver]
                        .productVideos(doc, location.href, config, () => [group]);
                }""", {"config": config, "scenario": case})

    def test_prima_donna_missing_rendered_hero_is_rejected(self):
        row = next(r for r in ROWS if r.get("id") == "0161811ZWA")
        page, config = self.open(row)
        page.evaluate("""() => {
          const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
          const hero = document.querySelector('meta[property="og:image"]').content;
          for (const img of gallery.querySelectorAll('img[srcset]')) {
            const url = new URL(img.getAttribute('srcset').trim().split(/\\s+/)[0]);
            if (url.pathname === new URL(hero).pathname) img.remove();
          }
        }""")
        with self.assertRaisesRegex(Exception, "rendered gallery does not match"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_prima_donna_december_image_order(self):
        for product_id in ("0161811ZWA", "0141886ZWA"):
            with self.subTest(product_id=product_id):
                row = next(r for r in ROWS if r.get("id") == product_id)
                page, config = self.open(row)
                expected = page.evaluate("""() => [
                    document.querySelector('meta[property="og:image"]').content,
                    ...captureJsonLd()[0].image
                ]""")
                self.assertEqual(page.evaluate("config => captureGallery(config, 'site')", config), expected)

    def test_prima_donna_foreign_rendered_hero_is_unbound(self):
        foreign = next(r for r in ROWS if r.get("id") == "0141886ZWA")
        other_page, _ = self.open(foreign)
        other_hero = other_page.locator('meta[property="og:image"]').get_attribute("content")
        white_hero = (
            "https://images.ctfassets.net/3zzevkhc8io9/1Ox7rM5piNrOnrbXLc9go0/"
            "0d81f86c3f4323707f307ee26a2eedd5/"
            "eservices_primadonna-lingerie-underwired_brafull_briefs-deauville-0161811-white0561811-white-277524.jpg"
        )
        row = next(r for r in ROWS if r.get("id") == "0161811ZWA")
        for name, hero in (("First Night", other_hero), ("white Deauville", white_hero)):
            with self.subTest(name=name):
                page, config = self.open(row)
                original = page.evaluate("config => captureGallery(config, 'site')", config)
                page.evaluate("""otherHero => {
                    const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
                    const [first, second] = gallery.querySelectorAll('img[srcset]');
                    second.after(first);
                    document.querySelector('meta[property="og:image"]').content = otherHero;
                    const img = document.createElement('img');
                    img.srcset = otherHero;
                    second.after(img);
                }""", hero)
                evidence = page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)
                self.assertEqual(evidence["microdata"]["productID"], row["id"])
                self.assertEqual(evidence["images"], original[1:])
                self.assertNotIn(hero, evidence["images"])
                self.assertIn(hero, evidence["microdata"]["unbound_rendered_images"])

    def test_prima_donna_first_rendered_opaque_hero_preserves_gallery(self):
        row = next(r for r in ROWS if r.get("id") == "0161811ZWA")
        page, config = self.open(row)
        original = page.evaluate("config => captureGallery(config, 'site')", config)
        opaque_hero = "https://images.ctfassets.net/fixture/opaque.jpg"
        page.evaluate("""opaqueHero => {
            const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
            gallery.querySelector('img[srcset]').srcset = opaqueHero;
            document.querySelector('meta[property="og:image"]').content = opaqueHero;
        }""", opaque_hero)
        evidence = page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)
        self.assertEqual(evidence["images"], [opaque_hero, *original[1:]])
        self.assertNotIn(opaque_hero, evidence["microdata"]["unbound_rendered_images"])

    def test_prima_donna_mixed_gallery_is_rejected_or_unbound(self):
        row = next(r for r in ROWS if r.get("id") == "0141886ZWA")
        page, config = self.open(row)
        result = page.evaluate("""config => {
          const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
          const extra = document.createElement('img');
          extra.setAttribute('srcset', 'https://images.ctfassets.net/other/blue.jpg');
          gallery.append(extra);
          return PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd);
        }""", config)
        self.assertNotIn("https://images.ctfassets.net/other/blue.jpg", result["images"])
        self.assertIn("https://images.ctfassets.net/other/blue.jpg", result["microdata"]["unbound_rendered_images"])
        # Exact review reproduction: retain only one shared group URL and unrelated image.
        page.evaluate("""() => {
          const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
          const group = captureJsonLd()[0];
          gallery.replaceChildren();
          for (const url of [group.image[0], 'https://images.ctfassets.net/other/blue.jpg']) {
            const img = document.createElement('img'); img.setAttribute('srcset', url); gallery.append(img);
          }
        }""")
        with self.assertRaisesRegex(Exception, "rendered gallery does not match"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_prima_donna_rejects_explicit_other_variant_group_or_hero(self):
        row = next(r for r in ROWS if r.get("id") == "0141886ZWA")
        for which in ("group", "hero", "shared"):
            with self.subTest(which=which):
                page, config = self.open(row)
                page.evaluate("""which => {
                    const script = document.querySelector('script[type="application/ld+json"]');
                    const group = JSON.parse(script.textContent);
                    const selected = group.hasVariant[0];
                    const different = which === 'hero' ? document.querySelector('meta[property="og:image"]').content :
                      'https://images.ctfassets.net/synthetic/blue.jpg';
                    const gallery = document.querySelector('[data-sentry-element="ProductImagesContainer"]');
                    if (which !== 'hero') {
                        group.image.push(different);
                        const img = document.createElement('img');
                        img.srcset = different + '?w=480&fm=jpg';
                        gallery.append(img);
                    }
                    if (which === 'shared') selected.image.push(different);
                    group.hasVariant.push({productID:'0141886BLU',color:'blue',image:[different + '?w=200']});
                    script.textContent = JSON.stringify(group);
                }""", which)
                if which == "shared":
                    evidence = page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)
                    self.assertIn("https://images.ctfassets.net/synthetic/blue.jpg", evidence["images"])
                else:
                    with self.assertRaisesRegex(Exception, "another variant image"):
                        page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_prima_donna_stale_selected_color_and_group_gallery_are_rejected(self):
        row = next(r for r in ROWS if r.get("id") == "0141886ZWA")
        page, config = self.open(row)
        page.evaluate("document.querySelector('[data-qa=style-color]').textContent = 'blue'")
        with self.assertRaisesRegex(Exception, "selected color differs"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)
        page, config = self.open(row)
        page.evaluate("""() => {
            const script = document.querySelector('script[type="application/ld+json"]');
            const data = JSON.parse(script.textContent);
            data.name = 'FIRST NIGHT blue';
            script.textContent = JSON.stringify(data);
        }""")
        with self.assertRaisesRegex(Exception, "ProductGroup gallery does not bind"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_sarrieri_stale_gallery_and_color_are_rejected(self):
        row = next(r for r in ROWS if "royal-jewel" in r["file"])
        page, config = self.open(row)
        page.evaluate("""() => {
          const img = document.querySelector('product-media .swiper-slide[data-media-type=image] img');
          img.setAttribute('src', 'https://sarrieri.com/cdn/shop/files/other-blue.jpg');
        }""")
        with self.assertRaisesRegex(Exception, "rendered media URL differs"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)
        page, config = self.open(row)
        page.evaluate("document.querySelector('input[name=\"options[Color]\"]:checked').value = 'Blue'")
        with self.assertRaisesRegex(Exception, "selected color differs"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_sarrieri_stock_note_does_not_mask_different_color(self):
        row = next(r for r in ROWS if "gia-tanga" in r["file"])
        page, config = self.open(row)
        label = page.locator('[data-option-name="Color"] [data-label]')
        original = label.inner_html()
        page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
        self.assertEqual(label.inner_html(), original)
        label.evaluate("node => { node.innerHTML = 'Blue&nbsp;<small>(Last piece)</small>'; }")
        with self.assertRaisesRegex(Exception, "Sarrieri: selected color differs from product JSON"):
            page.evaluate("config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd)", config)

    def test_malformed_video_sources_preserve_primary_images(self):
        row = next(r for r in ROWS if "royal-jewel" in r["file"])
        for mode in ("object", "missing", "mixed", "null"):
            with self.subTest(mode=mode):
                page, config = self.open(row)
                result = page.evaluate(r"""({config, mode}) => {
                  const script = document.querySelector('#back-in-stock-helper');
                  const product = JSON.parse(script.textContent.match(/_BISConfig\.product\s*=\s*(\{[^\n]*\})\s*;/)[1]);
                  const video = product.media.find(m => m.media_type === 'video');
                  if (mode === 'missing') delete video.sources;
                  else if (mode === 'object') video.sources = {bad: 'shape'};
                  else if (mode === 'null') product.media.push(null);
                  else product.media.push({id: 123, media_type: 'video', sources: {bad: 'shape'}});
                  script.textContent = '_BISConfig.product = ' + JSON.stringify(product) + ';';
                  return PageImageSaverHelpers.siteHooks[config.product.renditionResolver].productVideos(document, location.href, config, captureJsonLd);
                }""", {"config":config, "mode":mode})
                self.assertEqual(len(result["images"]), row["count"])
                self.assertEqual(len(result["videoGaps"]), 1)
                self.assertEqual(len(result["videos"]), int(mode in ("mixed", "null")))
                inspected = page.evaluate("config => inspectTakeoverPage(config, 'capture', 'product')", config)
                self.assertEqual(inspected["imageCount"], row["count"])

    def test_native_video_allowlist_and_redirect_are_intercepted(self):
        row = next(r for r in ROWS if "royal-jewel" in r["file"])
        page, config = self.open(row)
        native = "https://sarrieri.com/cdn/shop/videos/c/vp/fixture/video.mp4"
        external = "https://players.brightcove.net/fixture/video.mp4"
        playlist = "https://sarrieri.com/cdn/shop/videos/c/vp/fixture/video.m3u8"
        requests = []
        def route_video(route):
            requests.append(route.request.url)
            if route.request.url == native:
                route.fulfill(status=302, headers={"Location": external})
            else:
                route.abort()
        page.context.route("**/*.mp4", route_video)
        page.context.route("**/*.m3u8", route_video)
        for url in (external, playlist, native):
            with self.assertRaisesRegex(Exception, "video redirect denied" if url == native else "allowlist"):
                page.evaluate("({config, url}) => PageImageSaverHelpers.fetchNativeVideo(url, config)", {"config":config,"url":url})
        self.assertEqual(requests, [native])

    def test_wrong_colour_alias_fails_closed(self):
        row = next(row for row in ROWS if row.get("id") == "0161811ZWA")
        page, config = self.open(row)
        with self.assertRaisesRegex(Exception, "canonical identity mismatch"):
            page.evaluate("""config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver]
                .productEvidence(document, location.href.replace('0161811ZWA', '0161811CAL'), config, captureJsonLd)""", config)


if __name__ == "__main__":
    unittest.main()
