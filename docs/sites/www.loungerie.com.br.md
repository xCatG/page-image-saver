# Loungerie Brazil

Import `loungerie-queue.json` under **Catalog capture → Discovery exports or listing seeds**, then use **Take over**. The queue uses one canonical Brazilian `/<slug>/p` URL per colourway. Keep the default 9–12 second pacing. The take-over pauses on challenge pages and HTTP 403 or 429.

FastStore's `__NEXT_DATA__` provides the URL-bound product group, default size SKU, commercial colour and BRL offer. The resolver reads only the default SKU's `data.product.image` array and keeps the evidenced original-form image URLs. Where the documented numeric filename and product reference patterns are present, the codes must agree on style and colour.

The saved Sutiã Balconet Underwire Renda True Love Branco probe has SKU 158935, product group 21813 and a BRL 178.51 offer. The correct gallery consists of six views under `10100019_001_1..6`. The owner's generic capture also contained four cross-sell images and a duplicate. The exact gallery is covered by the offline browser fixture.

Run from the extension worktree with the saved sitemap.

```bash
node scripts/build-vtex-br-queue.js www.loungerie.com.br \
  /path/to/queues /path/to/03-product-0.body
```

The source sitemap in the `lingerie_trends` repository is under `.agent-handoff/loungerie-scout/evidence/`. Import only the queue JSON. The review, exclusion and count files record the disposition of the other sitemap entries. In these slugs, `calcinha biquíni` and `calcinha fio biquíni` describe underwear cuts. Lingerie-style sleepwear includes camisolas and camisola-and-robe sets. Pajamas, shortdoll sets, standalone robes, plain sleep shirts and tees are excluded.
