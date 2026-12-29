# Page Image Saver

A Chrome extension to find and save images from web pages to your S3 or R2 storage, and capture full-page screenshots with custom DPI.

## Features

- Find all images on the current web page, including background images
- Select which images to save
- Upload to AWS S3 or Cloudflare R2
- Capture full-page screenshots with customizable settings:
  - Adjustable DPI (up to 288 DPI for high-resolution images)
  - Custom page width
  - PNG or JPEG format options
  - Full page or visible area only
- User-friendly settings UI for configuring storage credentials
- Preserve original filenames when possible
- Keyboard shortcuts:
  - Alt+Shift+P to find images (Alt+Shift+I is reserved by Chrome on Windows; set or change keys at chrome://extensions/shortcuts)
  - Alt+Shift+S to take a screenshot

## Installation

1. Clone or download this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable "Developer mode" in the top right
4. Click "Load unpacked" and select the extension directory
5. The extension icon should appear in your toolbar

The extension runs directly from source. To distribute it, run
`npm run package` and unzip `dist/page-image-saver.zip` before loading it
as an unpacked extension.

### Local product/color capture for lingerie_trends

On a product page, press Alt+Shift+P or click the toolbar button. Select product images, choose **Capture Product Locally**, set the color identity policy and scope, then capture. Use **Color on this URL** for in-place swatches or **Each color has its own URL** only when the site really uses separate URLs. You may choose site product selectors when a packaged `site_config/<domain>.json` exists; otherwise select images by checkbox. In-place swatch changes wait for both the color and gallery to update, in either order. If no page or panel color is available, a stable gallery provides an unresolved color identity for the import to fill in. If you intentionally change only the checked images for the *same* color, check the one-capture **I changed only the image selection, not the product/color** confirmation; it resets immediately and never applies to automatic capture. Reopen the panel after a swatch change when using selected checkboxes. The optional site auto-capture toggle waits briefly for asynchronously rendered product galleries on pages you visit, records/notifies a recognized-product timeout, and never navigates the catalog.

Local product capture never uses S3/R2 settings. With a configured local receiver, it saves the bundle there; run `lt.py capture-index` in the Python worktree to add verified captures to the viewer. See [receiver setup and indexing](../catalog-manual-capture/docs/catalog-capture-receiver.md). Without a receiver, or when its transport is unavailable, the action exports to Chrome's local `Downloads/PageImageSaver/` folder; run `lt.py capture-import` to verify those files and add them to the viewer. The `complete.json` is written after the page HTML, JSON-LD, and image exports finish, but Chrome's download completion event is not a disk-integrity check. See [manual capture and offline import](../catalog-manual-capture/docs/catalog-manual-capture.md) for the Downloads workflow.

## Setting Up Your Storage

The extension includes a Settings page where you can configure your storage credentials:

1. Click on the extension icon in your toolbar
2. Right-click and select "Settings" from the context menu (or go to Chrome's extension settings and click "Options")
3. Configure your preferred storage option:

Chrome syncs preferences. Enter cloud keys and the receiver token on each device.
On upgrade, the first profile with legacy credentials copies them locally and clears
them from Sync. Other profiles may prompt for credentials again. See the
[upgrade and verification notes](docs/hardening-handoff.md).

### AWS S3 Configuration

- **AWS Region**: The region where your S3 bucket is located (e.g., `us-east-1`)
- **S3 Bucket Name**: The name of your S3 bucket
- **Folder Path**: Optional subfolder within your bucket (e.g., `web-images/`)
- **Access Key ID**: Your AWS IAM user access key
- **Secret Access Key**: Your AWS IAM user secret key
- **Make Uploaded Files Public**: Toggle this on if you want direct access to uploaded files

### Cloudflare R2 Configuration

- **Cloudflare Account ID**: Your Cloudflare account identifier
- **R2 Bucket Name**: The name of your R2 bucket
- **Folder Path**: Optional subfolder within your bucket
- **Access Key ID**: Your R2 API token key
- **Secret Access Key**: Your R2 API token secret
- **Make Uploaded Files Public**: Toggle this on if you're using a public bucket

### General Settings

- **Preserve Original Filenames**: Attempt to keep original filenames when possible
- **Add Page Metadata**: Include source URL and other metadata with uploads
- **Maximum Concurrent Uploads**: Control how many files upload at once

### lingerie_trends Gold Capture (local only)

In **Local Download Settings**, first set **Base Folder Name** to the folder you want inside Chrome's Downloads directory, then click **Use lingerie_trends Gold Capture**. The preset is saved immediately and:

- saves each selected image locally;
- writes a same-basename JSON sidecar containing `sourceUrl`, `url`, dimensions, content type, size, and capture time;
- groups evidence under `<base-folder>/<source-domain>/` by default; and
- clears S3/R2 destinations and credentials and disables public uploads.

The base folder is not a system path: Chrome's Downloads API resolves it relative to the configured Downloads directory. For example, a base folder of `PageImageSaver` produces `Downloads/PageImageSaver/www.example.com/image.jpg` and the matching `image.json`.
If a site already has a custom folder name in the sidebar, the preset keeps that name. Point `--input-root` to the folder Chrome actually used.

From the `lingerie_trends` repository, hand that domain folder to the gold ingester:

```bash
python3 scripts/ingest_page_image_saver_gold.py \
  --domain www.example.com \
  --input-root /path/to/Downloads/PageImageSaver/www.example.com \
  --output /path/to/gold-run
```

Gold selection remains manual. This preset does not install or invoke `lingerie_trends`, configure cloud storage, upload publicly, or manage storage credentials.

## Usage

### Finding and Saving Images

1. Navigate to any web page
2. Click the extension icon or press Alt+Shift+P
3. A sidebar will appear showing all images found on the page
4. Select the images you want to save
5. Click "Save Selected"

### Saving X videos

Open an X post and press Alt+Shift+P. The highest-bitrate direct MP4 matched to
each player appears above images. If needed, start playback with the pane open.
Select the MP4 and click **Save Selected**. Reload open X tabs after updating
the extension so it can see the post response as the page loads.

The extension reads video URLs from X's own page responses and detects direct
MP4 requests to video.twimg.com. It does not assemble HLS fragments. A row
labeled **HLS playlist only** saves a playlist, not an offline video.

### Taking Screenshots

1. Navigate to any web page
2. Click the extension icon, then click "Take Screenshot" or press Alt+Shift+S
3. Configure the screenshot options:
   - DPI Scaling: Choose from normal (96 DPI) to ultra high (288 DPI)
   - Page Width: Optionally specify a custom width in pixels
   - Image Format: Choose PNG (lossless) or JPEG (smaller file size)
   - Quality: For JPEG format, adjust the compression quality
   - Full Page: Toggle to capture the entire page or just the visible area
4. Click "Capture Screenshot"
5. The screenshot will be processed and uploaded to your configured storage

Full-page capture uses the page height measured when you start. Tall pages save as numbered JPEGs with a shared UTC timestamp, each up to 16,384 pixels high. Wider images may split sooner to keep each part within 67,108,864 pixels. Keep the tab active until capture finishes. If a save fails, previously saved parts remain available.

## AWS IAM Permissions

If you're using AWS S3, your IAM user or role needs these permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:PutObjectAcl"
      ],
      "Resource": "arn:aws:s3:::your-bucket-name/*"
    }
  ]
}
```

## Cloudflare R2 Setup

For Cloudflare R2:

1. Create an R2 bucket in your Cloudflare account
2. Create an R2 API token with write permissions for your bucket
3. If you want public access, you'll need to set up a Worker or custom domain to serve the files

## Security Notes

- Chrome extension storage holds the values you enter in Settings, including credentials
- Make sure your bucket policies and permissions are properly configured
- Consider using dedicated API keys with minimal permissions for this extension

## Testing

Run the Node.js suite with `npm test`.

Included in this repository is a `test-page.html` file that contains various types of images for testing the extension. To use it:

1. Open the file in your browser (File > Open or drag it into Chrome)
2. Click the extension icon or use the Alt+Shift+P shortcut
3. Verify that the extension correctly finds and displays both regular images and CSS background images
4. Test the selection, upload, and screenshot functionality

## Troubleshooting

- **Connection test fails**: Check your credentials and bucket names
- **Images not uploading**: Verify your IAM permissions or R2 token permissions
- **Screenshot not capturing full page**: Some websites with complex layouts or lazy loading might not capture correctly

## License

MIT

### Lise Charmel alias retry (1.0.12)

Discovery preserves saved listing links and deduplicates Magento category aliases by product id. A direct product link is preferred only when the listing actually contains it for that id; no `.html` URL is synthesized. Category suffixes remain intact. Capture binding stays strict: unexpected redirects or canonical rewrites pause with a URL mismatch instead of capturing another identity. Use the owner browser only; no Linux site requests. After updating/reloading 1.0.12, import the owner retry discovery file and capture its 62 products. If a URL mismatch pauses the run, save that PDP for offline diagnosis rather than weakening binding.

### PrimaDonna and Marie Jo (1.0.13)

US-English owner-browser PDP capture is prepared for `www.primadonna.com` and `www.mariejo.com`. Import a saved fixed discovery queue, or preview a product page. Colours have separate `/en-us/p/` URLs; Next.js product data supplies the exact identity, USD facts and original gallery. Stale SPA colour data, non-US identity and unknown media hosts fail closed. Swim/nightwear/accessories stay under scope review/exclusion. Listing discovery is disabled pending saved pagination/total evidence. No Linux/automated site requests. See the companion lingerie_trends `docs/vandevelde-page-image-saver.md` runbook and the owner’s three-product smoke queues.

### Shirohato Japan (1.0.15)

1.0.15 fixes the owner-probed readiness timeout: numbered current-product
`ProductSubImages/0/<id>_sub<digits>_LL.jpg` originals now join the existing
`ProductImages` gallery. The stricter product/origin/original checks remain, and
timeouts retain their rejection condition. See the [confirmed diagnosis and tests](evidence/shirohato-smoke-diagnosis.md).
The [read-only probe](evidence/owner-probe.js) remains available for future diagnosis.

`www.wakudoki.ne.jp` is the retailer source; carried brands (including HIMICO,
Wing, Salute, Wacoal and Triumph) remain in the captured Product JSON-LD. The
packaged config binds facts to the canonical JP PDP and requires JPY pricing.

Each PDP holds a **gallery of all offered colors**. Capture uses one URL identity
and unknown selected color; `separate-url` selects the existing queue/import
policy, not a claim that Shirohato colors have separate URLs. There are no color
or size clicks. Product evidence also records the gallery's color labels and the
specification table's offered size text; these do not establish stock by size.
Original main-slider `_LL.jpg` URLs are kept verbatim. Foreign images, thumbnails,
missing originals and mismatched product identities stop capture.

Discover from the owner's JP bra/category/brand listing. The config reads the
visible `件` total, removes only the evidenced numeric `?bid=` brand-navigation
query from discovered PDP links so they bind to their queryless canonicals, and follows the site's `pno` next link; completion requires the
unique discovered URL count to equal the same displayed total on every page.
The five saved pages establish pagination, not an exhaustive live catalog.
Non-lingerie Japanese product evidence is excluded, and categories not evidenced
by the saved pages remain review. See [fixture provenance](tests/fixtures/shirohato-README.md)
for the offline audit and limitations. No Linux retailer or CDN fetch is needed.

### Listing seed files (1.0.16)

To discover several categories in one run, use **Catalog capture → Discovery
exports or listing seeds** to import one file like:

```json
{"format":"page-image-saver-listing-seeds/v1","schema_version":1,"site":"www.wakudoki.ne.jp","seeds":["https://www.wakudoki.ne.jp/c/000010001/?dpt=pro&udns=1","https://www.wakudoki.ne.jp/c/000010003/?dpt=pro&udns=1"]}
```

Import prepares a preview without navigating. Click **Take over** to discover
all seeds in order; each seed's pagination and totals are checked separately.
Products are deduplicated across categories. A missing end check stops the run
before the next category; challenge/403/429 pauses it. Export that run for
inspection rather than retrying a denied host. The seed list, input hash and
per-page seed are retained in discovery exports. Existing single-listing and
product discovery imports still work.

When discovery reports **complete**, click **Export run JSON**, then **Reuse
current discovery → Take over** to capture its fixed product queue with existing
receiver verification and scope rules. Do not interpret an incomplete discovery
as a full catalog. No final product count is promised by a seed file; it is
established by the checked live listings. Unknown product categories remain review.

### Wacoal Japan owner-browser capture

`store.wacoal.jp` uses canonical `/disp/01_STYLE.html` or sale `/disp/02_STYLE.html` URL identity and a mixed-colour
gallery. Keep the carried Japanese brand verbatim; JPY and ja-JP stay distinct
from Wacoal US. Capture actual own-style zoom links, with CHIP swatches and JYO
promotional infographics excluded. Product evidence retains the observed Salute
group (otherwise null); image filenames retain colour and shot codes. Listings
read the saved `start=` pagination target without executing inline JavaScript.
No colour/filter expansion. Pause on challenges, 403 or 429. Owner smoke is still
required; Chrome Complete fixtures retain rewritten local paths and do not prove
remote URLs for every image. Runtime never reconstructs those URLs.

### Headed take-over and new storefronts (1.0.28)

`scripts/headed_takeover.py` runs the take-over in headed Linux Playwright on the owner's machine, with extension pacing and the same pause rules ([recipe](docs/headed-takeover.md)). New per-site configs, each with notes on scope, gallery and colour rules:

- UK: [Pour Moi](docs/sites/www.pourmoiclothing.com.md), [Panache group](docs/sites/us.panache-lingerie.com.md)
- Poland: [Ewa Michalak](docs/sites/www.ewa-michalak.pl.md), [GAIA](docs/sites/www.gaia.com.pl.md), [Gorsenia](docs/sites/sklep.gorsenia.pl.md)
- Brazil: [HOPE](docs/sites/www.hopeoficial.com.br.md), [Loungerie](docs/sites/www.loungerie.com.br.md)

Sleepwear is limited to lingerie styles (babydolls, chemises, slips, nightgowns, peignoir sets); pajamas, robes and swim are excluded.
