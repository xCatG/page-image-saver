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
                self.assertEqual(result["end"], {"type": "no-new-products", "current": current})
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
                self.assertEqual(len(media["images"]), row.get("count", 9 if row["id"] == "0161811ZWA" else 13))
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

    def test_wrong_colour_alias_fails_closed(self):
        row = next(row for row in ROWS if row.get("id") == "0161811ZWA")
        page, config = self.open(row)
        with self.assertRaisesRegex(Exception, "canonical identity mismatch"):
            page.evaluate("""config => PageImageSaverHelpers.siteHooks[config.product.renditionResolver]
                .productEvidence(document, location.href.replace('0161811ZWA', '0161811CAL'), config, captureJsonLd)""", config)


if __name__ == "__main__":
    unittest.main()
