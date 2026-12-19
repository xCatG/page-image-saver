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
   cards on the first page and 622 on page 20. The URL parameter is
   `prod_pd-us_en-us[page]`. Discovery strips merchandising tracking queries;
   a product route alias may be accepted only when the full colour-specific
   ID agrees with the canonical PDP, which becomes the capture identity.
3. Export the discovery JSON. Import it as a capture queue, start take-over,
   and export the capture run report when finished.

The December ProductGroup JSON-LD gives the selected variant's product ID,
colour and USD price, and untransformed images. The rendered primary
ProductImagesContainer provides additional evidenced image URLs. Contentful
presentation parameters are removed from rendered images. Brightcove posters
and recommendations are excluded from the image gallery.

## I.D. Sarrieri

1. Open Royal Jewel Balconette Bra in Cream Gold, Villa d'Este Balconette Bra
   in Baby Blue, and Feathers of Swan Brazilian Brief in Cream using the
   owner browser. Import a three-product queue and start take-over using
   separate colour URL identity. Check native videos on the first two, images
   on all three, USD prices and exact colours.
2. Open `https://sarrieri.com/en-us/collections/lingerie` at page one.
   Preview discovery, then Discover. The two cumulative owner saves were
   actually page 4 (144 cards) and page 8 (285 cards). The next URL increments
   `page`. The collection scope is US lingerie.
3. Export discovery JSON, import as a capture queue, start take-over and
   export the resulting run. The primary Shopify product object's image media
   provides original CDN URLs, while its own native video objects supply MP4s.
   Each of the eight saved products has one Color value across its size variants.

## Discovery completion and video export

The discovery end check requires consecutive successfully inspected pages
starting at page one and a final inspected page that adds zero new product URLs.
The export records the new and cumulative unique-product counts along with the
URL and page number for each page. It establishes observed URL saturation of
this listing navigation sequence. There is no displayed total to reconcile.

For video-enabled sites, capture reports list each product's `videos` and
`videoGaps`, and `accounting.videosCaptured` and `accounting.videoGaps` give
totals. Native Shopify media select the highest MP4 height at or below 1080p
(width breaks ties), from the primary product object. Playlists and embeds are
excluded. Video bytes are validated and hashed before publication. A failed
video preserves the images and yields a gap; a denied request pauses the host.
A run with video gaps finishes with gaps, with its image captures verified.
The receiver completion stores `evidence.videos` and `evidence.video_gaps`.
