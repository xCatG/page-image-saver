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
        return self.open_fixture(url, fixture.read_text())

    def open_fixture(self, url, html):
        context = self.browser.new_context(service_workers="block")
        self.addCleanup(context.close)
        context.route("**/*", lambda route: route.fulfill(body=html, content_type="text/html; charset=utf-8")
                      if route.request.url == url and route.request.is_navigation_request() else route.abort())
        page = context.new_page()
        page.goto(url)
        page.add_script_tag(path=ROOT / "extension_helpers.js")
        page.add_script_tag(path=ROOT / "takeover_runner.js")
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
                    self.assertNotRegex(card["card_text"].lower(), r"swim")

    def test_briefs_require_product_specific_swim_evidence(self):
        page = self.open_listing("briefs")
        result = self.inspect(page)
        ids = ("2101", "2234", "2239", "2241", "2095", "2453", "2449")
        for product_id in ids:
            with self.subTest(product_id=product_id):
                self.assertEqual(page.locator(f'#search [data-product_id="{product_id}"]').count(), 1)
                self.assertFalse(any(f"-{product_id}-" in url for url in result["products"]))

        # Unrelated telemetry categories and the global nav do not describe a card.
        page.locator('script[type="text/plain"]').evaluate("""script => {
            script.textContent = script.textContent.replace('"item_list_id":"203"', '"item_list_id":"189"');
        }""")
        page.evaluate("""() => {
            const nav = document.createElement('nav');
            nav.innerHTML = '<a href="/eng_m_SWIMWEAR-121.html">SWIMWEAR</a>';
            document.body.prepend(nav);
            const card = document.querySelector('#search [data-product_id="2095"]');
            card.insertAdjacentHTML('beforeend', '<a href="/eng_m_SWIMWEAR_Bikini-Bottom-206.html">Bikini Bottom</a>');
        }""")
        products = self.inspect(page)["products"]
        for product_id in ids[:4]:
            self.assertTrue(any(f"-{product_id}-" in url for url in products))
        for product_id in ids[4:]:
            self.assertFalse(any(f"-{product_id}-" in url for url in products))

    def test_pdp_swim_breadcrumb_overrides_lingerie_title_and_product_category(self):
        probe = json.loads((ROOT / "tests/fixtures/polish-catalog-probes.json").read_text())[0]
        product = {**probe["product"], "category": "Bras"}
        gallery = "".join(
            f'<figure class="photos__figure"><a class="photos__link" href="{href}"></a></figure>'
            for href in probe["images"]
        )
        fixture = f'''<!doctype html><link rel="canonical" href="{probe['url']}">
        <script type="application/ld+json">{json.dumps(product)}</script>
        <div id="breadcrumbs" class="breadcrumbs"><div class="list_wrapper"><ol>
          <li class="category bc-item-1 --more"><a class="category" href="/eng_m_BRAS-119.html">BRAS</a>
            <ul class="breadcrumbs__sub"><li><a href="/eng_m_SWIMWEAR-121.html">SWIMWEAR</a></li></ul>
          </li>
          <li class="category bc-item-2"><a class="category" href="/eng_m_BRAS_Soft-Cup-Bras-with-Underwire-137.html">Soft Cup Bras with Underwire</a></li>
        </ol></div></div>
        <div id="projector_photos"><div id="photos_slider">{gallery}</div></div>
        <div class="traits__item"><span class="traits__label">Colour</span>
          <span class="traits__values">{probe['trait']}</span></div>'''
        page = self.open_fixture(probe["url"], fixture)
        read_scope = """async config => {
            const inspected = await inspectTakeoverPage(config, 'capture-discovery');
            return {
                product: inspected.product,
                decision: PageImageSaverTakeover.classifyTakeoverScope(inspected.product, config).decision,
                imageCount: inspected.imageCount,
            };
        }"""
        result = page.evaluate(read_scope, CONFIG)
        self.assertEqual(result["decision"], "include")
        self.assertEqual(result["product"]["color"], "black")
        self.assertEqual(result["imageCount"], 5)
        crumb = page.locator("#breadcrumbs ol > li.category > a.category").first
        for label, href in (
            ("SWIMWEAR", "/eng_m_SWIMWEAR-121.html"),
            ("Kostiumy kąpielowe", "/pol_m_Kategorie-123.html"),
            ("Stroje kąpielowe", "/pol_m_Kategorie-123.html"),
        ):
            with self.subTest(label=label):
                crumb.evaluate("(node, [label, href]) => {node.href = href; node.textContent = label;}", [label, href])
                self.assertEqual(page.evaluate(read_scope, CONFIG)["decision"], "exclude")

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
