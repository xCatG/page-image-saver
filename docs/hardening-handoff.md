# Extension hardening handoff

Start from the five commits on `harden/stack` in order. The individual worker branches share a base and have dependencies. In particular, retries need the current settings reader, and screenshot results use the shared cloud success response.

The commits cover device-local settings, capture ownership, cloud writes and retries, sidebar selection, then receiver extraction and integration fixes. Use the complete stack for browser checks.

## Upgrade checks

1. Load the unpacked extension in a test profile. Open Settings and confirm the destination and local folder. Preferences sync across Chrome profiles. Cloud keys and the receiver token are device-local. The first upgrade copies available legacy credentials into local storage and removes them from sync. Profiles that receive the cleaned preferences first need their own credentials entered again. Changing the receiver URL also requires checking the token.
2. Use the sidebar to deselect an image, trigger discovery, and verify the selection still matches the displayed URLs. Switch tabs during a screenshot and confirm the operation stops.
3. Verify the receiver using the isolated tests below. Pause or stop prevents new publication after the ownership check fails. A request already accepted by the receiver cannot be recalled.

## Local checks

Run from the repository root with the receiver checkout available.

```sh
npm test
export LINGERIE_TRENDS_ROOT="$HOME/src/lingerie_trends"
export PYTHONPATH="$LINGERIE_TRENDS_ROOT"
for test in tests/*browser.py; do
  uv run --offline --with playwright --with pillow python "$test" -v || exit 1
done
npm run package
unzip -tq dist/page-image-saver.zip
```

Use a graphical session for headed tests. Packaging replaces the previous zip. Verify the zip includes the worker modules, the vendored aws4fetch signer and its license. The signer is pinned to aws4fetch 1.0.20. The bundled html2canvas file remains in the checkout for now and is excluded from injection and packaging.

Chrome local storage is shared with this extension’s content scripts. Device-local storage prevents credential sync. It does not isolate those credentials from the extension itself. The legacy migration checks for concurrent updates before it clears the synced keys. Chrome does not make those two operations atomic.

Cloud tests use fixture credentials and mocked requests. They do not verify live bucket permissions, public URL availability, or delivery to a real destination. No deployment or capture format change is part of this work.
