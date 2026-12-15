"""Headed end-to-end tests with routed pages and the real loopback receiver.

Run with uv run --offline --with playwright --with pillow python tests/headed_takeover_browser.py -v.
Use LINGERIE_TRENDS_ROOT if the receiver checkout is not a sibling directory.
"""

from base64 import b64decode
from contextlib import contextmanager
from hashlib import sha256
from html import escape
from http.server import ThreadingHTTPServer
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from urllib.parse import urlsplit
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT))
sys.path.insert(0, os.environ.get("LINGERIE_TRENDS_ROOT", str(ROOT.parent / "lingerie_trends")))

from lingerie_trends.catalog_capture_receiver import CaptureReceiver, ReceiverHandler
from scripts import headed_takeover as runner

SITE = "https://us.chantelle.com"
LISTING = SITE + "/list-fixture"
PRODUCTS = [SITE + "/product/" + name for name in ("bra-black", "brief-black", "bra-red")]
IMAGE = "https://imagedelivery.net/fixture/prod/production/P/STYLE/BLACK/w=1024"
PNG = b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAn8AAAAASUVORK5CYII=")
TOKEN = "fixture-receiver-token"


@contextmanager
def receiver(root):
    # Chromium derives the unpacked extension ID from the manifest's public key.
    public_key = b64decode(json.loads((ROOT / "manifest.json").read_text())["key"])
    extension_id = sha256(public_key).hexdigest()[:32].translate(
        str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    root.mkdir()
    marker_id = "headed-capture-fixture"
    (root / ".catalog-capture-marker").write_text(marker_id + "\n")
    app = CaptureReceiver(root, token=TOKEN, extension_origin=f"chrome-extension://{extension_id}",
                          marker_id=marker_id)
    with ThreadingHTTPServer(("127.0.0.1", 0), ReceiverHandler) as server:
        server.app = app
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def storefront_cases():
    fixtures = ROOT / "tests/fixtures"

    def read_json(name):
        return json.loads((fixtures / name).read_text())

    cases = {}
    for name in ("uk-storefronts-expected.json", "vtex-br-expected.json"):
        for row in read_json(name):
            cases[row["url"]] = ((fixtures / (row.get("file") or row["fixture"])).read_text(),
                                 row["images"], (row.get("product") or row["facts"])["color"])

    body = (fixtures / "pourmoi-lavish-pilot.html").read_text()
    url = "https://www.pourmoiclothing.com/products/lavish-underwired-babydoll-chemise/"
    cases[url] = (body, re.findall(r' zoom="([^"]+)"', body), "Black")

    for row in read_json("polish-catalog-probes.json"):
        url = row["url"]
        host = urlsplit(url).hostname
        if host == "www.ewa-michalak.pl":
            links = "".join(f'<div class="photos__figure"><a class="photos__link" href="{escape(image)}"></a></div>'
                            for image in row["images"])
            gallery = f'<div id="projector_photos"><div id="photos_slider">{links}</div></div>'
            gallery += (f'<div class="traits__item"><span class="traits__label">Colour</span>'
                        f'<span class="traits__values">{escape(row["trait"])}</span></div>')
        elif host == "www.gaia.com.pl":
            links = "".join(f'<a class="thumbImage" href="{escape(image)}"></a>' for image in row["images"])
            gallery = (f'<div class="product-essential"><div class="product-media">'
                       f'<div class="imageGallery">{links}</div></div></div>')
        else:
            images = "".join(f'<img class="open-gallery" src="{escape(image)}">' for image in row["images"])
            gallery = (f'<div class="product-details__image"><div class="productDetails-images--container">'
                       f'{images}</div></div><button class="button-option-variants" data-selected="true" '
                       f'title="{escape(row["swatch"])}"></button>')
        body = (f'<link rel="canonical" href="{escape(url)}">'
                f'<script type="application/ld+json">{json.dumps(row["product"])}</script>{gallery}')
        cases[url] = (body, row["expectedImages"], row["facts"]["color"])
    return cases


def fixture_child():
    denied = os.environ.get("PIS_FIXTURE_DENIED")
    storefront = os.environ.get("PIS_FIXTURE_STOREFRONT")
    page_body, page_images, _ = storefront_cases()[storefront] if storefront else (None, (), None)
    late = os.environ.get("PIS_FIXTURE_LATE")
    if late:
        # Hide the product data, as before hydration. "late" restores it; "never" does not.
        hidden = page_body.replace('application/ld+json', 'application/x-late').replace('rel="canonical"', 'rel="x-late"')
        assert hidden != page_body
        page_body = hidden + ('''<script>setTimeout(() => {
          document.querySelectorAll('script[type="application/x-late"]').forEach(node => { node.type = 'application/ld+json'; });
          document.querySelectorAll('link[rel="x-late"]').forEach(node => { node.rel = 'canonical'; });
        }, 3000)</script>''' if late == "late" else "")
    trace = Path(os.environ["PIS_FIXTURE_TRACE"])
    launch = runner.launch_context

    class FixtureChromium:
        def __init__(self, chromium):
            self.chromium = chromium

        def launch_persistent_context(self, profile, **options):
            options["args"].append("--disable-gpu")
            # A dead loopback proxy prevents non-local traffic even if a request escapes routing.
            return self.chromium.launch_persistent_context(
                profile, **options, proxy={"server": "http://127.0.0.1:1", "bypass": "127.0.0.1"},
            )

    def launch_fixture(chromium, extension, profile):
        context = launch(FixtureChromium(chromium), extension, profile)

        def route_fixture(route):
            url = route.request.url
            if url.startswith(("chrome-extension://", "http://127.0.0.1:")):
                route.continue_()
            elif url == storefront:
                with trace.open("a") as stream:
                    stream.write(f"{time.monotonic()} {url}\n")
                route.fulfill(content_type="text/html; charset=utf-8", body=page_body)
            elif url in page_images:
                route.fulfill(content_type="image/png", body=PNG)
            elif url == LISTING:
                with trace.open("a") as stream:
                    stream.write(f"{time.monotonic()} {url}\n")
                cards = "".join(f'<a class="product-card__link" href="{p}">Bra</a>' for p in PRODUCTS)
                route.fulfill(content_type="text/html", body=f'{cards}<span id="total">3 items</span>')
            elif url in PRODUCTS:
                with trace.open("a") as stream:
                    stream.write(f"{time.monotonic()} {url}\n")
                product = {"@type": "Product", "name": "Fixture Bra", "color": "Black",
                           "offers": {"price": "42", "priceCurrency": "USD"}}
                route.fulfill(status=429 if url == denied else 200, content_type="text/html",
                              body=f'<script type="application/ld+json">{json.dumps(product)}</script>'
                              f'<div class="pdp-product-images__image"><img class="main-pdp-image" src="{IMAGE}"></div>')
            elif url in (IMAGE, IMAGE.replace("1024", "2048")):
                route.fulfill(content_type="image/png", body=PNG)
            else:
                route.fulfill(status=404, body="Missing fixture")

        context.route("**/*", route_fixture)
        return context

    with patch.object(runner, "launch_context", launch_fixture):
        raise SystemExit(runner.main(sys.argv[2:]))


class HeadedTakeoverTest(unittest.TestCase):
    def test_two_product_pilot_publishes_over_http_at_normal_pace(self):
        self.run_case("queue", 0, PRODUCTS[:2])

    def test_listing_seeds_discover_then_capture_the_pilot(self):
        self.run_case("seeds", 0, [LISTING, *PRODUCTS[:2]])

    def test_429_pauses_and_same_profile_does_not_resume(self):
        self.run_case("queue", 3, PRODUCTS[:1], denied=PRODUCTS[0])

    def test_pour_moi_cached_pilot_publishes_fixed_queue_product(self):
        url = "https://www.pourmoiclothing.com/products/lavish-underwired-babydoll-chemise/"
        self.run_case("queue", 0, [url], storefront=url)

    def test_saved_probes_publish_through_fixed_queues(self):
        for url in storefront_cases():
            if url.endswith("/lavish-underwired-babydoll-chemise/"):
                continue
            with self.subTest(site=urlsplit(url).hostname):
                self.run_case("queue", 0, [url], storefront=url)

    def test_late_product_data_is_awaited_and_missing_data_is_explained(self):
        for url in storefront_cases():
            if urlsplit(url).hostname not in ("us.panache-lingerie.com", "www.hopeoficial.com.br"):
                continue
            for late in ("late", "never"):
                with self.subTest(site=urlsplit(url).hostname, data=late):
                    self.run_case("queue", 0 if late == "late" else 1, [url], storefront=url, late=late)

    def test_missing_display_exits_one(self):
        with tempfile.TemporaryDirectory(prefix="pis-no-display-") as temp:
            root = Path(temp)
            env = {key: value for key, value in os.environ.items() if key not in ("DISPLAY", "WAYLAND_DISPLAY")}
            proc = subprocess.run([sys.executable, str(ROOT / "scripts/headed_takeover.py"),
                                   "--receiver-url", "http://127.0.0.1:1", "--token-env", "TOKEN",
                                   "--queue", str(root / "queue.json"), "--status-file", str(root / "status"),
                                   "--log-file", str(root / "log.jsonl")],
                                  env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertIn("no display", (root / "status").read_text())
            print(f"no display exit {proc.returncode} | {(root / 'status').read_text().strip()}", flush=True)

    def run_case(self, kind, expected, visits, denied=None, storefront=None, late=None):
        with tempfile.TemporaryDirectory(prefix="pis-headed-test-") as temp, receiver(
                Path(temp) / "receiver"
        ) as url:
            root = Path(temp)
            extension = ROOT
            if kind == "seeds":
                extension = root / "fixture-extension"
                shutil.copytree(ROOT, extension, ignore=shutil.ignore_patterns(".git", "tests", "node_modules"))
                config_path = extension / "site_config/us.chantelle.com.json"
                config = json.loads(config_path.read_text())
                config["listing"]["endCheck"] = {"type": "result-total", "selector": "#total"}
                config_path.write_text(json.dumps(config))
            report = {"schema_version": 1, "site": "us.chantelle.com"}
            if storefront:
                site = urlsplit(storefront).hostname
                listing = f"https://{site}/fixture-listing"
                report.update(site=site, format=runner.DISCOVERY, mode="discovery", listings=[
                    {"url": listing, "final_url": listing, "products": [{"url": storefront}]},
                ])
            elif kind == "queue":
                report.update(format=runner.DISCOVERY, mode="discovery", listings=[
                    {"url": LISTING, "final_url": LISTING,
                     "products": [{"url": product} for product in (PRODUCTS[0], *PRODUCTS)]},
                ])
            else:
                report.update(format=runner.SEEDS, seeds=[LISTING])
            source = root / "input.json"
            source.write_text(json.dumps(report))
            token = root / "fixture-token"
            token.write_text(TOKEN + "\n")
            status = root / "status"
            log = root / "progress.jsonl"
            trace = root / "visits"
            token_args = ["--token-file", str(token)] if kind == "seeds" else ["--token-env", "PIS_FIXTURE_TOKEN"]
            command = [sys.executable, __file__, "--fixture-child",
                       "--extension", str(extension), "--profile", str(root / "profile"),
                       "--receiver-url", url, *token_args,
                       "--queue" if kind == "queue" else "--listing-seeds", str(source),
                       "--max-products", "1" if storefront else "2", "--status-file", str(status), "--log-file", str(log)]
            env = dict(os.environ, PIS_FIXTURE_TRACE=str(trace), PIS_FIXTURE_DENIED=denied or "",
                       PIS_FIXTURE_TOKEN=TOKEN, PIS_FIXTURE_STOREFRONT=storefront or "",
                       PIS_FIXTURE_LATE=late or "")

            def run_child():
                proc = subprocess.run(command, env=env, capture_output=True, text=True, timeout=90)
                terminal = status.read_text().strip()
                events = [json.loads(line) for line in log.read_text().splitlines()]
                self.assertEqual(proc.returncode, expected, (proc.stderr, terminal, events))
                self.assertEqual(events[-1]["status"], terminal)
                self.assertNotIn(TOKEN, proc.stdout + proc.stderr + log.read_text())
                print(f"{kind} exit {proc.returncode} | {terminal}", flush=True)
                return terminal

            terminal = run_child()
            published = sorted(
                (json.loads(path.read_text()) for path in (root / "receiver").glob("*/captures/*.json")),
                key=lambda row: row["captured_at"],
            )
            observed = [line.split() for line in trace.read_text().splitlines()]
            self.assertEqual([address for _, address in observed], visits)
            if late == "never":
                self.assertEqual(published, [])
                failed = json.loads(log.read_text().splitlines()[-1])["failed_products"]
                self.assertEqual([row["url"] for row in failed], [storefront])
                self.assertTrue(failed[0]["reason"])
                self.assertEqual(failed[0]["diagnostic"]["url"], storefront)
                self.assertIsNone(failed[0]["diagnostic"]["canonical"])
                self.assertEqual(failed[0]["diagnostic"]["jsonld"], [])
                print(f"explained failure {failed[0]}", flush=True)
            elif storefront:
                _, images, color = storefront_cases()[storefront]
                self.assertTrue(terminal.startswith("DONE: 1 captured"), terminal)
                self.assertEqual(len(published), 1)
                self.assertEqual(published[0]["identity"]["product_url"], storefront)
                self.assertEqual(published[0]["identity"]["selected_color"], color)
                self.assertEqual([row["fetched_url"] for row in published[0]["evidence"]["images"]], images)
                print(f"fixed queue {urlsplit(storefront).hostname} | {len(images)} gallery images", flush=True)
            elif expected == 0:
                self.assertTrue(terminal.startswith("DONE: 2 captured"))
                self.assertEqual([row["identity"]["product_url"] for row in published], PRODUCTS[:2])
                for row in published:
                    self.assertEqual([image["fetched_url"] for image in row["evidence"]["images"]],
                                     [IMAGE.replace("1024", "2048")])
                gaps = [float(second[0]) - float(first[0]) for first, second in zip(observed, observed[1:])]
                self.assertGreaterEqual(min(gaps), 8.9)
                print(f"{kind} navigation gaps in seconds | {', '.join(f'{gap:.2f}' for gap in gaps)}", flush=True)
            else:
                self.assertIn("PAUSED: challenge or HTTP 429", terminal)
                self.assertEqual(published, [])
                self.assertEqual(run_child(), terminal)
                self.assertEqual(trace.read_text().splitlines(), [" ".join(row) for row in observed])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture-child"]:
        fixture_child()
    else:
        unittest.main()
