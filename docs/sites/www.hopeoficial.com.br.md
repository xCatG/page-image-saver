# HOPE Brazil

Import `hope-queue.json` under **Catalog capture → Discovery exports or listing seeds**, then use **Take over**. Keep the default 9–12 second pacing. The queue uses one canonical Brazilian `/<slug>/p` URL per colourway and does not traverse sizes. The take-over pauses on challenge pages and HTTP 403 or 429. The saved PDP contains passive reCAPTCHA account badges. The detector recognizes the badge's presentation iframe inside the account badge markup while continuing to detect interactive markers and other challenge frames.

VTEX's embedded `__STATE__` binds the product ID and commercial colour to the visited slug. The matching Product JSON-LD establishes the default SKU and BRL price. The corresponding VTEX SKU provides the exact gallery asset IDs. The config uses the largest matching rendition shown in the gallery's `srcset`, with original-form URLs from that same SKU available when a rendition is absent.

The owner probe for Sutiã Amamentação Em Microfibra Bege Ballet shows BRL 198.90 and four gallery asset IDs. The fifth saved item repeats one ID with a version query. The owner and scout HTML both show `1200-auto` as the largest explicit size token, plus original-form JPEG URLs whose dimensions are unverified.

Run from the extension worktree with both saved sitemaps in numeric order.

```bash
node scripts/build-vtex-br-queue.js www.hopeoficial.com.br \
  /path/to/queues /path/to/03-product-0.body /path/to/04-product-1.body
```

The source sitemaps in the `lingerie_trends` repository are under `.agent-handoff/hope-scout/evidence/`. Import only the queue JSON. The review, exclusion and count files record the disposition of the other sitemap entries. Queue scope comes from slug evidence. Camisolas, babydolls and other lingerie-style sleepwear are included. Pajamas, shortdoll sets, standalone robes, plain sleep shirts and tees, accessories, sportswear, resort clothing and swimwear are excluded.
