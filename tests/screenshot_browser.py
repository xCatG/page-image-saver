"""Offline screenshot regression for X-style history navigation.

Run with uv run --offline --with playwright --with pillow python tests/screenshot_browser.py -v
"""

from base64 import b64decode
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path
import tempfile
import unittest

from PIL import Image
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def capture(worker, multipart=False):
    # Call the installed content script directly so no save or upload is triggered.
    return worker.evaluate("""async multipart => {
        const [tab] = await chrome.tabs.query({url: 'https://x.com/*'});
        const [frame] = await chrome.scripting.executeScript({
            target: {tabId: tab.id},
            args: [multipart],
            func: async multipart => {
                if (multipart) {
                    const files = [];
                    const api = window.PageScreenshot;
                    api.saveScreenshot = async (image, name) => files.push({image, name});
                    await api.initiateScreenshot(true);
                    return files;
                }
                try {
                    const image = await window.PageScreenshot.captureFullPage();
                    return image;
                } catch (error) {
                    return error.message;
                }
            }
        });
        return frame.result;
    }""", multipart)


@contextmanager
def offline_page():
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as playwright:
        context = playwright.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ROOT}", f"--load-extension={ROOT}"])
        try:
            context.route("**/*", lambda route: route.fulfill(
                content_type="text/html", body="<body style='height:150vh'>Offline fixture</body>"))
            # First install opens Settings and activates it. Let that finish
            # before activating the test page, just as a user would.
            worker = (context.service_workers or [context.wait_for_event("serviceworker")])[0]
            worker.evaluate("""async () => {
                const settings = chrome.runtime.getURL('settings.html');
                for (let i = 0; i < 100; i++) {
                    if ((await chrome.tabs.query({url: settings})).length) return;
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                throw new Error('Settings did not open');
            }""")
            page = context.new_page()
            page.goto("https://x.com/home")
            page.bring_to_front()
            yield page, worker
        finally:
            context.close()


class ScreenshotBrowserTest(unittest.TestCase):
    def test_fractional_zoom_keeps_the_captured_width(self):
        with offline_page() as (page, worker):
            # 1367 physical pixels at 125% round to 1094 CSS pixels.
            page.set_viewport_size({"width": 1367, "height": 600})
            worker.evaluate("""async () => {
                const [tab] = await chrome.tabs.query({url: 'https://x.com/*'});
                await chrome.tabs.setZoom(tab.id, 1.25);
            }""")
            page.wait_for_function("devicePixelRatio === 1.25 && innerWidth === 1094")
            page.evaluate("document.body.style.cssText = 'margin:0; height:960px'")
            result = capture(worker)
            self.assertTrue(result.startswith("data:image/jpeg;base64,"), result[:120])
            with Image.open(BytesIO(b64decode(result.split(",", 1)[1]))) as jpeg:
                self.assertEqual(jpeg.size, (1367, 1200))

    def test_route_changes_before_and_during_capture(self):
        with offline_page() as (page, worker):
            page.evaluate("history.pushState({}, '', '/example/status/123')")
            self.assertTrue(capture(worker).startswith("data:image/jpeg;base64,"))

            # Navigate after the first strip, as the second scroll settles.
            page.evaluate("""window.addEventListener('scroll', () => {
                if (scrollY > 0) history.pushState({}, '', '/example/status/456');
            })""")
            self.assertIn("active tab or page changed", capture(worker))
            self.assertEqual(page.url, "https://x.com/example/status/456")

    def test_tall_page_keeps_top_middle_and_bottom(self):
        with offline_page() as (page, worker):
            # Seven viewport captures with a partial final strip.
            page.set_viewport_size({"width": 800, "height": 3000})
            page.evaluate("""document.body.style.cssText = `
                margin:0; height:20480px;
                background:linear-gradient(red 0 3000px, lime 3000px 16384px, blue 16384px 100%);
            `""")
            files = capture(worker, multipart=True)
            self.assertEqual(len(files), 2)
            prefix = files[0]["name"].split("_part")[0]
            self.assertRegex(prefix, r"^screenshot_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$")
            for index, height in enumerate([16384, 4096]):
                part = files[index]
                self.assertEqual(part["name"], f"{prefix}_part{index + 1:03}_of_2.jpg")
                with Image.open(BytesIO(b64decode(part["image"].split(",", 1)[1]))) as jpeg:
                    self.assertEqual(jpeg.size, (800, height))
                    # Verify every row across the viewport and file boundaries.
                    pixels = jpeg.load()
                    for y in range(height):
                        channel = 2 if index else int(y >= 3000)
                        self.assertGreater(pixels[400, y][channel], 150, (index, y))
            self.assertEqual(page.evaluate("scrollY"), 0)


if __name__ == "__main__":
    unittest.main()
