const {mkdirSync, readFileSync, writeFileSync} = require('node:fs');
const {basename, join} = require('node:path');
const {createHash} = require('node:crypto');
const {vtexBrScope} = require('../extension_helpers');

const [domain, output, ...sources] = process.argv.slice(2);
if (!['www.hopeoficial.com.br', 'www.loungerie.com.br'].includes(domain) || !output || !sources.length)
  throw new Error('Usage: node scripts/build-vtex-br-queue.js DOMAIN OUTPUT_DIR SAVED_PRODUCT_SITEMAP [...]');

const origin = `https://${domain}`;
const seen = new Set();
const review = [];
const excluded = [];
const counts = {include: {}, review: {}, exclude: {}};
const sourceEvidence = [];
const listings = sources.map((file, index) => {
  const body = readFileSync(file, 'utf8');
  const entries = [...body.matchAll(/<url>\s*<loc>([^<]+)<\/loc>[\s\S]*?<\/url>/g)];
  if (!/<urlset\b/.test(body) || !entries.length || entries.length !== (body.match(/<loc>/g) || []).length)
    throw new Error(`Invalid product sitemap: ${basename(file)}`);
  const sitemapUrl = `${origin}/sitemap/product-${index}.xml`;
  sourceEvidence.push({file: basename(file), url: sitemapUrl, entries: entries.length,
    sha256: createHash('sha256').update(body).digest('hex')});
  const products = [];
  for (const [, url] of entries) {
    const parsed = new URL(url);
    const slug = decodeURIComponent(parsed.pathname).match(/^\/([a-z0-9|\u00a0-]+)\/p$/)?.[1];
    if (!slug || parsed.origin !== origin || parsed.username || parsed.password || parsed.search ||
        parsed.hash || seen.has(parsed.href))
      throw new Error(`Invalid or duplicate product URL in ${basename(file)}: ${url}`);
    seen.add(parsed.href);
    const scope = vtexBrScope({name: slug});
    const {decision, category} = scope.decision !== 'exclude' && !/^[a-z0-9-]+$/.test(slug)
      ? {decision: 'review', category: 'nonstandard PDP slug'} : scope;
    counts[decision][category] = (counts[decision][category] || 0) + 1;
    if (decision === 'include') products.push({url});
    else (decision === 'review' ? review : excluded).push({url, category});
  }
  return {url: sitemapUrl, final_url: sitemapUrl, products};
});

const prefix = domain === 'www.hopeoficial.com.br' ? 'hope' : 'loungerie';
const summary = {site: domain, source_sitemaps: sourceEvidence, total: seen.size, counts,
  included: listings.reduce((total, listing) => total + listing.products.length, 0),
  review: review.length, excluded: excluded.length};
mkdirSync(output, {recursive: true});
function save(suffix, value) {
  writeFileSync(join(output, `${prefix}-${suffix}.json`), JSON.stringify(value, null, 2) + '\n');
}
save('queue', {format: 'page-image-saver-discovery/v1', schema_version: 1, mode: 'discovery',
  site: domain, locale: 'pt-BR', listings});
save('review', review);
save('excluded', excluded);
save('counts', summary);
console.log(JSON.stringify(summary, null, 2));
