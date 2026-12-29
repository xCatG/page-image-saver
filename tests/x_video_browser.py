"""Offline smoke test. Run uv run --offline --with playwright python tests/x_video_browser.py"""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
POSTER = "https://pbs.twimg.com/amplify_video_thumb/{}/img/poster"
MP4 = "https://video.twimg.com/amplify_video/{}/vid/avc1/{}x1280/{}-{}.mp4?tag=1"


def intercept(route):
    if route.request.resource_type == "document":
        preload = "" if "?xhr" in route.request.url else "<script>fetch('/i/api/graphql/id/TweetDetail')</script>"
        route.fulfill(content_type="text/html", body=f"""
            <video poster="{POSTER.format(123)}?format=jpg"></video>
            {preload}
        """)
    elif "graphql" in route.request.url:
        route.fulfill(json={"data": [{
            "media_url_https": POSTER.format(post) + ".jpg",
            "video_info": {"variants": [{
                "content_type": "video/mp4", "bitrate": width,
                "url": MP4.format(post, width, post, width),
            } for width in (360, 720)]},
        } for post in (123, 456)]})
    else:
        route.abort()


def check_save(context, downloads):
    worker = (context.service_workers or [context.wait_for_event("serviceworker")])[0]
    # Use the real Downloads API, with synthetic bytes supplied by the worker.
    worker.evaluate("""async () => {
        await chrome.storage.sync.set({imageUploaderSettings: {
            local: {enabled: true, baseFolder: 'test', saveJson: true}
        }});
        const original = fetch;
        self.fetch = (url, ...args) => String(url).startsWith('https://video.twimg.com/')
            ? Promise.resolve(new Response(new Uint8Array(16384).fill(43),
                {headers: {'Content-Type': 'video/mp4'}}))
            : original(url, ...args);
    }""")
    page = context.new_page()
    context.new_cdp_session(page).send("Browser.setDownloadBehavior", {
        "behavior": "default",
    })
    page.goto("https://x.com/example/status/123")
    page.bring_to_front()
    page.keyboard.press("Control+Alt+Shift+i")
    rows = page.locator("#image-list > div")
    rows.filter(has_text="123-720.mp4").first.wait_for(timeout=5000)
    assert rows.count() == 1, rows.all_inner_texts()

    page.evaluate("""poster => {
        history.pushState({}, '', '/example/status/456');
        const player = document.querySelector('video');
        player.poster = poster;
        player.dispatchEvent(new Event('playing'));
    }""", POSTER.format(456) + "?format=jpg")
    rows.filter(has_text="456-720.mp4").first.wait_for(timeout=5000)
    assert rows.count() == 1, rows.all_inner_texts()
    page.locator("#save-selected-btn").click(timeout=5000)
    for _ in range(100):
        if list(downloads.rglob("*.json")) and list(downloads.rglob("*.mp4")):
            break
        page.wait_for_timeout(100)
    video, = downloads.rglob("*.mp4")
    assert video.name == "456-720.mp4" and video.read_bytes() == b"+" * 16384
    metadata = json.loads(video.with_suffix(".json").read_text())
    assert metadata["sourceUrl"] == "https://x.com/example/status/456"
    print("PASS one MP4 after navigation, 16384 matching bytes, correct source in sidecar")


def check_xhr_upgrade(context, response_type):
    page = context.new_page()
    page.goto(f"https://x.com/example/status/123?xhr={response_type}")
    page.bring_to_front()
    page.keyboard.press("Control+Alt+Shift+i")
    page.locator("#image-list").wait_for(state="attached", timeout=5000)
    # Deliver the same completion message as a master playlist request, without
    # relying on Chromium's webRequest behavior for intercepted responses.
    context.service_workers[0].evaluate("""async url => {
        const [tab] = await chrome.tabs.query({url});
        await chrome.tabs.sendMessage(tab.id, {
            action: 'dynamicStreamLoaded',
            url: 'https://video.twimg.com/amplify_video/123/pl/master.m3u8'
        });
    }""", page.url)
    rows = page.locator("#image-list > div")
    rows.filter(has_text="master.m3u8").first.wait_for(timeout=5000)
    assert rows.count() == 1, rows.all_inner_texts()
    assert "HLS playlist only" in rows.first.inner_text()
    page.evaluate("""responseType => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/i/api/graphql/id/TweetDetail');
        xhr.responseType = responseType;
        xhr.send();
    }""", response_type)
    rows.filter(has_text="123-720.mp4").first.wait_for(timeout=5000)
    assert rows.count() == 1, rows.all_inner_texts()
    assert "master.m3u8" not in rows.first.inner_text()
    print(f"PASS XHR {response_type} upgraded playlist to highest-bitrate MP4")
    page.close()


if __name__ == "__main__":
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        profile = Path(tmp) / "profile" / "Default"
        profile.mkdir(parents=True)
        (profile / "Preferences").write_text(json.dumps({
            "download": {"default_directory": str(Path(tmp) / "downloads"), "prompt_for_download": False}
        }))
        context = pw.chromium.launch_persistent_context(
            Path(tmp) / "profile", channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ROOT}", f"--load-extension={ROOT}",
                  "--disable-background-networking"])
        try:
            context.route("**/*", intercept)
            check_save(context, Path(tmp) / "downloads")
            for response_type in ("text", "json"):
                check_xhr_upgrade(context, response_type)
        finally:
            context.close()
