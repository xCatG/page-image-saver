"""Offline screenshot regression for X-style history navigation.

Run with uv run --offline --with playwright python tests/screenshot_browser.py -v
"""

from pathlib import Path
import tempfile
import unittest

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def capture(worker):
    # Call the installed content script directly so no save or upload is triggered.
    return worker.evaluate("""async () => {
        const [tab] = await chrome.tabs.query({url: 'https://x.com/*'});
        const [frame] = await chrome.scripting.executeScript({
            target: {tabId: tab.id},
            func: async () => {
                try {
                    const image = await window.PageScreenshot.captureFullPage();
                    return image.split(',', 1)[0];
                } catch (error) {
                    return error.message;
                }
            }
        });
        return frame.result;
    }""")


class ScreenshotBrowserTest(unittest.TestCase):
    def test_route_changes_before_and_during_capture(self):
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
                page.evaluate("history.pushState({}, '', '/example/status/123')")
                self.assertEqual(capture(worker), "data:image/jpeg;base64")

                # Navigate after the first strip, as the second scroll settles.
                page.evaluate("""window.addEventListener('scroll', () => {
                    if (scrollY > 0) history.pushState({}, '', '/example/status/456');
                })""")
                self.assertIn("active tab or page changed", capture(worker))
                self.assertEqual(page.url, "https://x.com/example/status/456")
            finally:
                context.close()


if __name__ == "__main__":
    unittest.main()
