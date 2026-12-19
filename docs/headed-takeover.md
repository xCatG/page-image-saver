# Headed catalog take-over on Linux

Use a running Linux graphical session or WSLg. Install Playwright's Chromium once with
`uv run --with playwright playwright install chromium`. Run from a checkout that
includes the runner and the packaged config for the target site.

```bash
uv run --with playwright python scripts/headed_takeover.py \
  --extension "$PWD" \
  --queue /path/to/discovery.json \
  --max-products 2 \
  --receiver-url http://receiver.local:8765 \
  --token-file /path/to/private/receiver-token \
  --status-file /path/to/run/status \
  --log-file /path/to/run/progress.jsonl
```

The profile defaults to `~/.cache/page-image-saver/takeover-profile`. For a
separate run, pass `--profile /path/to/dedicated-profile` with a fresh directory
or one initialized by this runner. Keep the profile private because it stores
the receiver settings. Use `--token-env PIS_RECEIVER_TOKEN` to read an exported
variable by name.

The extension validates the panel's `page-image-saver-discovery/v1` format and
deduplicates products in input order. `--max-products` caps the fixed queue after
deduplication. Omit the cap for the full queue. Use `--listing-seeds /path/to/seeds.json`
in place of `--queue` for a `page-image-saver-listing-seeds/v1` file. The extension
checks all listing seeds and their pagination before preparing the capture queue.
For seed inputs, the pilot cap applies to products after discovery finishes.
The extension controls navigation pacing.

The status file shows the latest line. The JSONL log appends phase, extension
status and counts when progress changes. During discovery, the denominator is
the number of listing pages known so far. A run that pauses or ends with gaps
logs each failed product in `failed_products`, with its reason and, for rejected
product data, what the page contained. Keep a separate status and log pair
for each invocation you want to track independently.

- Exit 0 writes `DONE` with receiver-confirmed captures, verified skips, gone
  products and exclusions.
- Exit 3 writes `PAUSED` with the extension's reason. Three failed products in a
  row also pause the run. Inspect the reason before taking any further action.
  Reopening a profile with a saved pause reports that pause.
- Exit 1 writes `ERROR` for setup failures, interrupted runs, incomplete
  discovery or captures that finish with gaps. If interrupted mid-run, keep
  that profile for inspection and use a fresh dedicated profile when ready to
  start a new run.

Run the offline browser tests from the extension checkout in a graphical session
with cached Playwright Chromium. The tests route storefront pages and images to
fixtures and publish to the real `lingerie_trends` receiver on loopback, using a
temporary capture directory. They require Pillow and a sibling `lingerie_trends`
checkout. Set `LINGERIE_TRENDS_ROOT` to the receiver checkout path when it is
elsewhere.

```bash
uv run --offline --with playwright --with pillow python tests/headed_takeover_browser.py -v
```

Prima Donna and I.D. Sarrieri have a site-specific
[owner-browser smoke and discovery recipe](sites/pd-sarrieri.md).
