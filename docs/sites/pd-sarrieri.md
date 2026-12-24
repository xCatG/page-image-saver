# Prima Donna and I.D. Sarrieri US owner-browser capture

Use the owner Chrome session and Page Image Saver 1.0.29 or later, after the
receiver supports MP4 evidence. Both sites are US/USD and have separate
colour-specific product URLs. Stop on a challenge or 403/429.

For a fixed smoke queue, create a JSON file in the existing
`page-image-saver-discovery/v1` format with the site hostname, one listing
entry and three product URLs. Use this shape (fill in the exact URLs):

```json
{"schema_version":1,"format":"page-image-saver-discovery/v1","mode":"discovery",
 "site":"sarrieri.com","listings":[{"url":"https://sarrieri.com/en-us/collections/lingerie",
 "final_url":"https://sarrieri.com/en-us/collections/lingerie","products":[
 {"url":"https://sarrieri.com/en-us/products/royal-jewel-balconette-bra-in-cream-gold"},
 {"url":"https://sarrieri.com/en-us/products/villa-deste-balconette-bra-in-baby-blue"},
 {"url":"https://sarrieri.com/en-us/products/feathers-of-swan-brazilian-brief-in-cream"}]}]}
```

## Prima Donna

1. Open the saved Deauville and First Night product pages and the earlier saved San Angel full cup bra in Water Blue
   (or one more product from the US lingerie listing) in the owner browser. Import a fixed three-URL
   discovery queue and run take-over;
   use **Each color has its own URL**. Verify canonical product URL, colour,
   USD price, and primary full-size images. First Night is expected to record
   a Brightcove gap for video ID 6274739943001, with poster evidence.
2. Open `https://www.primadonna.com/en-us/lingerie` at page one and use
   **Preview discovery**, then **Discover**. The owner saves show 36 distinct
   cards on the first page and 622 on page 20. The latter is incomplete against
   the embedded initial Algolia state (694 hits in 20 batches, 18 distinct
   batches rendered). The URL parameter is
   `prod_pd-us_en-us[page]`. Discovery strips merchandising tracking queries;
   a product route alias may be accepted only when the full colour-specific
   ID agrees with the canonical PDP, which becomes the capture identity.
3. Export the discovery JSON. Import it as a capture queue, start take-over,
   and export the capture run report when finished.

The December ProductGroup JSON-LD gives the selected variant's product ID,
colour and USD price, and untransformed images. The selected swatch, style
colour, canonical metadata and rendered primary ProductImagesContainer must
agree. A group image or canonical hero explicitly attributed to a different
colour variant is rejected unless the selected variant independently lists
the same image. When the gallery shows the Open Graph hero, the extension
captures original group images plus the bound hero. Additional unbound
rendered image URLs are recorded in the product
evidence's `microdata.unbound_rendered_images`; they are excluded from capture.
For comparison only, the extension ignores Contentful presentation parameters
and, since 1.0.34, `fit`, `fm`, `q` and all `w` values on
`media.lingeriestyling.com/eservices/` images. The host, full path and remaining
parameters must match. Downloads keep the original URLs. Brightcove posters
and recommendations are excluded from the image gallery.

Starting with 1.0.35, a gallery showing only coordinated-set photos can omit
the Open Graph hero. The selected variant must list both the hero and the
first rendered photo, which must be unique to that variant. At least three
distinct gallery photos must appear, all in the group. Alternate image
sources must resolve to the same rendered photos. Only those photos are
captured, using original group URLs in group order. For Deauville 0161817FDP
the reported gallery showed group photos 4, 6 and 5. With unchanged evidence,
expect photos 4, 5 and 6 and no download of the missing hero.

When a Prima Donna run reports a gallery mismatch, save the run JSON before
reloading the extension. Starting with 1.0.33, the failed product's `reason`
includes `hero_present` (1 if the Open Graph image appears anywhere in the
rendered gallery, 0 if absent), `matches` (distinct rendered images also in
ProductGroup), `required` (the smaller of two and the number of distinct group
images), and `rendered` (distinct gallery images checked). The `img` suffix
denotes an image count. Both checks can fail on the same page. Earlier reports
combine the two failures and cannot distinguish them retrospectively.

## I.D. Sarrieri

1. Open Royal Jewel Balconette Bra in Cream Gold, Villa d'Este Balconette Bra
   in Baby Blue, and Feathers of Swan Brazilian Brief in Cream using the
   owner browser. Import a three-product queue and start take-over using
   separate colour URL identity. Check native videos on the first two, images
   on all three, USD prices and exact colours.
2. Open `https://sarrieri.com/en-us/collections/lingerie` at page one.
   Preview discovery, then Discover. The two cumulative owner saves were
   actually page 4 (144 cards) and page 8 (285 cards). The next URL increments
   `page`. Discovery clicks the previously inspected load-more control in
   the same bound owner-browser tab, verifies the new URL and accumulated
   grid, and stops if either is ambiguous. The collection scope is US lingerie.
3. Export discovery JSON, import as a capture queue, start take-over and
   export the resulting run. The primary Shopify product object's image media
   provides original CDN URLs, while its own native video objects supply MP4s.
   Each of the eight saved products has one Color value across its size variants.

## Discovery completion and video export

The owned listing tab is monitored from before initial navigation until the
run ends, including between UI clicks. Storefront and evidenced Algolia
403/429 responses, explicit challenge response headers/URLs, unexpected HTML
from the listing API and recognized listing DOM challenges persist a denial
for the run across worker restarts. A fresh click or navigation checks that
record before proceeding.

Page Image Saver 1.0.31 corrects false listing-denial reports from ordinary
Prima Donna background script and plain-text XHR responses. HTTP 403/429,
explicit challenge evidence and previously recorded denials still stop the
run. Offline fixtures cover these responses. Live listing completion remains
unverified because the December 23 product-page pilot paused on HTTP 403.

Discovery requires consecutive successfully inspected pages beginning at page
one, prior URL containment, valid page-local grid/control evidence and an
explicit terminal marker. Prima Donna reconciles complete query-ID batches
and expected grid counts to the saved initial Algolia result. Sarrieri checks
the load-more button's next-page URL, pager and 36-card batch counts, including
an independently hidden terminal control. A repeated or partial grid without
the independent terminal evidence is reported as incomplete. The export
records observed new and cumulative URL counts and the page evidence.


For video-enabled sites, capture reports list each product's `videos` and
`videoGaps`, and `accounting.videosCaptured` and `accounting.videoGaps` give
totals. Native Shopify media select the highest MP4 height at or below 1080p
(width breaks ties), from the primary product object. Playlists and embeds are
excluded. Video bytes must carry an MP4 brand table, nonempty media data, a video track
and actual dimensions consistent with the chosen rendition before hashing.
Both the display track and visual sample-entry container dimensions must agree
with the stated rendition and fit within 1920×1080. Validation checks container
metadata and box structure; it does not decode the encoded samples. Credentialed
MP4 acquisition uses the existing extension service-worker fetch context, as
for image acquisition, with the coordinator-approved native URL allowlist
checked at the fetch boundary and redirects refused. A denied request pauses the host even if receiver completion or
Downloads publication fails; acquired evidence remains unverified if completion
cannot be published. Legacy image-only receiver records have unknown video
coverage in the run's `accounting.videoCoverageUnknown`; existing records
remain write-once. A run with video gaps or unknown coverage finishes with gaps.
The receiver completion stores `evidence.videos` and `evidence.video_gaps`.
