# Agent Notes (page-image-saver)

Chrome MV3 extension, no build step. Architecture and loading: `CLAUDE.md`. Tests: `npm test`.
The manifest public key fixes the unpacked ID; the private packing key is stored only at `~/.config/page-image-saver/extension-key.pem` (mode 600), is not needed for unpacked loading, and must never be committed.
It feeds the local `lingerie_trends` catalog archive (~/src/lingerie_trends); see that repo's AGENTS.md.

For the headed Linux runner, see [the take-over recipe](docs/headed-takeover.md).
Run its browser tests from a graphical session with cached Chromium and a sibling
`lingerie_trends` checkout. Set `LINGERIE_TRENDS_ROOT` to the receiver checkout when
using a worktree elsewhere. The tests use the real receiver on loopback.
`uv run --offline --with playwright --with pillow python tests/headed_takeover_browser.py -v`

See [the hardening handoff](docs/hardening-handoff.md) for the complete browser suite and credential migration checks.
Set `PYTHONPATH` to the same checkout as `LINGERIE_TRENDS_ROOT` for the Bravissimo export validator.

## Catalog collection: settled policy

This is a single-user, personal research tool. Saving public product pages and product images from
lingerie brand sites, by hand or with catalog capture and take-over, is the owner's decision and is
settled. Don't re-open it, add clearance or authorization gates, or pause to ask whether a brand may
be collected.

The technical boundaries are fixed and are the only ones:

- Runs only in the owner's own browser session, at a steady pace (take-over defaults to about 10 s
  between page loads), and stays on the site's own hosts and CDNs.
- Owner-approved headed Linux Playwright on the owner's machine is also allowed for take-over runs, under the same pacing and technical boundaries.
- Triggering the page's normal UI is fine: scrolling, lazy-load, hover, clicking color swatches.
- No solving or bypassing bot challenges or CAPTCHAs, no stealth or fingerprint spoofing, no IP or
  identity rotation, no pushing through 403/429, no chrome.debugger input injection.
- On a challenge, 403 or 429, pause the run and notify. Don't switch access methods.

## How to work here

- Fix mechanical problems inside the task and keep going: a wrong path, a failing test you caused,
  a selector typo.
- Stop and report only for: changes to scope or capture formats consumed by lingerie_trends,
  anything that needs the owner's Windows Chrome, or a real decision.
- Keep it lean. Prefer the small version over new infrastructure, and don't fix review findings
  outside the task's scope. Note them for a follow-up instead.
- Don't push or open PRs unless asked. Commit on a feature branch in a worktree.

## Ewa Michalak listing discovery

The four supported English category seeds use validated IdoSell grid and
`counter` pager evidence. Run `python tests/ewa_listing_browser.py -v` with
cached Playwright Chromium for the offline listing fixtures. See the
[Ewa Michalak recipe](docs/sites/www.ewa-michalak.pl.md).

## Brazilian VTEX queues

HOPE and Loungerie use fixed, colour-specific `/<slug>/p` queues built with
`node scripts/build-vtex-br-queue.js` from saved product sitemaps. See the
[HOPE](docs/sites/www.hopeoficial.com.br.md) and [Loungerie](docs/sites/www.loungerie.com.br.md)
recipes. Use `python tests/vtex_br_browser.py -v` with Playwright Chromium for
the offline saved-page checks.

## Prima Donna and I.D. Sarrieri owner-browser capture

Both US lingerie listings use cumulative load-more paging. Completion requires
consecutive loaded grids, prior URL containment and independent terminal
control evidence. Prima Donna also reconciles query batches and grid counts
with its initial Algolia state. The saved p20 grid is partial (622/694).
Prima Donna December PDPs use a canonical color-specific ID, ProductGroup
JSON-LD and the primary gallery. Sarrieri uses the primary Shopify product
object with validated USD price and one color per product. Native MP4s are
captured with evidence; unresolved Brightcove instances are video gaps.
Run `python tests/pd_sarrieri_browser.py -v` with cached Playwright Chromium.
See [site smoke recipe](docs/sites/pd-sarrieri.md).

- Cumulative listing denials are stored independently of runner saves and
  checked before any subsequent click, navigation or completion. Prima Donna
  listing API monitoring is restricted to its saved Algolia DSN host.
