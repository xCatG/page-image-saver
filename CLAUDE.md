# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build Commands

- `npm test` runs the Node.js tests.
- `npm run package` creates `dist/page-image-saver.zip`. Its explicit file list
  in `package.json` includes the manifest, runtime scripts, settings page, PNG
  icons, and site configs. Add new runtime modules to that list.

## Extension Loading/Testing

1. Navigate to `chrome://extensions/`, enable Developer mode
2. Click "Load unpacked" and select the extension directory
3. Test image discovery with the toolbar button or Alt+Shift+P.

No build step is required — the extension runs directly from source files.

## Architecture Overview

This is a **Chrome Manifest V3 extension** with no bundler or build pipeline. All JS runs directly in the browser.

### Component Roles

| File | Context | Role |
|------|---------|------|
| `background.js` | Module service worker | Storage and capture orchestration, take-over, context menus, keyboard shortcuts, and webRequest monitoring |
| `extension_helpers.js` | Worker, content scripts, and options page | Shared capture, gallery, and settings helpers, including receiver field validation |
| `receiver_transport.js` | Worker import | Receiver connection probe, verification, and capture publication |
| `takeover_runner.js` | Worker import | Catalog take-over state machine |
| `content_script.js` | HTTP and HTTPS pages | Image discovery and selection, screenshot UI, and catalog capture panel |
| `screenshot.js` | HTTP and HTTPS pages | Full-page screenshot capture by stitching viewport images on a canvas |
| `settings.js` + `settings.html` | Extension options page | Downloads, local receiver, and S3/R2 settings |

### Message Flow

```
User action (click/keyboard)
  → background.js (handles chrome.commands / contextMenus)
    → content_script.js via chrome.tabs.sendMessage (action: 'findImages')
      → user selects images
        → content_script.js sends chrome.runtime.sendMessage (action: 'saveImages')
          → background.js uploads to S3/R2
            → provisional sendResponse() immediately (keeps channel open)
            → sends uploadComplete / uploadProgress messages back to tab
```

Key message actions handled in `background.js`:
- `saveImages` — save selected images to the configured destination
- `captureVisibleTab` / `processScreenshot` — screenshot pipeline
- `captureProductLocal` — publish a product capture to the receiver or export it to Downloads
- `testReceiverConnection` — probe the receiver using the values currently in the settings form

### Dynamic Image Discovery

`background.js` uses `chrome.webRequest.onCompleted` to detect images loaded after initial page render and forwards them to the content script via `dynamicImageLoaded` messages. The content script uses a `MutationObserver` as an additional discovery channel.

Deduplication: `discoveredUrls` (Set) prevents duplicate discovery; `alreadyUploadedUrls` (Set) prevents re-uploading across paginated pages within a session.

### Storage

The worker handles S3/R2 uploads and local product capture. Chrome extension
storage syncs preferences under `imageUploaderSettings`. The worker stores
credentials in `chrome.storage.local` under `imageUploaderCredentials`.
Cloud uploads use `cloud_upload.mjs` and the packaged aws4fetch signer. Domain size filters and ignored image
URLs sync under `domainSizeFilters` and `ignoredImageUrls`. Take-over state and
failure records live in `chrome.storage.local`.

### Backend Examples

`backend-examples/` contains reference implementations for server-side upload proxies (Cloudflare Worker + R2, AWS Lambda + S3 presigned URLs) — these are not part of the extension itself.

## Key Conventions

- Background script must `return true` from `onMessage` listeners that respond asynchronously
- Two-phase upload response: send provisional `sendResponse()` immediately, then send a separate `uploadComplete` message when done (MV3 service workers time out message channels)
- CORS fallback order for image loading: no `crossOrigin` attr → `crossOrigin="anonymous"` → no attr as last resort
- Tracking pixel filtering happens in both `background.js` (`isTrackingPixel()`) and `content_script.js` (`shouldSkipImage()`)
