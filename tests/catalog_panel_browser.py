"""Browser regression check for the image selector's catalog controls.

Run with: python3 tests/catalog_panel_browser.py
Requires the Python Playwright package and Chromium.
"""

from pathlib import Path
import unittest

from playwright.sync_api import sync_playwright


SOURCE = (Path(__file__).resolve().parents[1] / "content_script.js").read_text()
BACKGROUND = (Path(__file__).resolve().parents[1] / "background.js").read_text()
PANEL_SOURCE = (
    SOURCE[SOURCE.index("function normalizeImageUrl("):SOURCE.index("// Function to get the current domain")]
    + SOURCE[SOURCE.index("function filterImagesBySize("):SOURCE.index("function showStatusMessage(")]
    + SOURCE[SOURCE.index("function captureGallery("):SOURCE.index("function captureSwatchColor(")]
    + SOURCE[SOURCE.index("(function() {", SOURCE.index("// ================= Dynamic Image Capture")):
             SOURCE.index("// =======================================================================")]
)

BOOTSTRAP = """
let currentDomain = 'shop.example.test';
let currentFilteredImages = [];
let allImagesCache = [];
let ignoredImageUrls = new Set();
const imageSelections = new Map();
const renderedImageRows = new WeakMap();
const thumbnailRequestUrls = new Set();
const alreadyUploadedUrls = new Set();
const discoveredUrls = new Set();
const dynamicImageObjs = [];
let domainSettings = {minWidth: 50, minHeight: 50};
globalThis.storageValues = {};
globalThis.actions = [];
globalThis.savedImages = [];
globalThis.saveImagesToStorage = images => savedImages.push(...images);
globalThis.chrome = {
  runtime: {lastError: null},
  storage: {
    local: {
      get(defaults, callback) {
        setTimeout(() => callback({...defaults, ...storageValues}), 0);
      },
      set(values) { Object.assign(storageValues, values); }
    },
    sync: {
      get(_key, callback) { callback({...storageValues}); },
      set(values) { Object.assign(storageValues, values); }
    }
  }
};
globalThis.loadCaptureSiteConfig = async () => null;
globalThis.capturePageProduct = () => ({});
globalThis.refreshTakeoverProgress = async () => {};
globalThis.captureCurrentProduct = async () => { actions.push('capture'); return {}; };
globalThis.recordCaptureFailure = async () => {};
globalThis.showStatusMessage = () => {};
globalThis.inspectTakeoverPage = async () => ({});
globalThis.takeoverRequest = async action => { actions.push(action); return {}; };
globalThis.PageImageSaverHelpers = {
  captureResultMessage: () => 'Captured',
  filenameFromUrl: (url, fallback) => new URL(url).pathname.split('/').pop() || fallback
};
"""


class CatalogPanelBrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True, args=["--no-sandbox"])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def setUp(self):
        self.page = self.browser.new_page(viewport={"width": 1280, "height": 900})
        self.page.set_default_timeout(3000)
        self.page.route("https://shop.example.test/**", lambda route: route.fulfill(
            content_type="image/svg+xml",
            body='<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"/>'))
        self.page.set_content("<!doctype html><html><body></body></html>")
        self.page.add_script_tag(content=BOOTSTRAP + PANEL_SOURCE)

    def tearDown(self):
        self.page.close()

    def test_close_panel_while_status_request_is_pending(self):
        refresh = SOURCE[SOURCE.index('let takeoverRefreshSequence'):SOURCE.index('function takeoverCategory(')]
        self.page.add_script_tag(content=refresh)
        self.page.evaluate("""() => {
          globalThis.takeoverRequest = () => new Promise(resolve => {globalThis.finishStatus=resolve;});
          createImageSelectionUI([]);
        }""")
        self.page.locator('#close-btn').click()
        result = self.page.evaluate("""async () => {
          // Refresh explicitly so the promise itself is observable.
          createImageSelectionUI([]);
          const pending=refreshTakeoverProgress();
          document.querySelector('#close-btn').click();
          finishStatus({run:null,summary:{}});
          try { await pending; return 'settled'; } catch(error) {return error.message;}
        }""")
        self.assertEqual(result, 'settled')

    def open_panel(self):
        self.page.evaluate("createImageSelectionUI([])")
        self.page.wait_for_timeout(50)

    def test_catalog_is_closed_and_original_toolbar_and_grid_remain_usable(self):
        self.open_panel()
        details = self.page.locator("#catalog-capture-section")
        self.assertFalse(details.evaluate("element => element.open"))
        self.assertEqual(details.locator("summary").inner_text(), "Catalog capture")
        for button in ["save-selected-btn", "select-all-btn", "deselect-all-btn",
                       "save-page-btn", "take-screenshot-btn", "take-full-screenshot-btn", "close-btn"]:
            self.assertEqual(self.page.locator(f"#{button}").count(), 1)
            self.assertEqual(details.locator(f"#{button}").count(), 0)
        for control in ["capture-product-btn", "takeover-preview-btn", "takeover-start-btn",
                        "takeover-pause-btn", "takeover-resume-btn", "takeover-stop-btn",
                        "takeover-export-btn", "capture-image-mode", "capture-color-policy",
                        "capture-color", "capture-scope", "capture-scope-reason",
                        "capture-same-color-selection", "capture-auto-site"]:
            self.assertEqual(details.locator(f"#{control}").count(), 1, control)
        grid_height = self.page.locator("#image-list").evaluate(
            "element => element.getBoundingClientRect().height")
        print(f"Collapsed catalog: image grid is {grid_height:.0f}px tall in a 900px viewport")
        self.assertGreater(grid_height, 180, f"image grid height: {grid_height}")

    def test_feed_button_is_hidden_except_for_shopify(self):
        self.open_panel()
        self.assertEqual(self.page.locator('#shopify-feed-btn').count(), 1)
        self.assertTrue(self.page.locator('#shopify-feed-btn').evaluate('n => n.hidden'))
        self.page.locator('#close-btn').click()
        self.page.evaluate("loadCaptureSiteConfig = async () => ({platform:'shopify'})")
        self.open_panel()
        self.assertFalse(self.page.locator('#shopify-feed-btn').evaluate('n => n.hidden'))

    def test_open_state_persists_per_domain_after_reopening(self):
        self.open_panel()
        self.page.locator("#catalog-capture-section summary").click()
        self.assertTrue(self.page.locator("#catalog-capture-section").evaluate("element => element.open"))
        self.page.wait_for_function("storageValues['catalogCaptureOpen:shop.example.test'] === true")
        self.assertTrue(self.page.evaluate("storageValues['catalogCaptureOpen:shop.example.test']"))
        self.page.locator("#close-btn").click()
        self.open_panel()
        self.assertTrue(self.page.locator("#catalog-capture-section").evaluate("element => element.open"))
        self.page.locator("#close-btn").click()
        self.page.evaluate("currentDomain = 'other.example.test'")
        self.open_panel()
        self.assertFalse(self.page.locator("#catalog-capture-section").evaluate("element => element.open"))

    def test_compact_controls_leave_most_of_short_windows_for_images(self):
        for height in (600, 768, 900):
            with self.subTest(height=height):
                self.page.evaluate("document.querySelector('#image-selector-container')?.remove(); storageValues = {}")
                self.page.set_viewport_size({"width": 1280, "height": height})
                self.open_panel()
                panel = self.page.locator("#image-selector-container")
                grid = panel.locator("#image-list").bounding_box()
                self.assertGreaterEqual(grid["height"], height * 0.55)
                self.assertLessEqual(grid["y"] + grid["height"], height)
                panel.locator("#catalog-capture-section summary").click()
                for button in panel.locator("button").all():
                    size = button.bounding_box()
                    self.assertLessEqual(size["height"], 28, button.inner_text())
                    self.assertGreaterEqual(size["height"], 24, button.inner_text())
                    self.assertFalse(button.evaluate("el => el.scrollWidth > el.clientWidth"))
                panel.locator("#close-btn").click()
                self.page.evaluate("storageValues = {}")

    def test_host_touch_button_styles_do_not_expand_panel_or_lose_focus_ring(self):
        self.page.add_style_tag(content="""
          button { min-height: 56px; padding: 20px; margin: 12px;
                   font-size: 24px; line-height: 2; width: 100%; outline: none; }
        """)
        self.page.evaluate("document.body.innerHTML = '<button id=host-button>Host button</button>'")
        self.open_panel()
        panel = self.page.locator("#image-selector-container")
        panel.locator("#catalog-capture-section summary").click()
        for button in panel.locator("button").all():
            self.assertLessEqual(button.bounding_box()["height"], 28, button.inner_text())
        self.assertGreaterEqual(self.page.locator("#host-button").bounding_box()["height"], 56)
        self.page.keyboard.press("Tab")
        panel.locator("#save-selected-btn").focus()
        self.assertTrue(panel.locator("#save-selected-btn").evaluate("el => el.matches(':focus-visible')"))
        self.assertNotEqual(panel.locator("#save-selected-btn").evaluate(
            "el => getComputedStyle(el).outlineStyle"), "none")

    def test_local_folder_controls_still_leave_half_a_short_window_for_images(self):
        self.page.set_viewport_size({"width": 1280, "height": 600})
        self.page.evaluate("""() => { chrome.storage.sync.get = (_key, callback) =>
            callback({imageUploaderSettings: {local: {enabled: true}}}); }""")
        self.open_panel()
        panel = self.page.locator("#image-selector-container")
        self.assertTrue(panel.locator("#folder-name").is_visible())
        self.assertGreaterEqual(panel.locator("#image-list").bounding_box()["height"], 300)
        panel.locator("#catalog-capture-section summary").click()
        self.assertGreaterEqual(panel.locator("#image-list").bounding_box()["height"], 100)

    def test_compact_buttons_work_when_storefront_blocks_style_elements(self):
        self.page.evaluate("""() => {
          const policy = document.createElement('meta');
          policy.httpEquiv = 'Content-Security-Policy';
          policy.content = "style-src-elem 'none'; style-src-attr 'unsafe-inline'";
          document.head.appendChild(policy);
        }""")
        self.open_panel()
        self.assertLessEqual(self.page.locator("#save-selected-btn").bounding_box()["height"], 28)

    def test_user_toggle_wins_over_delayed_storage_restore(self):
        self.page.evaluate("""storageValues['catalogCaptureOpen:shop.example.test'] = false;
          const originalGet = chrome.storage.local.get;
          chrome.storage.local.get = (key, callback) => {
            if (key === 'catalogCaptureOpen:shop.example.test') {
              window.releaseSavedState = () => callback({[key]: false});
            } else originalGet(key, callback);
          };""")
        self.open_panel()
        self.page.locator("#catalog-capture-section summary").click()
        self.page.evaluate("releaseSavedState()")
        self.assertTrue(self.page.locator("#catalog-capture-section").evaluate("element => element.open"))
        self.page.wait_for_function("storageValues['catalogCaptureOpen:shop.example.test'] === true")
        self.assertTrue(self.page.evaluate("storageValues['catalogCaptureOpen:shop.example.test']"))

    def test_recent_failures_are_scoped_to_domain_and_refresh_on_open(self):
        self.page.evaluate("""storageValues.captureFailures = [
          {url: 'https://shop.example.test/old', at: '2026-09-01T00:00:00Z', reason: 'old'},
          {url: 'https://other.example.test/bra', at: '2026-09-29T00:00:00Z', reason: 'other site'},
          ...Array.from({length: 6}, (_, i) => ({url: `https://shop.example.test/${i}`,
            at: `2026-09-29T00:00:0${i}Z`, reason: `failure ${i}`}))
        ]""")
        self.open_panel()
        self.page.locator("#catalog-capture-section summary").click()
        failures = self.page.locator("#capture-failures li")
        self.assertEqual(failures.count(), 5)
        self.assertIn("shop.example.test", failures.first.inner_text())
        self.assertIn("2026-09-29T00:00:05Z", failures.first.inner_text())
        self.assertIn("failure 5", failures.first.inner_text())
        self.assertNotIn("other site", self.page.locator("#capture-failures").inner_text())
        self.assertNotIn("failure 0", self.page.locator("#capture-failures").inner_text())
        self.page.evaluate("""storageValues.captureFailures.push({url: 'https://shop.example.test/new',
          at: '2026-09-30T00:00:00Z', reason: '<img src=x onerror=alert(1)>'})""")
        self.page.locator("#catalog-capture-section summary").click()
        self.page.locator("#catalog-capture-section summary").click()
        self.page.wait_for_timeout(50)
        self.assertIn("<img src=x onerror=alert(1)>", failures.first.inner_text())
        self.assertEqual(self.page.locator("#capture-failures img").count(), 0)

    def test_toolbar_and_catalog_buttons_keep_their_click_handlers(self):
        self.page.evaluate("""createImageSelectionUI([{url: 'https://shop.example.test/bra.png'}])""")
        self.page.locator("#image-list input").uncheck()
        self.page.locator("#select-all-btn").click()
        self.assertTrue(self.page.locator("#image-list input").is_checked())
        self.page.locator("#deselect-all-btn").click()
        self.assertFalse(self.page.locator("#image-list input").is_checked())
        self.page.locator("#catalog-capture-section summary").click()
        self.page.locator("#capture-auto-site").check()
        self.page.locator("#select-all-btn").click()
        self.page.locator("#deselect-all-btn").click()
        self.assertFalse(self.page.locator("#image-list input").is_checked())
        self.assertTrue(self.page.locator("#capture-auto-site").is_checked())
        self.page.locator("#capture-product-btn").click()
        for button in ["takeover-start-btn", "takeover-pause-btn", "takeover-resume-btn",
                       "takeover-stop-btn", "takeover-export-btn"]:
            self.page.locator(f"#{button}").click()
        self.assertEqual(self.page.evaluate("actions"), ["capture", "takeoverStart", "takeoverPause",
                                                     "takeoverResume", "takeoverStop", "takeoverExport"])

    def test_toolbar_does_not_change_host_page_checkboxes_with_same_id(self):
        self.page.evaluate("""document.body.innerHTML = '<div id="image-list"><input type="checkbox" checked></div>';
          createImageSelectionUI([{url: 'https://shop.example.test/bra.png'}]);""")
        host = self.page.locator("body > #image-list input")
        own = self.page.locator("#image-selector-container #image-list input")
        self.page.locator("#select-all-btn").click()
        self.assertTrue(own.is_checked())
        self.page.locator("#deselect-all-btn").click()
        self.assertFalse(own.is_checked())
        self.assertTrue(host.is_checked())

    def test_selections_survive_dynamic_addition_filtering_and_ignore_by_exact_url(self):
        self.page.evaluate("""() => {
          const images = [100, 200].map(width => ({width, height: width,
            url: 'https://shop.example.test/bra.png?w=' + width}));
          createImageSelectionUI(images);
          window.firstThumbnail = document.querySelector('#image-list img');
        }""")
        boxes = self.page.locator("#image-list input")
        self.page.locator("#image-list > div").first.click(position={"x": 15, "y": 40})
        self.assertFalse(boxes.nth(0).is_checked())
        boxes.nth(1).uncheck()
        boxes.nth(1).check()
        self.page.evaluate("handleDynamicImage('https://shop.example.test/new.png')")
        self.page.wait_for_function("document.querySelectorAll('#image-list input').length === 3")
        self.assertTrue(self.page.evaluate("firstThumbnail === document.querySelector('#image-list img')"))
        self.assertEqual([box.is_checked() for box in boxes.all()], [False, True, True])

        self.page.locator("#min-width").fill("180")
        self.page.locator("#apply-filter-btn").click()
        self.assertEqual([box.is_checked() for box in boxes.all()], [True])
        self.page.locator("#min-width").fill("50")
        self.page.locator("#apply-filter-btn").click()
        self.assertEqual([box.is_checked() for box in boxes.all()], [False, True, True])

        self.page.get_by_role("button", name="✕ Ignore", exact=True).first.click()
        self.assertEqual([box.is_checked() for box in boxes.all()], [False, False, True])
        self.page.get_by_role("button", name="↩ Unignore", exact=True).first.click()
        self.assertEqual([box.is_checked() for box in boxes.all()], [False, True, True])

    def test_save_and_catalog_use_the_rows_even_when_discovery_reorders(self):
        self.page.evaluate("""() => {
          const chosen = {url: 'https://shop.example.test/chosen.png', alt: 'Chosen image'};
          const other = {url: 'https://shop.example.test/other.png'};
          createImageSelectionUI([chosen, other]);
          document.querySelector('#image-list > div:last-child input').click();
          document.querySelector('#capture-same-color-selection').checked = true;
          currentFilteredImages = [other, chosen];
        }""")
        chosen = "https://shop.example.test/chosen.png"
        self.assertEqual(self.page.evaluate("captureGallery(null, 'selected')"), [chosen])
        self.page.locator("#save-selected-btn").click()
        self.assertEqual(self.page.evaluate("savedImages"), [{"url": chosen, "alt": "Chosen image"}])
        self.page.evaluate("updateImageList(currentFilteredImages)")
        boxes = self.page.locator("#image-list input")
        self.assertEqual([box.is_checked() for box in boxes.all()], [False, True])
        self.assertEqual(self.page.evaluate("captureGallery(null, 'selected')"), [chosen])

    def test_hover_rescan_removes_stale_rows_and_skips_sidebar_images(self):
        listener = SOURCE.index("\nchrome.runtime.onMessage.addListener((message, sender, sendResponse)")
        self.page.add_script_tag(content="""
          const requestEvents = {};
          let receiveContentMessage;
          chrome.runtime.onMessage = {addListener(fn) { receiveContentMessage = fn; }};
          chrome.tabs = {sendMessage(_tab, message, callback) { receiveContentMessage(message, {}, callback); }};
          chrome.webRequest = Object.fromEntries(['onCompleted', 'onBeforeRedirect', 'onErrorOccurred']
            .map(event => [event, {addListener(fn) { requestEvents[event] = fn; }}]));
        """ + SOURCE[listener:SOURCE.index("// Log that the content script has loaded", listener)]
            + BACKGROUND[BACKGROUND.index("function isTrackingPixel("):
                         BACKGROUND.index("const settingsHelpers =")])
        self.page.evaluate("""() => {
          document.body.innerHTML = '<img id="first" width="100" height="100" ' +
            'data-src="https://shop.example.test/first.png?w=160#detail"><img width="100" height="100" ' +
            'data-src="https://shop.example.test/second.png">';
          createImageSelectionUI(findAllImages());
          window.secondRow = document.querySelector('#image-list').lastElementChild;
          secondRow.querySelector('input').click();
          secondRow.style.backgroundImage = 'url(https://shop.example.test/sidebar.png)';
        }""")
        self.page.wait_for_function("document.querySelector('#image-list img').naturalWidth > 0")
        self.page.evaluate("""() => {
          const preview = {tabId: 1, type: 'image', url: 'https://shop.example.test/first.png?w=160'};
          requestEvents.onCompleted({...preview, requestId: 'direct'});
          const redirected = 'https://shop.example.test/final.png';
          requestEvents.onBeforeRedirect({...preview, requestId: 'redirected', redirectUrl: redirected});
          requestEvents.onCompleted({...preview, requestId: 'redirected', url: redirected});
          const first = document.querySelector('#first');
          first.dataset.src = 'https://shop.example.test/replacement.png';
          first.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
          requestEvents.onCompleted({...preview, requestId: 'page-image',
            url: 'https://shop.example.test/first.png?w=240'});
        }""")
        self.page.wait_for_function("""document.querySelector('#image-list img').src.endsWith('/replacement.png') &&
            document.querySelectorAll('#image-list input').length === 3""")
        self.assertEqual(self.page.evaluate("allImagesCache.map(image => image.url)"), [
            "https://shop.example.test/replacement.png", "https://shop.example.test/second.png",
            "https://shop.example.test/first.png?w=240"])
        self.assertTrue(self.page.evaluate("secondRow === document.querySelector('#image-list').children[1]"))
        self.assertEqual([box.is_checked() for box in self.page.locator("#image-list input").all()],
                         [True, False, True])

    def test_new_manual_failure_appears_while_catalog_stays_open(self):
        self.page.evaluate("""(() => { captureCurrentProduct = async () => { throw Error('receiver unreachable'); };
          recordCaptureFailure = async error => { storageValues.captureFailures = [{
            url: 'https://shop.example.test/bra', at: 'now', reason: error.message}]; }; })()""")
        self.open_panel()
        self.page.locator("#catalog-capture-section summary").click()
        self.page.locator("#capture-product-btn").click()
        self.page.wait_for_function("document.querySelector('#capture-failures').textContent.includes('receiver unreachable')")
        self.assertIn("receiver unreachable", self.page.locator("#capture-failures").inner_text())


if __name__ == "__main__":
    unittest.main()
