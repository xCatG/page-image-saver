"""Exercise IdoSell discovery against offline excerpts of the four owner saves."""
import json
from pathlib import Path
import unittest

from playwright.sync_api import Error, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
CONFIG = json.loads((ROOT / "site_config/www.ewa-michalak.pl.json").read_text())
ORIGIN = "https://" + CONFIG["domain"]
PAGES = {
    "bras": ("/eng_m_BRAS_ALL-189.html", 30, 29, 172, 6),
    "briefs": ("/eng_m_BRIEFS_All-Briefs-203.html", 30, 23, 105, 4),
    "babydolls": ("/eng_m_ACCESSORIES_SHAPEWEAR_BABYDOLLS-161.html", 1, 1, None, 1),
    "shapewear": ("/eng_m_ACCESSORIES_SHAPEWEAR-172.html", 3, 0, None, 1),
}


class EwaListingFixtures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        cls.browser = cls.playwright.chromium.launch(args=[
            "--disable-background-networking", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        cls.addClassCleanup(cls.browser.close)

    def open_listing(self, category, suffix=""):
        url = ORIGIN + PAGES[category][0] + suffix
        fixture = ROOT / "tests/fixtures" / f"ewa-listing-{category}.html"
        context = self.browser.new_context(service_workers="block")
        self.addCleanup(context.close)
        context.route("**/*", lambda route: route.fulfill(path=fixture, content_type="text/html; charset=utf-8")
                      if route.request.url == url and route.request.is_navigation_request() else route.abort())
        page = context.new_page()
        page.goto(url)
        page.add_script_tag(path=ROOT / "extension_helpers.js")
        content = (ROOT / "content_script.js").read_text()
        inspector = content[content.index("function takeoverCategory()"):
                            content.index("// A site must be explicitly enabled")]
        product = content[content.index("function captureJsonLd()"):
                          content.index("function captureSwatchColor()")]
        page.add_script_tag(content='const takeoverDocumentId = "fixture";' + product + inspector)
        return page

    def inspect(self, page):
        return page.evaluate("config => inspectTakeoverPage(config, 'discovery')", CONFIG)

    def test_saved_page_cards_and_pagination(self):
        for category, (path, visible, queued, total, pages) in PAGES.items():
            with self.subTest(category=category):
                result = self.inspect(self.open_listing(category))
                self.assertEqual(result["kind"], "listing")
                self.assertEqual(result["visibleCount"], visible)
                self.assertEqual(len(result["products"]), queued)
                self.assertEqual(result["displayedTotal"], total)
                self.assertEqual(result["end"], {"type": "page-count", "current": 1, "total": pages})
                self.assertEqual(result["next"], ORIGIN + path + "?counter=1" if pages > 1 else None)
                self.assertEqual(result["filteredEmpty"], queued == 0)
                for card in result["cards"]:
                    self.assertNotRegex(card["card_text"].lower(), r"bikini|swim")

    def test_shapewear_accepts_specific_lingerie_types(self):
        page = self.open_listing("shapewear")
        page.evaluate("""() => {
            const names = ['Koronkowe Body', 'Shaping Corset', 'Satin Waist Cincher'];
            document.querySelectorAll('.product__name').forEach((a, i) => a.textContent = names[i]);
        }""")
        self.assertEqual(len(self.inspect(page)["products"]), 3)

    def test_bad_grid_or_next_link_fails(self):
        page = self.open_listing("bras")
        page.locator(CONFIG["listing"]["pagination"]["nextSelector"]).evaluate(
            "a => a.href = '?counter=2'"
        )
        with self.assertRaisesRegex(Error, "unexpected next page"):
            self.inspect(page)
        page.locator(CONFIG["listing"]["productLinkSelector"]).first.evaluate(
            "a => a.href = '/product-eng-99999-example.html'"
        )
        with self.assertRaisesRegex(Error, "product card does not match"):
            self.inspect(page)

    def test_synthetic_last_page_requires_complete_range(self):
        page = self.open_listing("bras", "?counter=5")
        page.evaluate("""() => {
            const cards = Array.from(document.querySelectorAll('#search .product'));
            cards.slice(22).forEach(card => card.remove());
            cards.slice(0, 22).forEach(card => card.setAttribute('data-product_page', '5'));
            const pager = document.querySelector('.pagination');
            pager.setAttribute('data-from', '151');
            pager.setAttribute('data-to', '172');
            pager.querySelector('.--active .pagination__link').textContent = '6';
            pager.querySelector('.--next').classList.add('--disabled');
        }""")
        result = self.inspect(page)
        self.assertIsNone(result["next"])
        self.assertEqual(result["end"], {"type": "page-count", "current": 6, "total": 6})
        page.locator("#search .product").first.evaluate("card => card.remove()")
        with self.assertRaisesRegex(Error, "pager and product range"):
            self.inspect(page)


if __name__ == "__main__":
    unittest.main()
