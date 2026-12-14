"""Offline Chromium checks for VTEX product inspection and gallery extraction."""

import json
from pathlib import Path
import unittest

from playwright.sync_api import Error, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests/fixtures"
CASES = json.loads((FIXTURES / "vtex-br-expected.json").read_text())


class VtexBrazilBrowser(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(
            headless=True, args=["--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND"]
        )
        content = (ROOT / "content_script.js").read_text()
        cls.scripts = [
            (ROOT / "extension_helpers.js").read_text(),
            content[content.index("function captureJsonLd()"):content.index("function captureSwatchColor()")],
            content[content.index("function takeoverCategory()"):content.index("// A site must be explicitly enabled")],
        ]

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def fixture(self, row):
        context = self.browser.new_context(service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        body = (FIXTURES / row["fixture"]).read_text()

        def local_fixture(route):
            if route.request.is_navigation_request() and route.request.url == row["url"]:
                route.fulfill(body=body, content_type="text/html; charset=utf-8")
            else:
                route.abort()

        page.route("**/*", local_fixture)
        page.goto(row["url"], wait_until="domcontentloaded")
        for script in self.scripts:
            page.add_script_tag(content=script)
        page.evaluate("window.takeoverDocumentId = 'fixture-document'")
        config = json.loads((ROOT / "site_config" / (row["domain"] + ".json")).read_text())
        return page, config

    def test_exact_gallery_and_import_compatible_facts_for_both_saved_pdps(self):
        for row in CASES:
            with self.subTest(site=row["domain"]):
                page, config = self.fixture(row)
                evidence = page.evaluate("c => capturePageProductEvidence(c)", config)
                self.assertEqual(evidence["facts"], row["facts"])
                self.assertEqual(evidence["fact_source"], "microdata")
                self.assertEqual(evidence["microdata"]["productID"], row["facts"]["product_id"])
                self.assertEqual(page.evaluate("c => captureGallery(c, 'site')", config), row["images"])
                inspected = page.evaluate("c => inspectTakeoverPage(c)", config)
                self.assertEqual(inspected["kind"], "product")
                self.assertEqual(inspected["imageCount"], len(row["images"]))

    def test_hope_keeps_one_largest_evidenced_url_and_flags_a_challenge_frame(self):
        row = CASES[0]
        page, config = self.fixture(row)
        page.evaluate("""() => {
            const image = document.querySelector('img');
            const duplicate = image.cloneNode();
            duplicate.srcset = duplicate.srcset.replaceAll('?width=', '?v=639126265176830000&width=');
            image.after(duplicate);
        }""")
        self.assertEqual(page.evaluate("c => captureGallery(c, 'site')", config), row["images"])
        page.evaluate("""() => {
            const badge = document.querySelector('.grecaptcha-badge iframe');
            const challenge = badge.cloneNode();
            challenge.src = 'https://www.google.com/recaptcha/enterprise/bframe';
            badge.after(challenge);
        }""")
        self.assertEqual(page.evaluate("c => inspectTakeoverPage(c)", config)["kind"], "challenge")

    def test_loungerie_rejects_cross_sell_inside_the_primary_gallery(self):
        page, config = self.fixture(CASES[1])
        page.evaluate("""() => {
            const script = document.querySelector('#__NEXT_DATA__');
            const next = JSON.parse(script.textContent);
            const product = next.props.pageProps.data.product;
            const accessory = new URL(product.accessories[0].image);
            accessory.host = new URL(product.image[0].url).host;
            product.image.unshift({url: accessory.href});
            script.textContent = JSON.stringify(next);
        }""")
        with self.assertRaisesRegex(Error, "different style or color"):
            page.evaluate("c => captureGallery(c, 'site')", config)

    def test_stale_same_host_canonicals_fail_for_both_storefronts(self):
        for row in CASES:
            with self.subTest(site=row["domain"]):
                page, config = self.fixture(row)
                page.evaluate("history.replaceState({}, '', '/different-color/p')")
                with self.assertRaisesRegex(Error, "matching Brazilian canonical"):
                    page.evaluate("c => capturePageProductEvidence(c)", config)


if __name__ == "__main__":
    unittest.main()
