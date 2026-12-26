(function(root) {
  'use strict';

  const SITE_HOSTS = Object.freeze({
    shirohato: 'www.wakudoki.ne.jp',
    vanDeVelde: Object.freeze(['www.primadonna.com', 'www.mariejo.com'])
  });

  function filenameFromUrl(url, fallback) {
    if (!url || typeof url !== 'string') {
      return fallback || `image_${Date.now()}.jpg`;
    }

    try {
      const pathname = new URL(url).pathname;
      const name = decodeURIComponent(pathname.substring(pathname.lastIndexOf('/') + 1))
        .split('?')[0].split('#')[0].replace(/[\/\\]/g, '_');
      if (name) return name;
    } catch (e) {
      // Fall through for relative or malformed URLs.
    }

    const parts = url.split('/');
    const name = parts[parts.length - 1].split('?')[0].split('#')[0].replace(/[\/\\]/g, '_');
    return name || fallback || `image_${Date.now()}.jpg`;
  }

  function getScrollStep(viewportHeight) {
    return viewportHeight > 0 ? viewportHeight : 500;
  }

  function getScreenshotLayout(totalWidth, totalHeight, dpr, maxCanvasEdge = 16384, maxCanvasPixels = 67108864) {
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const width = Math.round(totalWidth * safeDpr);
    if (!Number.isFinite(width) || width < 1 || width > maxCanvasEdge) {
      throw new Error(`Full-page screenshot canvas width exceeds the supported ${maxCanvasEdge}-pixel limit. Use visible-area capture instead.`);
    }
    const height = Math.round(totalHeight * safeDpr);
    if (!Number.isSafeInteger(height) || height < 1) {
      throw new Error('Full-page screenshot canvas height is invalid. Use visible-area capture instead.');
    }
    const partHeight = Math.min(height, maxCanvasEdge, Math.floor(maxCanvasPixels / width));
    if (partHeight < 1) {
      throw new Error('Full-page screenshot canvas pixel area exceeds the supported limit. Use visible-area capture instead.');
    }
    return { width, height, partHeight };
  }

  function* getElementsForFixedCheck(node, seen = new WeakSet()) {
    const stack = [node];
    while (stack.length) {
      const current = stack.pop();
      if (!current || current.nodeType !== 1 || seen.has(current)) continue;
      seen.add(current);
      yield current;
      if (current.children) {
        for (let i = current.children.length - 1; i >= 0; i--) {
          stack.push(current.children[i]);
        }
      }
    }
  }

  function buildCaptureVisibleTabResponse(lastError, dataUrl) {
    if (lastError) {
      return { error: lastError.message || 'captureVisibleTab failed' };
    }
    if (dataUrl) {
      return { dataUrl };
    }
    return { error: 'Failed to capture screenshot' };
  }

  /** Keep user folder paths relative while preserving Unicode and safe subfolders. */
  function sanitizeFolderPath(name) {
    const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
    return String(name || '')
      .replace(/\\/g, '/')
      .split('/')
      .filter(part => part && part !== '.' && part !== '..')
      .map(part => {
        let safe = part.replace(/[<>:"|?*\x00-\x1f]/g, '_')
          .replace(/^[. ]+|[. ]+$/g, '')
          .substring(0, 100);
        if (reserved.test(safe)) safe = '_' + safe;
        return safe;
      })
      .filter(Boolean)
      .join('/')
      .substring(0, 240);
  }

  /** Match the page-level shortcut used when automation cannot reach Chrome's toolbar. */
  function isFindImagesPageShortcut(event) {
    const target = event.target || {};
    const tag = (target.tagName || '').toUpperCase();
    return event.key?.toLowerCase() === 'i'
      && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey
      && !target.isContentEditable && !['INPUT', 'TEXTAREA', 'SELECT'].includes(tag);
  }

  function selectJsonLdProduct(jsonld) {
    const candidates = [];
    function collectProducts(value) {
      if (Array.isArray(value)) {
        for (const item of value) collectProducts(item);
      } else if (value && typeof value === 'object') {
        const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
        if (types.some(type => typeof type === 'string' && /(^|\/)Product$/i.test(type)))
          candidates.push(value);
        if (value['@graph']) collectProducts(value['@graph']);
      }
    }
    collectProducts(jsonld);
    return candidates.find(item => {
      const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers;
      return item.name && offer?.price != null && offer?.priceCurrency;
    }) || candidates[0];
  }

  function captureProductFromJsonLd(scriptTexts) {
    const jsonld = [];
    for (const script of scriptTexts) {
      try { jsonld.push(JSON.parse(script)); } catch (_) { continue; }
    }
    const raw = selectJsonLdProduct(jsonld);
    if (!raw) return {name: null, sku: null, product_id: null, color: null,
      offers: {price: null, currency: null}};
    const offer = Array.isArray(raw.offers) ? raw.offers[0] : raw.offers;
    const text = value => value == null ? null : String(value);
    return {name: text(raw.name), sku: text(raw.sku), product_id: text(raw.productID),
      color: text(raw.color), offers: {price: text(offer?.price), currency: text(offer?.priceCurrency)}};
  }

  function captureProductEvidence(jsonld = [], microdata = null, meta = null) {
    const text = value => value == null || value === '' ? null : String(value).trim() || null;
    const jsonFacts = captureProductFromJsonLd(jsonld.map(value => JSON.stringify(value)));
    const microFacts = microdata ? {name: text(microdata.name), sku: text(microdata.sku),
      product_id: text(microdata.productID), color: text(microdata.color),
      offers: {price: text(microdata.offers?.price),
        currency: text(microdata.offers?.priceCurrency)}} : null;
    const metaFacts = meta?.['og:type']?.toLowerCase() === 'product' ? {
      name: text(meta['og:title']), sku: null, product_id: null, color: null,
      offers: {price: text(meta['product:price:amount']),
        currency: text(meta['product:price:currency'])}} : null;
    const hasFacts = facts => !!(facts && (facts.name || facts.sku || facts.product_id ||
      facts.color || facts.offers.price));
    const complete = facts => !!(facts?.name && facts.offers.price && facts.offers.currency);
    const sources = [['jsonld', jsonFacts], ['microdata', microFacts], ['meta', metaFacts]];
    const selected = sources.find(([, facts]) => complete(facts)) ||
      sources.find(([, facts]) => hasFacts(facts)) || ['meta', metaFacts || {
        name: null, sku: null, product_id: null, color: null,
        offers: {price: null, currency: null}}];
    return {format: 'page-image-saver-product-evidence/v1', fact_source: selected[0],
      facts: selected[1], jsonld, microdata, meta};
  }

  function captureIdentity(pageUrl, colorKey, selectedColor) {
    const url = new URL(pageUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('product URL must be HTTP(S)');
    url.hash = '';
    if (!['color', 'url'].includes(colorKey)) throw new Error('unknown color identity policy');
    const color = selectedColor == null ? null : String(selectedColor).trim();
    if (colorKey === 'color' && !color) throw new Error('selected color is required for this page');
    return {domain: url.hostname.toLowerCase(), product_url: url.href,
      selected_color: color || null, color_key: colorKey};
  }

  function captureIdentityKey(identity) {
    if (identity.color_key === 'url') {
      return {color_key: 'url', domain: identity.domain, product_url: identity.product_url};
    }
    if (identity.color_key === 'color' && identity.selected_color) {
      return {color_key: 'color', domain: identity.domain, product_url: identity.product_url,
        selected_color: identity.selected_color};
    }
    throw new Error('invalid capture identity key');
  }

  function captureUrlError(step, value, detail) {
    // Never include URL credentials, query secrets or large inline image payloads.
    const sample = String(value ?? '').replace(/(https?:\/\/)[^/]*@/gi, '$1[redacted]@')
      .split(/[?#]/)[0].slice(0, 120);
    return new Error(`${step}: ${detail}; input=${JSON.stringify(sample)}`);
  }

  // Opt-in site rule: retain only evidenced originals, never guess a path from a SKU.
  function resolveGalleryOriginal(raw, pattern, base, candidates = []) {
    const origin = new URL(base).origin;
    const re = new RegExp(pattern);
    const extract = value => {
      try {
        const url = new URL(value, base);
        if (url.origin !== origin || url.protocol !== 'https:') return null;
        let source = url.href;
        if (url.pathname.startsWith('/tco-images/')) {
          source = decodeURIComponent(source);
          // Proxy embeds either an absolute, protocol-relative or bare-host original.
          const hostPath = new URL(base).host + '/static/media/catalog/product/';
          const offset = source.indexOf(hostPath, origin.length);
          if (offset < 0) return null;
          source = 'https://' + source.slice(offset);
        }
        const match = source.match(re)?.[0];
        if (!match || source !== match || new URL(match).origin !== origin) return null;
        return new URL(match).href;
      } catch (_) { return null; }
    };
    const direct = extract(raw);
    if (direct) return direct;
    let local;
    try { local = new URL(raw, base); }
    catch (_) { throw captureUrlError('gallery original', raw, 'invalid URL'); }
    if (local.origin !== origin || !local.pathname.includes('_files/'))
      throw captureUrlError('gallery original', raw, 'no evidenced original URL');
    const filename = local.pathname.split('/').pop();
    const matches = new Set(candidates.map(extract).filter(url => url &&
      new URL(url).pathname.split('/').pop() === filename));
    if (matches.size !== 1) {
      const error = captureUrlError('gallery original', raw, 'missing or ambiguous original URL');
      error.unresolvedOriginal = true;
      throw error;
    }
    return [...matches][0];
  }

  // Manual saves only: preserve the selected proxy URL, grouping by evidenced original.
  // For groups with multiple URLs, variantsByImage records them under the selected image.
  function dedupeManualImages(images, pageUrl, variantsByImage) {
    let page;
    try { page = new URL(pageUrl); } catch (_) { return images; }
    if (page.origin !== 'https://www.agentprovocateur.com') return images;
    const pattern = 'https://www\\.agentprovocateur\\.com/static/media/catalog/product/[^\\s"<>?#]+\\.(?:jpg|jpeg|png|webp)';
    const chosen = new Map();
    for (const image of images) {
      let key;
      try { key = resolveGalleryOriginal(image.url, pattern, page.href); }
      catch (_) {
        // Let the existing per-image processor handle unsupported/invalid sources.
        chosen.set(image, {image, area: 0});
        continue;
      }
      const dimensions = new URL(image.url, page.href).pathname.match(/^\/tco-images\/unsafe\/(\d+)x(\d+)\//);
      // Loaded images carry intrinsic dimensions. Lazy images carry DOM layout
      // dimensions, so prefer their explicit proxy size. 0x0 remains unknown.
      const dimension = (actual, proxy) => image.isLoaded === false
        ? Number(proxy) || Number(actual) || 0 : Number(actual) || Number(proxy) || 0;
      const width = dimension(image.width, dimensions?.[1]);
      const height = dimension(image.height, dimensions?.[2]);
      const area = width * height;
      const selected = chosen.get(key);
      const variants = selected?.variants ?? [];
      variants.push(image.url);
      if (!selected || area > selected.area) chosen.set(key, {image, area, variants});
    }
    return Array.from(chosen.values(), ({image, variants}) => {
      if (variants?.length > 1) variantsByImage?.set(image, variants);
      return image;
    });
  }

  function galleryNodeOriginal(node, config, doc) {
    const values = ['data-original', 'data-src'].map(name => node.getAttribute(name));
    for (const name of ['data-srcset', 'srcset']) {
      for (const entry of (node.getAttribute(name) || '').split(','))
        values.push(entry.trim().split(/\s+/)[0]);
    }
    values.push(node.getAttribute('src'), node.currentSrc);
    const evidence = Array.from(doc.querySelectorAll('img[src], meta[content]'),
      n => n.getAttribute('src') || n.getAttribute('content'));
    let error, unresolved;
    for (const raw of [...new Set(values.filter(Boolean))]) {
      try { return {url: resolveGalleryOriginal(raw, config.product.originalImageUrlPattern,
        doc.location.href, evidence)}; }
      catch (e) { error ||= e; if (e.unresolvedOriginal) unresolved = e; }
    }
    // A broken alternative candidate cannot poison a valid one. But a saved image
    // with missing/ambiguous original evidence must not silently disappear.
    if (unresolved) throw unresolved;
    return {url: null, error: error || captureUrlError('gallery original', '', 'empty image sources')};
  }

  function captureImageUrls(original, transform) {
    const url = new URL(original).href;
    let fetched = url;
    if (transform?.type === 'query-param') {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(transform.name) ||
          !/^[a-zA-Z0-9_-]+$/.test(transform.value)) {
        throw new Error('invalid query-param image transform');
      }
      const changed = new URL(url);
      changed.searchParams.set(transform.name, transform.value);
      fetched = changed.href;
    } else if (!transform || transform.type === undefined || transform.type === 'literal') {
      if (transform && (typeof transform.find !== 'string' || typeof transform.replace !== 'string')) {
        throw new Error('invalid literal image transform');
      }
      if (transform?.find) fetched = url.replace(transform.find, transform.replace);
    } else {
      throw new Error('unknown image transform type');
    }
    return {original_url: url, fetched_url: fetched};
  }

  async function waitForCaptureState(readState, previous, options = {}) {
    const now = options.now || Date.now;
    const delay = options.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const start = now();
    const timeout = options.timeoutMs ?? 8000;
    const poll = options.pollMs ?? 150;
    let last = null;
    while (now() - start <= timeout) {
      const state = readState();
      const hasColor = typeof state?.color === 'string' && !!state.color.trim();
      const unresolved = options.colorPolicy === 'color' && !hasColor;
      const valid = (hasColor || unresolved) && Array.isArray(state?.gallery) &&
        state.gallery.length > 0 && state.colorConflict !== true;
      const gallery = valid ? JSON.stringify(state.gallery) : null;
      const color = unresolved ? null : state?.color;
      if (valid && last && last.color === color && last.gallery === gallery) {
        let selectedColor = color;
        if (unresolved) {
          const fetchedUrls = state.gallery.map(url => captureImageUrls(url, options.imageTransform).fetched_url);
          const digest = await captureSha256(new TextEncoder().encode(fetchedUrls.sort().join('\n')));
          selectedColor = `unresolved:${digest.slice(0, 12)}`;
        }
        const colorChanged = previous && selectedColor !== previous.color;
        const galleryChanged = previous && gallery !== JSON.stringify(previous.gallery);
        const coherent = !previous || (colorChanged && galleryChanged) ||
          (!colorChanged && (!galleryChanged || options.allowSameColorGalleryChange === true));
        if (coherent) return unresolved ? {...state, color: selectedColor, colorUnresolved: true} : state;
      }
      last = valid ? {color, gallery} : null;
      await delay(poll);
    }
    throw new Error('color/gallery transition timeout');
  }

  async function waitForAutoCaptureReady(readEvidence, options = {}) {
    const now = options.now || Date.now;
    const delay = options.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const start = now();
    const timeout = options.timeoutMs ?? 8000;
    const poll = options.pollMs ?? 200;
    let productSeen = false;
    let galleryError = null;
    while (now() - start <= timeout) {
      const evidence = readEvidence();
      productSeen ||= evidence.productSeen === true;
      galleryError = typeof evidence.galleryError === 'string' ? evidence.galleryError : null;
      if (evidence.productSeen === true && options.prepare) {
        await options.prepare();
        return true;
      }
      if (evidence.productSeen === true && Array.isArray(evidence.gallery) && evidence.gallery.length > 0) return true;
      await delay(poll);
    }
    if (productSeen) throw new Error('automatic product gallery readiness timeout' +
      (galleryError ? `: ${galleryError}` : ''));
    return false;
  }

  async function recordCaptureFailure(chromeApi, url, error, at = new Date().toISOString()) {
    const reason = String(error?.message || error);
    return new Promise(resolve => chromeApi.storage.local.get({captureFailures: []}, result => {
      const failures = Array.isArray(result.captureFailures) ? result.captureFailures : [];
      failures.push({url, at, reason});
      chromeApi.storage.local.set({captureFailures: failures.slice(-100)}, () => {
        chromeApi.runtime.sendMessage({action: 'captureFailureNotice', reason}, () => {
          void chromeApi.runtime.lastError;
          resolve();
        });
      });
    }));
  }

  function captureV1Product(product) {
    return {name: product?.name ?? null, sku: product?.sku ?? null,
      product_id: product?.product_id ?? null, color: product?.color ?? null,
      offers: {price: product?.offers?.price ?? null, currency: product?.offers?.currency ?? null}};
  }

  function buildCaptureCompletion(data) {
    return {schema_version: 1, format: 'page-image-saver-capture/v1',
      identity: data.identity, captured_at: data.captured_at, scope: data.scope,
      product: captureV1Product(data.product), evidence: {html: data.html, jsonld: data.jsonld, images: data.images}};
  }

  async function captureSha256(bytes) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function captureImageExtension(bytes, contentType, fetchedUrl) {
    const starts = signature => signature.every((byte, index) => bytes[index] === byte);
    if (bytes.length >= 8 && starts([137, 80, 78, 71, 13, 10, 26, 10])) return 'png';
    if (bytes.length >= 3 && starts([255, 216, 255])) return 'jpg';
    if (bytes.length >= 12 && starts([82, 73, 70, 70]) &&
        bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) return 'webp';
    if (bytes.length >= 6 && starts([71, 73, 70, 56]) &&
        [55, 57].includes(bytes[4]) && bytes[5] === 97) return 'gif';
    if (bytes.length >= 12 && bytes[4] === 102 && bytes[5] === 116 &&
        bytes[6] === 121 && bytes[7] === 112 && bytes[8] === 97 &&
        bytes[9] === 118 && bytes[10] === 105 && [102, 115].includes(bytes[11])) return 'avif';
    const type = String(contentType || '').split(';')[0].trim().toLowerCase();
    const byType = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg',
      'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif'};
    if (byType[type]) return byType[type];
    throw new Error(`unsupported fetched image format: ${fetchedUrl.slice(0, 200)} (content type: ${contentType || 'unknown'})`);
  }

  function* mp4Boxes(bytes, start, end) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = start; offset < end;) {
      if (end - offset < 8) throw new Error('truncated MP4 box');
      let size = view.getUint32(offset);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      let header = 8;
      if (size === 1) {
        if (end - offset < 16) throw new Error('truncated MP4 box');
        size = Number(view.getBigUint64(offset + 8)); header = 16;
      } else if (size === 0) size = end - offset;
      if (size < header || offset + size > end) throw new Error('invalid MP4 box size');
      yield {type, start: offset + header, end: offset + size};
      offset += size;
    }
  }

  function mp4SampleDimensions(bytes, media, width, height) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let description = null;
    for (const info of mp4Boxes(bytes, media.start, media.end)) {
      if (info.type !== 'minf') continue;
      for (const table of mp4Boxes(bytes, info.start, info.end)) {
        if (table.type !== 'stbl') continue;
        for (const child of mp4Boxes(bytes, table.start, table.end)) {
          if (child.type !== 'stsd') continue;
          if (description) throw new Error('ambiguous MP4 video sample descriptions');
          description = child;
        }
      }
    }
    if (!description || description.end - description.start < 8 || view.getUint32(description.start) !== 0)
      throw new Error('missing or invalid MP4 video sample descriptions');
    const count = view.getUint32(description.start + 4);
    let actual = 0;
    for (const entry of mp4Boxes(bytes, description.start + 8, description.end)) {
      actual++;
      if (!/^(?:avc[13]|hvc1|hev1|vp0[89]|av01|mp4v)$/.test(entry.type) || entry.end - entry.start < 78)
        throw new Error('invalid MP4 visual sample entry');
      const sampleWidth = view.getUint16(entry.start + 24);
      const sampleHeight = view.getUint16(entry.start + 26);
      if (sampleWidth !== width || sampleHeight !== height)
        throw new Error('MP4 sample dimensions differ from display track dimensions');
    }
    if (!count || actual !== count) throw new Error('invalid MP4 sample description count');
  }

  function validateMp4(bytes, rendition) {
    if (!bytes.length || bytes.length > 128 * 1024 * 1024) throw new Error('invalid video byte count');
    const boxes = mp4Boxes(bytes, 0, bytes.length);
    const file = boxes.next().value;
    if (!file || file.type !== 'ftyp' || file.end - file.start < 8 || (file.end - file.start) % 4)
      throw new Error('invalid MP4 file type brand table');
    let recognized = false;
    for (let offset = file.start; offset < file.end; offset += 4) {
      if (offset === file.start + 4) continue;
      const brand = String.fromCharCode(...bytes.subarray(offset, offset + 4));
      if (!/^[A-Za-z0-9 ]{4}$/.test(brand)) throw new Error('invalid MP4 file type brand table');
      recognized ||= /^(?:isom|iso[2-9]|mp4[12]|avc1|hvc1|hev1|M4V |dash|cmf[cs])$/.test(brand);
    }
    if (!recognized) throw new Error('invalid MP4 file type brand table');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let hasMedia = false, hasVideo = false;
    for (const box of boxes) {
      if (box.type === 'mdat' && box.end > box.start) hasMedia = true;
      if (box.type !== 'moov') continue;
      for (const track of mp4Boxes(bytes, box.start, box.end)) {
        if (track.type !== 'trak') continue;
        let header = null, handler = null, media = null;
        for (const child of mp4Boxes(bytes, track.start, track.end)) {
          if (child.type === 'tkhd') {
            if (header) throw new Error('invalid MP4 track header');
            header = child;
          }
          if (child.type === 'mdia') {
            if (media) throw new Error('ambiguous MP4 track media');
            media = child;
            for (const sub of mp4Boxes(bytes, child.start, child.end)) {
              if (sub.type !== 'hdlr') continue;
              if (handler || sub.end - sub.start < 24) throw new Error('invalid MP4 track handler');
              handler = sub;
            }
          }
        }
        if (!handler) throw new Error('invalid MP4 track handler');
        if (String.fromCharCode(...bytes.subarray(handler.start + 8, handler.start + 12)) !== 'vide') continue;
        if (!header) throw new Error('missing MP4 video track header');
        const version = bytes[header.start];
        if (header.end - header.start !== (version === 0 ? 84 : version === 1 ? 96 : -1))
          throw new Error('invalid MP4 video track header');
        const width = view.getUint32(header.end - 8) / 65536;
        const height = view.getUint32(header.end - 4) / 65536;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
            width > 1920 || height > 1080) throw new Error('MP4 video dimensions exceed 1080p or are invalid');
        mp4SampleDimensions(bytes, media, width, height);
        if (rendition && (width !== rendition.width || height !== rendition.height))
          throw new Error('MP4 track dimensions differ from declared rendition');
        hasVideo = true;
      }
    }
    if (!hasMedia || !hasVideo) throw new Error('MP4 requires nonempty media data and a video track');
  }

  function nativeVideoUrl(raw, config) {
    const url = new URL(raw);
    const pattern = config?.product?.nativeVideoUrlPattern;
    if (!config?.product?.videos || !pattern || url.protocol !== 'https:' || url.username || url.password ||
        url.port || url.hash || !new RegExp(pattern).test(url.href))
      throw new Error('native MP4 URL outside configured allowlist');
    return url.href;
  }

  async function fetchNativeVideo(raw, config, fetcher = globalThis.fetch) {
    const url = nativeVideoUrl(raw, config);
    let response;
    try {
      response = await fetcher(url, {credentials: 'include', redirect: 'manual', signal: AbortSignal.timeout(60000)});
    } catch (error) {
      if (/redirect/i.test(`${error?.message || error} ${error?.cause?.message || error?.cause || ''}`))
        throw new Error('video redirect denied', {cause: error});
      throw error;
    }
    if (response.type === 'opaqueredirect' || response.redirected || (response.status >= 300 && response.status < 400))
      throw new Error('video redirect denied');
    let redirectedToChallenge = false;
    const location = response.headers.get('location');
    try { if (location) redirectedToChallenge = new URL(location, url).pathname.startsWith('/cdn-cgi/challenge-platform/'); } catch (_) {}
    if (/\bchallenge\b/i.test(response.headers.get('cf-mitigated') || '') || redirectedToChallenge)
      throw new Error('video challenge response header');
    if (!response.ok) throw new Error(`video HTTP ${response.status}: ${url}`);
    if (/^text\/html\b/i.test(response.headers.get('content-type') || ''))
      throw new Error('video challenge response header');
    if (Number(response.headers.get('content-length')) > 128 * 1024 * 1024) throw new Error('video exceeds byte limit');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 128 * 1024 * 1024) throw new Error('video exceeds byte limit');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    const prefix = new TextDecoder().decode(bytes.subarray(0, 8192)).trimStart();
    if (prefix.startsWith('<') && /captcha|access denied|challenge-platform|verify you are human/i.test(prefix))
      throw new Error('video challenge response');
    return {bytes};
  }

  function videoHostDenied(result) {
    return result?.hostDenial === true || (result?.videoGaps || result?.record?.evidence?.video_gaps || [])
      .some(gap => gap.host_denial === true || /\b(403|429|captcha|challenge|video redirect denied)\b/i.test(gap.reason));
  }

  async function exportProductCapture(payload, io) {
    const encode = value => new TextEncoder().encode(value);
    const identityHash = await captureSha256(encode(JSON.stringify(captureIdentityKey(payload.identity)) + '\n'));
    const attempt = io.attemptId || Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    if (!/^[a-f0-9]{16}$/.test(attempt)) throw new Error('unsafe capture attempt ID');
    const domain = payload.identity.domain;
    if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error('unsafe capture domain');
    const base = `PageImageSaver/captures/${identityHash.slice(0, 32)}/${attempt}`;
    const html = encode(payload.html);
    // The v1 validator requires evidence facts and completion product to share the same schema.
    const productEvidence = payload.jsonld?.format === 'page-image-saver-product-evidence/v1'
      ? {...payload.jsonld, facts: captureV1Product(payload.jsonld.facts)}
      : payload.jsonld;
    const jsonld = encode(JSON.stringify(productEvidence));
    const htmlRef = {path: 'page.html', sha256: await captureSha256(html), bytes: html.byteLength};
    const jsonldRef = {path: 'product.json', sha256: await captureSha256(jsonld), bytes: jsonld.byteLength};
    await io.saveBytes(`${base}/${htmlRef.path}`, html);
    await io.saveBytes(`${base}/${jsonldRef.path}`, jsonld);
    const images = [];
    for (const [index, requested] of payload.images.entries()) {
      const fetched = await io.fetchImage(requested.fetched_url);
      const bytes = fetched.bytes instanceof Uint8Array ? fetched.bytes : new Uint8Array(fetched.bytes);
      if (!bytes.byteLength || bytes.byteLength > 100 * 1024 * 1024) throw new Error('invalid image byte count');
      const digest = await captureSha256(bytes);
      const fetchedUrl = fetched.fetched_url || requested.fetched_url;
      const extension = captureImageExtension(bytes, fetched.contentType, fetchedUrl);
      const path = `images/${index}.${extension}`;
      await io.saveBytes(`${base}/${path}`, bytes);
      images.push({path, sha256: digest, bytes: bytes.byteLength,
        original_url: requested.original_url, fetched_url: fetchedUrl});
    }
    if (!images.length) throw new Error('no selected product images');
    const videos = [], videoGaps = [...(payload.videoGaps || [])];
    let hostDenial = false;
    if (payload.videos) {
      for (const [index, video] of payload.videos.entries()) {
        try {
          const fetched = await io.fetchVideo(video.source_url);
          const bytes = fetched.bytes instanceof Uint8Array ? fetched.bytes : new Uint8Array(fetched.bytes);
          validateMp4(bytes, video.rendition);
          const path = `videos/${index}.mp4`;
          const sha256 = await captureSha256(bytes);
          await io.saveBytes(`${base}/${path}`, bytes);
          videos.push({...video, path, sha256, bytes: bytes.byteLength});
        } catch (error) {
          const reason = String(error?.message || error);
          hostDenial = /\b(403|429|captcha|challenge|video redirect denied)\b/i.test(reason);
          videoGaps.push({...video, reason, ...(hostDenial ? {host_denial: true} : {})});
          if (hostDenial) {
            io.onVideoDenial?.();
            for (const remaining of payload.videos.slice(index + 1))
              videoGaps.push({...remaining, reason: 'video acquisition paused after denial'});
            break;
          }
        }
      }
    }
    const completion = buildCaptureCompletion({identity: payload.identity, captured_at: payload.captured_at,
      scope: payload.scope, product: payload.product, html: htmlRef, jsonld: jsonldRef, images});
    if (payload.videos) Object.assign(completion.evidence, {videos, video_gaps: videoGaps});
    try {
      await io.saveBytes(`${base}/complete.json`, encode(JSON.stringify(completion)));
    } catch (error) {
      if (hostDenial) {
        error.hostDenial = true;
        error.record = completion;
        error.bundle = base;
      }
      throw error;
    }
    return completion;
  }

  const SETTINGS_KEY = 'imageUploaderSettings';
  const CREDENTIALS_KEY = 'imageUploaderCredentials';
  const CREDENTIAL_COMMIT = 'credentialCommit';
  const DEFAULT_SETTINGS = {
    useS3: true,
    s3: {region: '', bucketName: '', folderPath: 'web-images/', makePublic: false},
    r2: {accountId: '', bucketName: '', folderPath: 'web-images/', useApiToken: false, makePublic: false},
    local: {enabled: false, subfolderPerDomain: false, saveJson: false, baseFolder: 'PageImageSaver'},
    receiver: {enabled: false, url: ''},
    retry: {enabled: true, maxRetries: 3, showNotification: true},
    preserveFilenames: true, addMetadata: true, useDomainFolders: true,
    maxConcurrentUploads: 3, minFileSize: 5 * 1024, progressUpdateInterval: 5
  };
  const CREDENTIAL_FIELDS = {
    s3: ['accessKeyId', 'secretAccessKey'],
    r2: ['accessKeyId', 'secretAccessKey', 'apiToken'],
    receiver: ['token']
  };

  function normalizePreferences(input, defaults = DEFAULT_SETTINGS) {
    return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => {
      const value = input?.[key];
      if (typeof fallback === 'object') return [key, normalizePreferences(value, fallback)];
      const valid = typeof value === typeof fallback &&
        (typeof fallback !== 'number' || (Number.isSafeInteger(value) &&
          value >= (['minFileSize', 'maxRetries'].includes(key) ? 0 : 1)));
      return [key, valid ? value : fallback];
    }));
  }

  function splitSettings(input) {
    const preferences = normalizePreferences(input);
    const receiverUrl = preferences.receiver.url.trim();
    // Keep invalid addresses (which may embed credentials) on this device.
    preferences.receiver.url = validateReceiverSettings({enabled: true, url: receiverUrl}).url
      ? '' : receiverUrl;
    const credentials = {};
    for (const [group, fields] of Object.entries(CREDENTIAL_FIELDS)) {
      if (!fields.some(field => Object.hasOwn(input?.[group] || {}, field)) &&
          !(group === 'receiver' && receiverUrl !== preferences.receiver.url)) continue;
      credentials[group] = Object.fromEntries(fields.map(field => [
        field, typeof input?.[group]?.[field] === 'string' ? input[group][field] : ''
      ]));
      if (group === 'receiver') credentials.receiver.url = receiverUrl;
    }
    return {preferences, credentials};
  }

  function combineSettings(preferences, credentials = {}) {
    const settings = normalizePreferences(preferences);
    for (const [group, fields] of Object.entries(CREDENTIAL_FIELDS)) {
      let stored = credentials[group];
      if (group === 'receiver' && stored) {
        const boundUrl = splitSettings({receiver: {url: stored.url}}).preferences.receiver.url;
        if (boundUrl === settings.receiver.url) settings.receiver.url = stored.url;
        else stored = undefined;
      }
      for (const field of fields) {
        settings[group][field] = typeof stored?.[field] === 'string' ? stored[field] : '';
      }
    }
    return settings;
  }

  function settingsStorage(chromeApi, area, method, value) {
    return new Promise((resolve, reject) => {
      try {
        chromeApi.storage[area][method](value, result => {
          if (chromeApi.runtime.lastError) reject(new Error(`Settings storage unavailable (${area} ${method}).`));
          else resolve(result);
        });
      } catch (_) {
        reject(new Error(`Settings storage unavailable (${area} ${method}).`));
      }
    });
  }

  function createSettingsStore(chromeApi) {
    let tail = Promise.resolve();
    const serialize = operation => {
      const result = tail.then(operation);
      tail = result.catch(() => {});
      return result;
    };
    const sync = (method, value) => settingsStorage(chromeApi, 'sync', method, value);
    const local = (method, value) => settingsStorage(chromeApi, 'local', method, value);
    const getSync = async () => (await sync('get', SETTINGS_KEY))[SETTINGS_KEY];
    const setSync = (preferences, commit) => sync('set', {
      [SETTINGS_KEY]: {...preferences, ...(commit ? {[CREDENTIAL_COMMIT]: commit} : {})}
    });
    const setLocal = record => local('set', {[CREDENTIALS_KEY]: record});
    const same = (first, second) => JSON.stringify(first) === JSON.stringify(second);

    async function finalize(credentials) {
      try {
        await setLocal({credentials});
      } catch (_) {
        // The committed credentials are still available in the staged record.
      }
    }

    async function read() {
      const [raw, localResult] = await Promise.all([getSync(), local('get', CREDENTIALS_KEY)]);
      const {preferences, credentials: legacy} = splitSettings(raw);
      const record = localResult[CREDENTIALS_KEY] || {};
      let commit = raw?.[CREDENTIAL_COMMIT];
      const committed = typeof commit === 'string' && record.pending?.id === commit;
      let credentials = (committed ? record.pending.credentials : record.credentials) || {};

      if (Object.keys(legacy).length) {
        // Only committed local groups take precedence. If Sync changed during
        // staging, the next read ignores the uncommitted snapshot.
        const merged = {...legacy, ...credentials};
        const changed = !same(merged, credentials);
        if (changed) {
          commit = crypto.randomUUID();
          await setLocal({credentials, pending: {id: commit, credentials: merged}});
        }
        if (!same(raw, await getSync())) return read();
        await setSync(preferences, commit);
        credentials = merged;
        if (changed || committed) await finalize(credentials);
      } else if (committed) {
        await finalize(credentials);
      }
      return {preferences, credentials, commit};
    }

    return {
      read: () => serialize(async () => {
        const state = await read();
        return combineSettings(state.preferences, state.credentials);
      }),
      update: transform => serialize(async () => {
        const previous = await read();
        const current = combineSettings(previous.preferences, previous.credentials);
        const updated = transform(current);
        const {preferences, credentials: submitted} = splitSettings(updated);
        const credentials = {...previous.credentials};
        for (const [group, values] of Object.entries(submitted)) {
          if (!same(current[group], updated[group])) credentials[group] = values;
        }
        const credentialsChanged = !same(previous.credentials, credentials);
        if (same(previous.preferences, preferences)) {
          if (credentialsChanged) await setLocal({credentials});
        } else if (!credentialsChanged) {
          await setSync(preferences, previous.commit);
        } else {
          // Stage credentials first. A failed sync write leaves the prior
          // credential set active, even after a service-worker restart.
          const id = crypto.randomUUID();
          await setLocal({credentials: previous.credentials, pending: {id, credentials}});
          await setSync(preferences, id);
          await finalize(credentials);
        }
        return combineSettings(preferences, credentials);
      })
    };
  }

  function validateReceiverSettings(settings) {
    if (settings?.enabled !== true) return {};
    const errors = {};
    try {
      const url = new URL(settings.url);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error();
      const host = url.hostname.toLowerCase();
      const privateIp = /^(?:127|10)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
      if ((!privateIp && host !== 'localhost' && !host.endsWith('.local')) ||
          url.pathname !== '/' || url.search || url.hash) {
        errors.url = 'URL invalid for captures: use a local receiver base URL (private IPv4, localhost, or .local host), without a path, query, or fragment.';
      }
    } catch (_) {
      errors.url = 'URL invalid: enter an http:// or https:// receiver address with a host (no embedded credentials).';
    }
    if (typeof settings.token !== 'string' || !/^[\x21-\x7e]+$/.test(settings.token)) {
      errors.token = 'Enter a receiver token containing only printable ASCII characters, without spaces.';
    }
    return errors;
  }

  function captureResultMessage(result) {
    if (result.colorUnresolved) return 'Product saved; color unresolved, the import will fill it in.';
    if (result.storage === 'receiver' && result.status === 'already') {
      return 'Product already captured and verified on the local receiver.';
    }
    if (result.storage === 'receiver') {
      return 'Product saved to the local receiver. Run capture-index in WSL to update the viewer.';
    }
    if (result.status === 'fallback') {
      return 'Receiver transport unavailable; product bundle saved to Downloads. Run capture-import in WSL.';
    }
    return 'Local product bundle exported. Run capture-import to verify Downloads bytes.';
  }

  function saveCaptureDownload(chromeApi, dataUrl, filename, timeoutMs = 120000, options = {}) {
    return new Promise((resolve, reject) => {
      let id = null;
      let settled = false;
      const early = new Map();
      const timer = setTimeout(() => finish(new Error('capture download timeout')), timeoutMs);
      function finish(error, savedPath) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chromeApi.downloads.onChanged.removeListener(onChanged);
        if (error) reject(error);
        else resolve(savedPath);
      }
      function terminal(delta) {
        if (delta.state?.current === 'interrupted') {
          finish(new Error(`capture download interrupted: ${delta.error?.current || filename}`));
        } else if (delta.state?.current === 'complete') {
          chromeApi.downloads.search({id: delta.id}, items => {
            const savedName = items?.[0]?.filename?.replace(/\\/g, '/');
            const directory = filename.slice(0, filename.lastIndexOf('/'));
            const requestedName = filename.slice(filename.lastIndexOf('/') + 1);
            const savedDirectory = savedName?.slice(0, savedName.lastIndexOf('/'));
            const savedBase = savedName?.slice(savedName.lastIndexOf('/') + 1);
            const dot = requestedName.lastIndexOf('.');
            const stem = dot > 0 ? requestedName.slice(0, dot) : requestedName;
            const extension = dot > 0 ? requestedName.slice(dot) : '';
            const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const unique = new RegExp(`^${escape(stem)} ?\\(\\d+\\)${escape(extension)}$`);
            const sameDirectory = savedDirectory?.endsWith('/' + directory);
            const valid = options.allowUniquified
              ? sameDirectory && (savedBase === requestedName || unique.test(savedBase))
              : savedName?.endsWith('/' + filename);
            if (chromeApi.runtime.lastError || !valid) {
              finish(new Error(`capture download filename mismatch: expected ${filename}, got ${savedName || '<missing>'}`));
            } else {
              finish(null, options.allowUniquified ? `${directory}/${savedBase}` : filename);
            }
          });
        }
      }
      function onChanged(delta) {
        if (delta.state?.current !== 'complete' && delta.state?.current !== 'interrupted') return;
        if (id === null) early.set(delta.id, delta);
        else if (delta.id === id) terminal(delta);
      }
      chromeApi.downloads.onChanged.addListener(onChanged);
      chromeApi.downloads.download({url: dataUrl, filename, saveAs: false, conflictAction: options.conflictAction === 'overwrite' ? 'overwrite' : 'uniquify'}, downloadId => {
        if (chromeApi.runtime.lastError || !Number.isInteger(downloadId)) {
          finish(new Error(chromeApi.runtime.lastError?.message || 'capture download failed to start'));
          return;
        }
        id = downloadId;
        if (early.has(id)) terminal(early.get(id));
      });
    });
  }

  function buildGoldCaptureSettings(settings) {
    const current = settings || {};
    const local = current.local || {};

    return {
      ...current,
      s3: {
        ...(current.s3 || {}),
        region: '',
        bucketName: '',
        folderPath: '',
        accessKeyId: '',
        secretAccessKey: '',
        makePublic: false
      },
      r2: {
        ...(current.r2 || {}),
        accountId: '',
        bucketName: '',
        folderPath: '',
        useApiToken: false,
        accessKeyId: '',
        secretAccessKey: '',
        apiToken: '',
        makePublic: false
      },
      local: {
        ...local,
        enabled: true,
        subfolderPerDomain: true,
        saveJson: true,
        baseFolder: local.baseFolder || 'PageImageSaver'
      }
    };
  }

  async function prepareLazyGallery(config, doc, options = {}) {
    if (!config?.product?.lazyLoad) return;
    const selector = config.product.allImagesSelector || config.allImagesSelector;
    const pattern = new RegExp(config.product.imageUrlPattern || config.imageUrlPattern || '.');
    const deadline = Date.now() + (options.timeoutMs ?? 8000);
    const pollMs = options.pollMs ?? 100;
    const view = doc.defaultView;
    const position = [view.scrollX, view.scrollY];
    let images = [], ready = [];
    // Ready = a matching URL that has either finished loading or lost its placeholder state.
    // Chantelle leaves --blurring on some frames whose image has fully loaded.
    const original = img => galleryNodeOriginal(img, config, doc);
    const isReady = img => (config.product.originalImageUrlPattern
      ? !!original(img).url : pattern.test(img.getAttribute('src') || img.currentSrc || '')) &&
      ((img.complete && img.naturalWidth > 0) || !img.closest('[class*="--blurring"]'));
    try {
      do {
        images = Array.from(doc.querySelectorAll(selector));
        for (const img of images) {
          if (isReady(img)) continue;
          img.scrollIntoView({block: 'center', behavior: 'instant'});
          await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
          if (Date.now() >= deadline) break;
        }
        images = Array.from(doc.querySelectorAll(selector));
        ready = images.filter(isReady);
        // Give unresolved lazy frames the full deadline to acquire real URLs.
        // Only then may unusable candidates be skipped; none grant success alone.
        if (ready.length && ready.length === images.length) return;
        await new Promise(resolve => setTimeout(resolve, pollMs));
      } while (Date.now() < deadline);
      // The final poll sleep may cross the deadline, so evaluate skip eligibility here.
      images = Array.from(doc.querySelectorAll(selector));
      ready = images.filter(isReady);
      if (config.product.originalImageUrlPattern && ready.length &&
          images.every(img => isReady(img) || !original(img).url)) return;
      const failed = images.find(img => !isReady(img));
      const detail = config.product.originalImageUrlPattern && failed ? original(failed).error?.message : null;
      throw new Error(`Lazy gallery shortfall: ${ready.length}/${images.length} configured images ready (URL pattern and blur check)` +
        (detail ? `; ${detail}` : `; lazy src=${JSON.stringify(String(failed?.getAttribute('src') || '').slice(0, 120))}`));
    } finally {
      view.scrollTo({left: position[0], top: position[1], behavior: 'instant'});
    }
  }

  function canSaveShopifyFeed(config) {
    return config?.platform === 'shopify';
  }

  // Runs in the owner's content-script context, never in the service worker.
  async function collectShopifyFeed(config, pageUrl, io = {}) {
    if (!canSaveShopifyFeed(config)) throw new Error('Shopify site config required');
    const page = new URL(pageUrl);
    if (page.protocol !== 'https:' || page.hostname !== config.domain) throw new Error('Feed host mismatch');
    const prefix = page.pathname.match(/^\/([a-z]{2}(?:-[a-z]{2})?)(?:\/|$)/i)?.[0].replace(/\/$/, '') || '';
    const interval = config.takeover?.intervalMs ?? 10000;
    if (!Number.isFinite(interval) || interval < 0 || interval > 300000) throw new Error('Invalid site pacing interval');
    const sleep = io.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const fetchPage = io.fetch || globalThis.fetch.bind(globalThis);
    const report = {version: 1, host: page.hostname, prefix, fetched: [], pages: []};
    for (let n = 1; ; n++) {
      if (n > 1) await sleep(Math.max(3000, interval));
      const url = `${page.origin}${prefix}/products.json?limit=250&page=${n}`;
      const response = await fetchPage(url, {credentials: 'same-origin', mode: 'same-origin',
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(60000)});
      if (!response.ok) throw new Error(`Shopify feed stopped: HTTP ${response.status} at page ${n}; no retry`);
      if (!/\bapplication\/json\b/i.test(response.headers.get('content-type') || ''))
        throw new Error(`Shopify feed stopped: non-JSON response or challenge at page ${n}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const data = JSON.parse(new TextDecoder().decode(bytes));
      if (!Array.isArray(data?.products) || data.products.length > 250)
        throw new Error(`Shopify feed stopped: invalid products page ${n}`);
      const sha256 = await captureSha256(bytes);
      if (report.fetched.some(row => row.sha256 === sha256))
        throw new Error(`Shopify feed stopped: repeated products page ${n}`);
      report.fetched.push({url, status: response.status, fetched_at: new Date().toISOString(),
        sha256, product_count: data.products.length});
      report.pages.push(data);
      io.progress?.(n, report.fetched.reduce((sum, row) => sum + row.product_count, 0));
      if (data.products.length < 250) return report;
    }
  }

  function takeoverStatusText(run, summary = {}, now = Date.now()) {
    const labels = {preview: 'Ready', running: 'Running', paused: 'Paused',
      complete: 'Finished', finished_with_gaps: 'Finished with gaps', stopped: 'Stopped'};
    let state = labels[run.status] || run.status;
    if (run.status === 'running' && run.verification) {
      state = `Verifying saved captures ${run.verification.completed}/${run.verification.total}`;
    } else if (run.status === 'running' && !run.current && Number.isFinite(run.nextNavigationAt) && run.nextNavigationAt > now) {
      state = `Waiting — next navigation in ${Math.ceil((run.nextNavigationAt - now) / 1000)} s`;
    } else if (run.reason) state += ` — ${run.reason}`;
    return `${state} · Current URL: ${run.current?.url || 'none (between pages)'} · ` +
      `captured ${summary.productsCaptured || 0} · gone ${summary.gone || 0} · skipped ${summary.skipped || 0} · ` +
      `failed ${summary.failed || 0} · pending ${summary.pending || 0}`;
  }

  // Compare URL spelling without changing stored queue/receiver identities. Decode
  // each path segment once so encoded slashes and double encoding stay distinct.
  function comparableUrl(value) {
    const url = new URL(value);
    url.hash = '';
    url.pathname = url.pathname.split('/').map(segment =>
      encodeURIComponent(decodeURIComponent(segment)).replace(/[!'()*]/g,
        char => '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/');
    return url.href;
  }

  function sameDocumentUrl(actual, expected) {
    try { return comparableUrl(actual) === comparableUrl(expected); }
    catch (_) { return false; }
  }

  // VS may rename only the final merchandising slug. Never use this for
  // navigation/document binding or rewrite the queued receiver identity.
  function victoriasSecretSameProductChoice(actual, expected) {
    try {
      const a = new URL(actual), b = new URL(expected);
      const product = /^(\/us\/(?:vs|pink)\/(?:bras|panties)-catalog\/\d+\/-\/a\/generic-\d+-choice-[A-Za-z0-9]+)\/[^/]+\/?$/;
      const left = a.pathname.match(product), right = b.pathname.match(product);
      return a.origin === 'https://www.victoriassecret.com' && a.origin === b.origin &&
        !a.username && !a.password && !b.username && !b.password &&
        a.search === b.search && !!left && !!right && left[1] === right[1];
    } catch (_) { return false; }
  }

  // A regional fallback is a missing queued choice, never permission to capture its substitute.
  function victoriasSecretUnavailableChoice(expected, actual, alertText = '') {
    try {
      const a = new URL(actual), b = new URL(expected);
      const product = /^\/us\/(?:vs|pink)\/(?:bras|panties)-catalog\/\d+\/-\/a\/generic-(\d+)-choice-([A-Za-z0-9]+)\/[^/]+\/?$/;
      const left = a.pathname.match(product), right = b.pathname.match(product);
      if (a.origin !== 'https://www.victoriassecret.com' || a.origin !== b.origin ||
          a.username || a.password || b.username || b.password ||
          !left || !right || left[1] !== right[1]) return null;
      const unavailable = Array.from(alertText.matchAll(/Item unavailable in ([A-Za-z0-9]+)\b/g), m => m[1]);
      if (left[2] !== right[2]) return `choice unavailable in region: ${right[2]} → ${left[2]}`;
      if (unavailable.includes(right[2])) return `choice unavailable in region: ${right[2]}`;
    } catch (_) { /* Malformed/off-site identities retain the ordinary binding rejection. */ }
    return null;
  }

  // Read only the primary Magento gallery, never recommendation or swatch data.
  function liseCharmelGallery(scripts, pageUrl) {
    const base = new URL(pageUrl);
    if (base.origin !== 'https://www.lisecharmel.com' || !base.pathname.startsWith('/lc_us_en/'))
      throw new Error('LC gallery: wrong storefront');
    const galleries = [];
    for (const text of scripts) {
      let data;
      try { data = JSON.parse(text); }
      catch (_) {
        if (text.includes('mage/gallery/gallery')) throw new Error('LC gallery: malformed init');
        continue;
      }
      const gallery = data?.['[data-gallery-role=gallery-placeholder]']?.['mage/gallery/gallery'];
      if (gallery) galleries.push(gallery);
    }
    if (galleries.length !== 1 || !Array.isArray(galleries[0].data))
      throw new Error('LC gallery: missing or ambiguous primary init');
    const urls = new Set();
    for (const image of galleries[0].data) {
      if (image.type && image.type !== 'image') continue;
      let url;
      try { url = new URL(image.full); } catch (_) { throw new Error('LC gallery: missing full URL'); }
      if (url.origin !== base.origin || url.username || url.password || url.hash ||
          !url.pathname.startsWith('/media/catalog/product/'))
        throw new Error('LC gallery: invalid full URL');
      urls.add(url.href); // Preserve the evidenced full rendition, including its query.
    }
    if (!urls.size) throw new Error('LC gallery: no primary images');
    return [...urls];
  }

  function productEvidenceError(reason) {
    const error = new Error(reason);
    error.code = 'PRODUCT_EVIDENCE_INVALID';
    return error;
  }

  function vandeveldeProduct(data, pageUrl) {
    const url = new URL(pageUrl);
    const page = data?.props?.pageProps;
    const product = page?.product;
    const fail = reason => { throw productEvidenceError(`VDV product: ${reason}`); };
    if (!SITE_HOSTS.vanDeVelde.includes(url.hostname) ||
        url.protocol !== 'https:' || url.port || url.username || url.password) fail('invalid US page URL');
    if (page?.locale !== 'en-us') fail('locale is not en-us');
    if (!product || typeof product !== 'object') fail('missing product');
    if (!product.id) fail('missing id');
    if (!product.slugs?.en) fail('missing slugs.en');
    if (page.slug !== product.slugs.en) fail('page slug differs from product slugs.en');
    if (url.pathname !== `/en-us/p/${product.slugs.en}`) fail('URL differs from product slugs.en');
    if (!product.slugs.en.endsWith(`-${product.id}`)) fail('slugs.en product id mismatch');
    const price = product.retailPrice;
    const amount = price?.discountedPrice ?? price?.price;
    if (price?.currency !== 'USD') fail('retailPrice.currency is not USD');
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) fail('invalid retailPrice amount');
    for (const field of ['name', 'commercialColor', 'styleCode'])
      if (typeof product[field] !== 'string' || !product[field].trim()) fail(`missing ${field}`);
    if (!Array.isArray(product.media) || !product.media.length) fail('missing primary gallery');
    const images = product.media.map(item => {
      let image;
      try { image = new URL(item.url); } catch (_) { fail('invalid media URL'); }
      if (!['images.ctfassets.net', 'media.lingeriestyling.com'].includes(image.hostname) ||
          image.protocol !== 'https:' || image.port || image.username || image.password || image.hash)
        fail('invalid media host');
      return item.url; // Preserve the original URL including any evidenced query parameters.
    });
    return {facts: {name: product.name, sku: product.styleCode, product_id: product.id,
      color: product.commercialColor, offers: {price: String(amount), currency: 'USD'},
      category: [product.rootCategory, product.category].filter(Boolean).join(' / ')}, images};
  }

  function liseCharmelListingProducts(cards) {
    const products = new Map();
    for (const card of cards) {
      const url = new URL(card.url);
      const local = url.origin === 'https://www.lisecharmel.com' && !url.username && !url.password;
      const alias = local && url.pathname.match(/^\/lc_us_en\/catalog\/product\/view\/id\/(\d+)\/s\/[^/]+\/(?:category\/\d+\/?)?$/);
      const direct = local && /^\/lc_us_en\/[^/]+\.html$/.test(url.pathname);
      const id = alias ? alias[1] : direct && /^\d+$/.test(card.product_id || '') ? card.product_id : null;
      const key = id ? `id:${id}` : `url:${card.url}`;
      const old = products.get(key);
      // Never synthesize a route or trim its category: keep an actual listing link.
      if (!old || (direct && !old.direct)) products.set(key, {card, direct});
    }
    return [...products.values()].map(({card}) => card);
  }

  function wacoalJpEvidence(document, pageUrl) {
    const canonical = document.querySelector('link[rel="canonical"]')?.href;
    const name = document.querySelector('meta[property="og:title"]')?.content;
    const brand = document.querySelector('p.rn-products-name__brand')?.textContent.trim();
    // Sale badges precede the price: bind the yen amount, never the %OFF number.
    const price = document.querySelector('#slct-price')?.textContent.match(/¥\s*([\d,]+)/)?.[1].replace(/,/g, '');
    const facts = wacoalJpProduct({name, brand, price}, pageUrl, canonical);
    const groups = [...new Set(Array.from(document.querySelectorAll('img[alt]'), n => n.getAttribute('alt'))
      .filter(alt => /^\d{2}G$/.test(alt)))];
    const group = brand === 'サルート' && groups.length === 1 ? groups[0] : null;
    const microdata = {name, sku:facts.sku, productID:facts.product_id, url:canonical, brand,
      salute_group:group, offers:{price, priceCurrency:'JPY'},
      field_sources:{brand:'p.rn-products-name__brand', name:'og:title', price:'#slct-price yen amount',
        priceCurrency:'store.wacoal.jp yen price', salute_group:'PDP img[alt] exact NN G code'}};
    return {...captureProductEvidence([], microdata), facts, microdata, fact_source:'microdata'};
  }

  function wacoalJpUrl(raw) {
    const u = new URL(raw);
    if (u.origin !== 'https://store.wacoal.jp' || u.username || u.password ||
        !/^\/disp\/0[12]_[A-Z0-9]{6}\.html$/.test(u.pathname))
      throw productEvidenceError('Wacoal JP: invalid canonical style URL');
    u.search = ''; u.hash = '';
    return u.href;
  }

  function wacoalJpProduct(data, pageUrl, canonicalUrl) {
    const url = wacoalJpUrl(canonicalUrl);
    if (wacoalJpUrl(pageUrl) !== url) throw productEvidenceError('Wacoal JP: canonical style mismatch');
    const id = new URL(url).pathname.match(/0[12]_([A-Z0-9]{6})/)[1];
    if (!data.name || !data.name.includes(id) || !data.brand?.trim() ||
        !/^\d+$/.test(data.price || '') || Number(data.price) <= 0)
      throw productEvidenceError('Wacoal JP: missing title, carried brand or yen price');
    return {name: data.name, sku: id, product_id: id, color: null,
      offers: {price: data.price, currency: 'JPY'}};
  }

  // Preserve actual zoom links; never manufacture a rendition or a hash directory.
  function wacoalJpGallery(urls, id) {
    if (!/^[A-Z0-9]{6}$/.test(id || '')) throw new Error('Wacoal JP: invalid gallery style');
    const found = new Map();
    for (const raw of urls) {
      let u; try { u = new URL(raw); } catch (_) { continue; }
      if (u.origin !== 'https://store.wacoal.jp' || u.username || u.password || u.hash) continue;
      const match = u.pathname.match(/^\/dw\/image\/v2\/BDCT_PRD\/on\/demandware.static\/-\/Sites-wacoal-ms-sips\/ja_JP\/dw[a-f0-9]+\/images\/products\/([A-Z0-9]{6})\/([A-Z0-9]{6})([A-Z]{2})_(MOD|ITM|BAK|DET|REF)_B1(?:_\d+)?\.jpg$/);
      if (!match || match[1] !== id || match[2] !== id) continue;
      const width = Number(u.searchParams.get('sw') || 0);
      if ([...u.searchParams.keys()].some(k => !['sw', 'sh', 'sm'].includes(k))) continue;
      const old = found.get(u.pathname);
      if (!old || width > old.width) found.set(u.pathname, {url:u.href, width,
        color_code:match[3], shot_code:match[4]});
    }
    if (!found.size) throw new Error('Wacoal JP: no own-style remote gallery links');
    return [...found.values()];
  }

  function wacoalJpScope(product) {
    const text = `${String(product?.category || '').trim()} ${String(product?.name || '').trim()}`;
    if (/メンズ|男性|キッズ|子供|ジュニア|水着|スイム|ビキニ|パジャマ|ルームウェア|ナイトウェア|ストッキング|タイツ|靴下|ソックス|\b(mens?|swim\w*|pajamas?|socks?)\b/i.test(text))
      return {decision:'exclude', reason:'Wacoal JP non-lingerie evidence'};
    return {decision:/ブラ|ショーツ|ハーフトップ|ランジェリー|ガーターベルト/.test(text) ? 'include' : 'review', reason:'Wacoal JP product title evidence'};
  }

  function ukStorefrontEvidence(document, pageUrl, site) {
    const fail = reason => { throw productEvidenceError(`${site}: ${reason}`); };
    const page = new URL(pageUrl);
    const jsonld = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .flatMap(node => {
        try { return [JSON.parse(node.textContent)]; }
        catch (_) { return []; }
      });
    const products = jsonld.filter(item => item?.['@type'] === 'Product');
    if (products.length !== 1) fail('expected one structured product');
    const raw = products[0];
    const evidence = captureProductEvidence(jsonld);
    const facts = evidence.facts;
    if (!facts.name || !facts.sku || facts.offers.currency !== 'USD' ||
        !/^\d+(?:\.\d{1,2})?$/.test(facts.offers.price || '') || Number(facts.offers.price) <= 0)
      fail('missing title, SKU or USD offer');
    facts.category = raw.category || null;
    return {page, raw, evidence, facts, fail};
  }

  function pourMoiEvidence(document, pageUrl) {
    const {page, raw, evidence, facts, fail} = ukStorefrontEvidence(document, pageUrl, 'Pour Moi');
    let declared;
    try { declared = new URL(raw.url); }
    catch (_) { fail('missing structured product URL'); }
    const styles = page.searchParams.getAll('styleid');
    const style = styles[0] || null;
    if (page.origin !== 'https://www.pourmoiclothing.com' || page.username || page.password ||
        declared.origin !== page.origin || declared.username || declared.password ||
        declared.pathname !== page.pathname || styles.length > 1 ||
        declared.searchParams.get('styleid') !== style) fail('structured product URL differs from the visited style');
    facts.product_id = style;
    if (!facts.color?.trim()) {
      if (selectJsonLdProduct(evidence.jsonld) !== raw) fail('missing structured colour');
      const sku = facts.sku.trim();
      if (!sku) fail('missing title, SKU or USD offer');
      const separator = facts.name.lastIndexOf(' - ');
      if (separator < 0) fail('missing structured colour');
      const nameStem = facts.name.slice(0, separator).trim();
      const nameColor = facts.name.slice(separator + ' - '.length).trim();
      const title = document.title.split(/ \| Pour Moi(?:\s|$)/, 2);
      if (!nameStem || !nameColor || title.length !== 2 ||
          title[0].trim() !== `${nameStem} in ${nameColor}`) fail('missing structured colour');
      facts.name = facts.name.trim();
      facts.sku = sku;
      facts.color = nameColor;
      evidence.fact_source = 'microdata';
      evidence.microdata = {name: facts.name, sku: facts.sku, productID: style, color: nameColor,
        offers: {price: facts.offers.price, priceCurrency: facts.offers.currency},
        field_sources: {name: 'Product JSON-LD name', sku: 'Product JSON-LD sku',
          productID: 'Visited URL styleid confirmed by Product JSON-LD url',
          color: 'Product JSON-LD name suffix confirmed by the page title',
          price: 'Product JSON-LD offer price', priceCurrency: 'Product JSON-LD offer priceCurrency'}};
    }
    return evidence;
  }

  function pourMoiGallery(document, selector) {
    const urls = new Set(Array.from(document.querySelectorAll(selector), node => node.getAttribute('zoom'))
      .filter(raw => /^https:\/\/assets\.pourmoiclothing\.com\/product\/\d+\/large\/\d+_\d+\.jpe?g$/i.test(raw || '')));
    if (!urls.size) throw productEvidenceError('Pour Moi: no large product-gallery URLs');
    return [...urls];
  }

  function panacheImage(raw) {
    const match = raw?.match(/^https:\/\/cdn11\.bigcommerce\.com\/s-ofvghgrfqn\/images\/stencil\/(\d+x\d+)\/products\/(\d+)\/(\d+)\/([\w.-]+\.jpe?g)(?:\?c=1)?$/i);
    return match && {size: match[1], id: match[2], view: match[3], filename: match[4]};
  }

  function panacheEvidence(document, pageUrl) {
    const {page, raw, evidence, facts, fail} = ukStorefrontEvidence(document, pageUrl, 'Panache');
    const alternate = document.querySelector('link[rel="alternate"][hreflang="en-US"]')?.href;
    const samePdp = url => {
      try {
        const value = new URL(url);
        return value.origin === page.origin && value.pathname === page.pathname &&
          !value.username && !value.password;
      } catch (_) { return false; }
    };
    if (page.origin !== 'https://us.panache-lingerie.com' || page.username || page.password ||
        !samePdp(alternate)) fail('US alternate differs from the visited product');
    const active = document.querySelector('a.swatch.router-link-exact-active[aria-label]');
    const titleColor = facts.name.match(/ - (.+)$/)?.[1].trim();
    const color = active ? active.getAttribute('aria-label')?.trim() : titleColor;
    if (!color || (active && !samePdp(active.href)) ||
        (titleColor && titleColor.toLowerCase() !== color.toLowerCase()))
      fail('missing or conflicting selected colour');
    const lead = panacheImage(Array.isArray(raw.image) ? raw.image[0] : raw.image);
    if (!lead?.filename.startsWith(`${facts.sku}_`)) fail('structured lead image differs from the SKU');
    facts.color = color;
    facts.product_id = lead.id;
    evidence.microdata = {url: page.href, color, productID: lead.id,
      field_sources: {url: 'visited URL confirmed by US alternate',
        color: active ? 'active swatch aria-label' : 'Product JSON-LD title',
        productID: 'Product JSON-LD image path'}};
    return evidence;
  }

  function panacheGallery(document, selector, facts) {
    const views = new Map();
    const proxy = 'https://cdnb2c.panache-lingerie.com/?url=';
    for (const node of document.querySelectorAll(selector)) {
      const src = node.getAttribute('src') || '';
      if (!src.startsWith('https://panache-lingerie.com/cdn-cgi/image/') || !src.includes(proxy)) continue;
      const url = new URL(proxy + src.split(proxy)[1]).searchParams.get('url');
      const image = panacheImage(url);
      if (image?.id === facts.product_id && image.filename.startsWith(`${facts.sku}_`)) {
        const [width, height] = image.size.split('x').map(Number);
        const area = width * height;
        if (!views.has(image.view) || area > views.get(image.view).area)
          views.set(image.view, {url, area});
      }
    }
    if (!views.size) throw productEvidenceError('Panache: no product-gallery URLs for the selected SKU');
    return [...views.values()].map(view => view.url);
  }

  const nonLingerieGown = /\b(?:dressing|evening|wedding|ball|bridal) gowns?\b/i;
  const garterBelt = /\b(?:garter belts?|suspenders?|cintas? liga|pasy? do ponczoch|pasy? podwiazkow[ey])\b/i;
  function isHosiery(text) {
    return /\b(?:hosiery|pantyhose|tights|stockings?|hold ups?|socks?|skarpety|rajstop\w*|ponczoch\w*)\b/i
      .test(text.replace(/\bpasy? do ponczoch\b/gi, ''));
  }

  function ukStorefrontScope(product) {
    const normalize = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[-‐–—]/g, ' ');
    const name = normalize(product?.name);
    const text = `${normalize(product?.category)} ${name}`;
    const peignoirSet = /\bpeignoirs?\b/i.test(text) && /\bsets?\b/i.test(text);
    const nightshirt = /\bkoszul(?:k[ai]|a|e) nocn[ae]\b/i.test(text);
    if (/\b(swim\w*|bikinis?|tankinis?|beach\w*|kaftans?|sarongs?|leggings)\b/i.test(text) ||
        nonLingerieGown.test(text) ||
        /\b(p[ya]jamas?|pijamas?|pizamas?|short ?dolls?|(?:sleep|night) ?(?:shirts?|t ?shirts?|tees?))\b/i.test(text) ||
        (!peignoirSet && /\b(robes?|roup(?:aos?|oes))\b/i.test(text)) ||
        (!nightshirt && /\bkoszulk[ai]\b/i.test(text)))
      return {decision: 'exclude', reason: 'Product category or title is outside lingerie scope'};
    if (isHosiery(name))
      return {decision: 'exclude', reason: 'Hosiery is outside lingerie scope'};
    if (garterBelt.test(name) || (garterBelt.test(text) && !isHosiery(text)))
      return {decision: 'include', reason: 'Garter or suspender belt'};
    if (/\baccessories\b/i.test(text) || isHosiery(text))
      return {decision: 'exclude', reason: 'Product category or title is outside lingerie scope'};
    if (peignoirSet || nightshirt ||
        /\b(baby ?dolls?|chemises?|slips?|(?:night ?)?gowns?|night ?dress(?:es)?|negligees?|camisolas?)\b/i.test(text))
      return {decision: 'include', reason: 'Lingerie-style sleepwear'};
    if (/\b(nightwear|sleepwear)\b/i.test(text))
      return {decision: 'exclude', reason: 'Sleepwear without a lingerie style'};
    const lingerie = /\b(bras?|bralettes?|briefs?|knickers?|panties|thongs?|bodies|bodysuits?|bodyshapers?|body|shapewear|basques?|bustiers?|corsets?|brazilian|shorty)\b/i.test(text);
    return {decision: lingerie ? 'include' : 'review', reason: 'Lingerie category or product title evidence'};
  }

  function polishCatalogProduct(doc, pageUrl, config, readJsonLd) {
    const fail = reason => { throw productEvidenceError(config.domain + ' product: ' + reason); };
    const page = new URL(pageUrl);
    const canonical = doc.querySelector('link[rel="canonical"]')?.href;
    if (!canonical || page.origin !== 'https://' + config.domain ||
        !sameDocumentUrl(canonical, page.origin + page.pathname)) fail('canonical mismatch');

    const jsonld = readJsonLd();
    const products = jsonld.filter(node => node?.['@type'] === 'Product');
    if (products.length !== 1) fail('missing or ambiguous Product JSON-LD');
    const [raw] = products;
    const {facts} = captureProductEvidence(products);
    const brand = typeof raw?.brand === 'string' ? raw.brand : raw?.brand?.name || null;
    const price = Number(facts.offers.price);
    if (!facts.name || price <= 0 || !Number.isFinite(price) ||
        facts.offers.currency !== config.currency) fail('missing title or local offer');

    let color = facts.color;
    let colorSource = 'Product JSON-LD color';
    let productID = facts.product_id;
    if (config.platform === 'idosell') {
      const style = page.pathname.match(/^\/product-eng-(\d+)-[^/]+\.html$/)?.[1];
      if (!style || productID !== 'mpn:' + style) fail('style does not match English product path');
      const trait = Array.from(doc.querySelectorAll('.traits__item')).find(row =>
        row.querySelector('.traits__label')?.textContent.trim() === 'Colour');
      color = trait?.querySelector('.traits__values')?.textContent.trim() || color;
      colorSource = trait ? 'Colour trait' : colorSource;
      if ((!color || /^czarny$/i.test(color)) && /\bblack\b/i.test(facts.name)) {
        color = 'black';
        colorSource = trait ? 'Czarny Colour trait and English product title' : 'English product title';
      }
    } else if (config.platform === 'magento-gaia') {
      if (!facts.sku || !raw?.url || !sameDocumentUrl(raw.url, canonical)) fail('SKU or product URL mismatch');
      if (brand !== 'GAIA') fail('brand is outside GAIA scope');
    } else {
      const id = page.pathname.match(/^\/[^/]+,3,\d+,(\d+)$/)?.[1];
      if (!id || !facts.sku) fail('missing Comarch product ID or SKU');
      productID = id;
      color = doc.querySelector('.button-option-variants[data-selected="true"][title]')?.getAttribute('title')?.trim() || color;
      colorSource = 'selected Comarch colour option or Product JSON-LD color';
    }
    const microdata = {name: facts.name, sku: facts.sku, productID, color, brand,
      url: canonical, offers: {price: price.toFixed(2), priceCurrency: config.currency},
      field_sources: {color: color ? colorSource : 'no page colour found',
        offers: 'Product JSON-LD offers', url: 'canonical link'}};
    if (config.platform === 'idosell') microdata.mpn = productID.slice(4);
    const normalized = captureProductEvidence([], microdata);
    return {...normalized, jsonld};
  }

  function polishCatalogGallery(doc, config, pageUrl) {
    const page = new URL(pageUrl);
    const slug = page.pathname.slice(1).split(',')[0];
    const style = page.pathname.match(/^\/product-eng-(\d+)-/)?.[1];
    const urls = Array.from(doc.querySelectorAll(config.product.allImagesSelector), node => {
      const raw = node.getAttribute(config.product.galleryAttribute);
      if (!raw) throw new Error(config.domain + ' gallery: missing original URL');
      const url = new URL(raw, page.origin);
      const path = url.pathname;
      const image = path.split('/').pop();
      const valid = config.platform === 'idosell' ? style &&
        /^\/hpeciai\/[a-f0-9]+\/eng_pl_[^/]+\.(?:webp|jpe?g|png)$/i.test(path) &&
        new RegExp('-' + style + '(?:_\\d+)?\\.[a-z]+$', 'i').test(image) :
        config.platform === 'magento-gaia' ?
          /^\/media\/catalog\/product\/cache\/\d+\/image\/2000x3000\/[a-f0-9]+\/[^/]+\/[^/]+\/[^/]+\.(?:jpe?g|png|webp)$/i.test(path) :
          /^\/img\/\d+\/[^/]+$/.test(path) && (image === slug || image.replace(/\.(?:jpe?g|png|webp)$/i, '') === slug);
      if (!valid || url.origin !== 'https://' + config.domain || url.username || url.password ||
          url.search || url.hash) throw new Error(config.domain + ' gallery: invalid original URL');
      return url.href;
    });
    if (!urls.length) throw new Error(config.domain + ' gallery: no original photos');
    return [...new Set(urls)];
  }

  const lingerieShapewear = /\b(?:bodies|body|bodysuits?|corsets?|gorset\w*|waist cinchers?|pasy? wyszczuplajace)\b/i;

  function polishCatalogScope(product) {
    const normalize = value => String(value || '').toLowerCase().normalize('NFD')
      .replace(/\p{M}/gu, '').replace(/ł/g, 'l').replace(/[-_‐–—]/g, ' ');
    const name = normalize(product?.name);
    const category = normalize(product?.category);
    const text = name + ' ' + category;
    if (/(?:kapielow|plazow|swim|\bbikini (?:tops?|bottoms?)\b|meski|dzieciec|przedluz|plyn do)/.test(text))
      return {decision: 'exclude', reason: 'swim or other out-of-scope product'};
    if (isHosiery(name))
      return {decision: 'exclude', reason: 'hosiery is outside lingerie scope'};
    if (nonLingerieGown.test(text) ||
        /\b(?:pid?zam\w*|pajamas?|pyjamas?|short\s*dolls?|szlafrok\w*|robes?|sleep shirts?|(?:t |sleep )?tees?|t shirts?)\b/.test(name))
      return {decision: 'exclude', reason: 'out-of-scope sleepwear'};
    if (garterBelt.test(name) || (garterBelt.test(category) && !isHosiery(category)))
      return {decision: 'include', reason: 'garter or suspender belt'};
    if (/(?:akcesori|\baccessories\b)/.test(text) || isHosiery(text))
      return {decision: 'exclude', reason: 'accessories or hosiery are outside lingerie scope'};
    const peignoir = /\b(?:peniuar\w*|peignoir\w*)\b/.test(name);
    const peignoirSet = peignoir && /\b(?:sets?|komplet\w*|zestaw\w*)\b/.test(name);
    const lingerieSleep = /\b(?:babydolls?|chemises?|slips?|(?:night ?)?gowns?|nightdress(?:es)?|negligees?|halka|halki)\b/.test(name) || /\bkoszul\w*\b.*\bnocn\w*\b/.test(name);
    if (lingerieSleep || peignoirSet)
      return {decision: 'include', reason: 'lingerie-style sleepwear product'};
    if (peignoir || /\bkoszulk\w*\b/.test(name))
      return {decision: 'exclude', reason: 'standalone peignoir or plain sleep shirt'};
    if (lingerieShapewear.test(name) ||
        /(?:biustonosz|figi|majtki|stringi|brazylian|\b(?:bras?|briefs?|thongs?|panties|body|bodysuits?)\b)/.test(text))
      return {decision: 'include', reason: 'lingerie product'};
    return {decision: 'review', reason: 'unclear product category'};
  }

  function ewaSwimCategoryLink(anchor, origin) {
    const url = new URL(anchor.href);
    return url.origin === origin && /^\/eng_m_SWIMWEAR(?:_|-)/i.test(url.pathname);
  }

  function ewaListingCategories(doc, categoryId) {
    const categories = new Map();
    for (const script of doc.scripts) {
      const match = script.textContent.trim().match(/^gtag\(\s*["']event["'],\s*["']view_item_list["'],\s*(\{.*\})\s*\);?$/s);
      if (!match) continue;
      let listing;
      try { listing = JSON.parse(match[1]); } catch (_) { continue; }
      if (String(listing?.item_list_id) !== categoryId || !Array.isArray(listing.items)) continue;
      for (const item of listing.items) {
        const id = String(item?.item_id);
        if (!/^\d+$/.test(id)) continue;
        const category = [item.item_category, item.item_category2].filter(value => typeof value === 'string').join(' ');
        categories.set(id, [categories.get(id), category].filter(Boolean).join(' / '));
      }
    }
    return categories;
  }

  function ewaListing(doc, pageUrl, config) {
    const page = new URL(pageUrl);
    const id = page.pathname.match(/^\/eng_m_(?:BRAS_ALL-(189)|BRIEFS_All-Briefs-(203)|ACCESSORIES_SHAPEWEAR(?:-(172)|_BABYDOLLS-(161)))\.html$/)
      ?.slice(1).find(Boolean);
    const fail = reason => { throw new Error('Ewa Michalak listing: ' + reason); };
    if (!id || page.origin !== 'https://' + config.domain || page.username || page.password ||
        page.hash || (page.search && !/^\?counter=[1-9]\d*$/.test(page.search)))
      fail('unsupported English category or page');
    const offset = Number(page.searchParams.get('counter') || 0);
    const grid = doc.querySelector('#search[data-node_id]');
    if (grid?.getAttribute('data-node_id') !== id) fail('category grid does not match URL');
    const categories = ewaListingCategories(doc, id);
    const cards = Array.from(doc.querySelectorAll(config.listing.productLinkSelector), anchor => {
      const card = anchor.closest('.product[data-product_id][data-product_page]');
      const url = new URL(anchor.href);
      const product = url.pathname.match(/^\/product-eng-(\d+)-[^/]+\.html$/);
      const card_text = anchor.textContent.trim();
      if (!product || url.origin !== page.origin || url.username || url.password || url.search || url.hash ||
          product[1] !== card?.getAttribute('data-product_id') ||
          card.getAttribute('data-product_page') !== String(offset) || !card_text)
        fail('product card does not match the current page');
      const hasSwimLink = Array.from(card.querySelectorAll('a[href]'))
        .some(link => ewaSwimCategoryLink(link, page.origin));
      return {url: url.href, card_text, category: hasSwimLink ? 'Swimwear' : categories.get(product[1])};
    });
    if (!cards.length || new Set(cards.map(card => card.url)).size !== cards.length)
      fail('missing or duplicate product cards');

    const pagination = doc.querySelector('#paging_setting_bottom');
    const pager = pagination?.querySelector('.pagination');
    const nextLink = doc.querySelector(config.listing.pagination.nextSelector);
    const next = nextLink ? new URL(nextLink.href) : null;
    let totalPages = 1;
    let displayedTotal = null;
    if (pager) {
      const number = key => Number(pager.getAttribute('data-' + key));
      displayedTotal = number('total');
      const size = number('portions');
      if (!Number.isSafeInteger(displayedTotal) || !Number.isSafeInteger(size) || size < 1)
        fail('invalid product total or page size');
      totalPages = Math.ceil(displayedTotal / size);
      const from = offset * size + 1;
      const to = Math.min(from + size - 1, displayedTotal);
      if (offset >= totalPages || number('from') !== from || number('to') !== to ||
          cards.length !== to - from + 1 ||
          pager.querySelector('.pagination__element.--active')?.textContent.trim() !== String(offset + 1) ||
          !!next !== (offset + 1 < totalPages))
        fail('pager and product range do not match the current page');
    } else if (!pagination || offset || next || pagination.querySelector('.s_paging__item.--portions')) {
      fail('pagination evidence is missing');
    }
    if (next && (next.origin !== page.origin || next.username || next.password ||
        next.pathname !== page.pathname || next.search !== '?counter=' + (offset + 1) || next.hash))
      fail('unexpected next page');

    const selected = cards.filter(({card_text, category}) => {
      const name = card_text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[-‐–—]/g, ' ');
      return polishCatalogScope({name, category}).decision === 'include' &&
        (id !== '172' || lingerieShapewear.test(name));
    }).map(({url, card_text}) => ({url, card_text}));
    return {cards: selected, products: selected.map(card => card.url), next: next?.href || null,
      end: {type: 'page-count', current: offset + 1, total: totalPages},
      filteredEmpty: selected.length === 0, visibleCount: cards.length, displayedTotal};
  }

  function gaiaListing(doc, pageUrl, config) {
    const page = new URL(pageUrl);
    if (page.origin !== 'https://' + config.domain ||
        !/^\/(?:biustonosz|majtki|odziez\/body|na-noc\/koszule-nocne)\/filtr\/marka-1\/gaia-1\/$/.test(page.pathname) ||
        (page.search && !/^\?p=[1-9]\d*$/.test(page.search)))
      throw new Error('GAIA discovery requires a supported GAIA-filtered category');
    const sleepCategory = page.pathname.startsWith('/na-noc/');
    const cards = Array.from(doc.querySelectorAll(config.listing.productLinkSelector), anchor => {
      const card = anchor.closest('.product-list-item');
      const brand = card.querySelector('span.brand')?.textContent.trim();
      if (brand !== 'GAIA') throw new Error('GAIA discovery: grid does not match the GAIA brand filter');
      const url = new URL(anchor.href);
      if (url.origin !== page.origin || !/^\/[^/]+$/.test(url.pathname) || url.search || url.hash)
        throw new Error('GAIA discovery: invalid product link');
      const card_text = anchor.getAttribute('title') || '';
      return {url: url.href, card_text};
    }).filter(card => {
      const decision = polishCatalogScope({name: card.card_text}).decision;
      return decision === 'include' || (!sleepCategory && decision === 'review');
    });
    const nextLink = doc.querySelector(config.listing.pagination.nextSelector);
    const next = nextLink ? new URL(nextLink.href) : null;
    const current = Number(page.searchParams.get('p') || 1);
    const active = doc.querySelector('.pager-container .pagination li.active > a');
    const matchesPage = Number(active?.textContent.trim()) === current;
    if (next && (!matchesPage || next.origin !== page.origin || next.pathname !== page.pathname ||
        next.search !== '?p=' + (current + 1) || next.hash))
      throw new Error('GAIA discovery: unexpected next page');
    const last = doc.querySelector(config.listing.endCheck.selector);
    return {cards, products: cards.map(card => card.url), next: next?.href || null,
      end: {type: 'explicit', present: matchesPage && !!last && !next}};
  }

  function vtexBrScope(product) {
    const normalize = value => String(value || '').normalize('NFD').replace(/\p{M}/gu, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const name = normalize(product?.name);
    const category = normalize(product?.category);
    const text = `${name} ${category}`;
    const result = (decision, category) => ({decision, category, reason: `VTEX BR product evidence: ${category}`});

    // "Calcinha biquíni" is also a common underwear cut.
    const swim = text.replace(/\bcalcinhas? (?:fio )?biquinis?\b/g, '');
    const beachBottom = /\bcalcinhas? biquinis?\b/.test(text) &&
      /\b([0-9]?hr[a-z]*\d+|lacinho estampa)\b/.test(text);
    if (beachBottom || /\b(biquinis?|maios?|sungas?|sungao|praia|triquini|swimwear|swimsuits?|top cortininha.*calcinha lacinho)\b/.test(swim))
      return result('exclude', 'swim');
    if (/\b(resort|[0-9]?hr[a-z]*\d+|said[as]+ de praia)\b/.test(text))
      return result('exclude', 'resort');
    if (/\b(cuecas?|masculin[oa]s?|infanti[ls]|meninos?|meninas?)\b/.test(text))
      return result('exclude', 'men or children');
    const lingerieSleep = /\b(camisolas?|baby ?dolls?|chemises?|slips?|(?:night ?)?gowns?|night ?dress(?:es)?|negligees?|peignoirs?)\b/;
    const casualSleep = /\b(pijamas?|pajamas?|pyjamas?|short ?dolls?|night ?shirts?|sleep (?:shirts?|tees?|t shirts?)|(?:camisas?|camisetas?|camisetes?|kits?) de dormir)\b/;
    const robe = /\b(robes?|roupao|roupoes)\b/;
    // A leading garment name takes precedence over a collection name in the slug.
    // A camisola and robe sold as one set is a peignoir-style set.
    const namedLingerieSleep = name.match(lingerieSleep);
    const gown = /\bgowns?\b/;
    if (nonLingerieGown.test(text) || (casualSleep.test(name) && namedLingerieSleep?.index !== 0) ||
        (robe.test(name) && (!namedLingerieSleep || gown.test(namedLingerieSleep[0]))))
      return result('exclude', 'sleepwear');
    if (isHosiery(name) || /\bmeias?(?! taca)\b/.test(name))
      return result('exclude', 'accessories');
    if (namedLingerieSleep) return result('include', 'lingerie sleepwear');
    if (garterBelt.test(name) || (garterBelt.test(category) && !isHosiery(category)))
      return result('include', 'garter belts');
    if (/\b(acessorios?|extensor|alcas? conectoras?|ligas?|meias?(?! taca)|pantufas?|protetor|body tape|fashion tape|body chain|presilhas?|piranha.*hair|fita|realcador.*adesivo|bojos? (?:avulsos?|pad))\b/.test(text))
      return result('exclude', 'accessories');
    if (/\b(shapewear|modelador(?:a|as|es)?|segunda pele)\b/.test(text))
      return result('include', 'shapewear');
    if (/\b(fitness|legging|esportivo|[0-9]?hf[a-z]*\d+)\b/.test(text))
      return result('exclude', 'activewear');
    if (/\b(sacolas?|bolsas?|necessaire|garrafas?|viseiras?|bones?|sandalias?|mascaras?|livros?|berloques?|malas?|copos?|cintos?|vibrador(?:es)?|esmaltes?|velas?|locao|calda|oleo|sugador|lubrificante|home spray)\b/.test(text))
      return result('exclude', 'other merchandise');
    // Merchandising categories can combine pajamas and camisolas. Use the title for those.
    const categoryLingerieSleep = lingerieSleep.test(category);
    const categoryCasualSleep = casualSleep.test(category) || robe.test(category);
    if (isHosiery(category)) return result('exclude', 'accessories');
    if (categoryLingerieSleep && !categoryCasualSleep) return result('include', 'lingerie sleepwear');
    if (categoryCasualSleep && !categoryLingerieSleep) return result('exclude', 'sleepwear');
    if (/^conjunto\b/.test(name) && /\bsutias?\b/.test(name))
      return result('include', 'lingerie sets');
    if (/^conjunto\b/.test(name))
      return result('review', 'unclear');
    if (/\b(calcinhas?|anagua)\b/.test(text))
      return result('include', 'briefs and slips');
    if (/\bsutias?\b/.test(text) || /^top\b.*\b(bojo|renda|microfibra)\b/.test(name))
      return result('include', 'bras and bralettes');
    if (/^(bodys?|corpetes?|corsets?)\b/.test(name))
      return result('include', 'bodies and corsets');
    if (/^(?:mini )?(calca|shorts?|bermuda|camiseta|t shirt|jaqueta|blusa|vestido|camisa|saia|macaquinho|cardigan|casaco|macacao|kimono)\b/.test(name))
      return result('exclude', 'clothing');
    return result('review', 'unclear');
  }

  function vtexBrPassiveCaptchaBadge(frame) {
    if (frame.tagName !== 'IFRAME' || !frame.closest('.grecaptcha-badge .grecaptcha-logo') ||
        frame.getAttribute('role') !== 'presentation') return false;
    let url;
    try { url = new URL(frame.getAttribute('src')); } catch (_) { return false; }
    return url.origin === 'https://www.google.com' && !url.username && !url.password &&
      url.pathname === '/recaptcha/enterprise/anchor';
  }

  function vtexBrReadProduct(document, pageUrl, config, jsonld, includeImages = false) {
    const hope = config.domain === 'www.hopeoficial.com.br';
    const fail = reason => { throw productEvidenceError(`VTEX BR product: ${reason}`); };
    const url = new URL(pageUrl);
    const slug = url.pathname.match(/^\/([a-z0-9-]+)\/p$/i)?.[1];
    const canonical = document.querySelector('link[rel="canonical"]')?.href;
    const sameProduct = raw => {
      if (typeof raw !== 'string' || !raw) return false;
      try { return new URL(raw, url).href === url.origin + url.pathname; } catch (_) { return false; }
    };
    if (!slug || url.origin !== `https://${config.domain}` || url.username || url.password ||
        (document.documentElement.lang || '').toLowerCase() !== 'pt-br' || !sameProduct(canonical))
      fail('missing matching Brazilian canonical PDP');
    const assetOrigin = `https://${hope ? 'hopelingerie' : 'loungerieqa'}.vtexassets.com`;
    const asset = (raw, original) => {
      let image;
      try { image = new URL(raw); } catch (_) { fail('invalid gallery URL'); }
      const match = image.pathname.match(original
        ? /^\/arquivos\/ids\/(\d+)\/[^/]+\.(?:jpe?g|png|webp|avif)$/i
        : /^\/arquivos\/ids\/(\d+)-(\d+)-auto$/i);
      if (image.origin !== assetOrigin || image.username || image.password || image.hash || !match)
        fail('invalid gallery asset');
      return {id: match[1], width: Number(match[2] || 0), url: image.href};
    };
    const text = value => typeof value === 'string' ? value.trim() : '';
    const colorFrom = (...choices) => choices.map(text).find(Boolean) || null;
    const json = script => {
      try { return JSON.parse(script?.textContent); } catch (_) { fail('missing or invalid product data'); }
    };
    const ld = jsonld.find(row => row?.['@type'] === 'Product' && sameProduct(row['@id']));
    let facts, category, images = [];
    if (hope) {
      const state = json(document.querySelector(config.product.dataSelector)?.content.querySelector('script'));
      const product = state?.[`Product:${slug}`];
      const sku = text(ld?.sku);
      if (!product?.productId || product.linkText !== slug || !/^\d+$/.test(sku))
        fail('HOPE product or default SKU differs from PDP');
      const colorProperties = (product.properties || []).map(ref => state[ref.id]);
      const color = colorFrom(...['Cor em Atributo de Produto', 'Cor'].map(name =>
        colorProperties.find(property => property?.name === name)?.values?.json?.[0]));
      const offers = ld.offers;
      const amount = offers?.offers?.find(offer => offer.sku === sku)?.price ?? offers?.price;
      facts = {name: text(product.productName), sku, product_id: String(product.productId), color,
        offers: {price: amount, currency: offers?.priceCurrency}};
      category = product.categories?.json?.join(' / ') || text(ld.category);
      if (includeImages) {
        const item = (product.items || []).map(ref => state[ref.id])
          .find(row => row && /^\d+$/.test(row.itemId) && Number(row.itemId) === Number(sku));
        const originals = item?.images?.map(ref => asset(state[ref.id]?.imageUrl, true)) || [];
        if (!originals.length) fail('HOPE default SKU gallery is missing');
        const renditions = new Map();
        for (const node of document.querySelectorAll(config.product.allImagesSelector)) {
          const paths = (node.getAttribute('srcset') || '').split(',').map(entry => entry.trim().split(/\s+/)[0]);
          for (const raw of [...paths, node.getAttribute('src')].filter(Boolean)) {
            // The data-bound originals below also cover original-form or absent srcset.
            if (!/\/ids\/\d+-\d+-auto(?:\?|$)/.test(raw)) continue;
            const candidate = asset(raw, false);
            const previous = renditions.get(candidate.id);
            if (!previous || candidate.width > previous.width) renditions.set(candidate.id, candidate);
          }
        }
        images = originals.map(original => renditions.get(original.id) || original);
      }
    } else {
      const next = json(document.querySelector(config.product.dataSelector));
      const product = next?.props?.pageProps?.data?.product;
      const group = product?.isVariantOf;
      const sku = text(product?.sku);
      if (!sameProduct(product?.seo?.canonical) || !group?.productGroupID || !sku ||
          String(product.id) !== sku || (ld && text(ld.sku) !== sku))
        fail('Loungerie product or default SKU differs from PDP');
      const specifications = (product.specificationGroups || []).flatMap(group => group.specifications || []);
      const color = colorFrom(specifications.find(spec => spec.name === 'Nome da Cor - Hover')?.values?.[0],
        product.similars?.find(row => row.linkText === slug)?.nome);
      const price = product.offers?.offers?.[0]?.price;
      facts = {name: text(group.name), sku, product_id: String(group.productGroupID), color,
        offers: {price, currency: product.offers?.priceCurrency}};
      category = (product.breadcrumbList?.itemListElement || []).slice(0, -1).map(row => row.name).join(' / ');
      if (includeImages) {
        const reference = text(product.productReference).match(/^(\d{2})\.(\d{2})\.(\d{4})_(\d+)$/);
        const colorCode = reference && reference.slice(1, 4).join('') + '_' + reference[4];
        images = (product.image || []).map(row => {
          const image = asset(row.url, true);
          const imageCode = new URL(image.url).pathname.split('/').pop().match(/^(\d{8}_\d+)_\d+[-.]/)?.[1];
          if (colorCode && imageCode && colorCode !== imageCode) fail('Loungerie gallery belongs to a different style or color');
          return image;
        });
      }
    }
    const price = facts.offers.price;
    if (!facts.name || facts.offers.currency !== 'BRL' || !['number', 'string'].includes(typeof price) ||
        !/^\d+(?:\.\d+)?$/.test(String(price)) || !Number.isFinite(Number(price)))
      fail('missing product name or BRL price');
    facts.offers.price = String(price);
    if (includeImages && !images.length) fail('primary gallery missing');
    const unique = new Map();
    for (const image of images) {
      if (!unique.has(image.id)) unique.set(image.id, image.url);
    }
    return {facts, category, images: [...unique.values()]};
  }

  function vtexBrProductEvidence(document, pageUrl, config, readJsonLd) {
    const jsonld = readJsonLd();
    const {facts, category} = vtexBrReadProduct(document, pageUrl, config, jsonld);
    const microdata = {name: facts.name, sku: facts.sku, productID: facts.product_id, color: facts.color,
      offers: {price: facts.offers.price, priceCurrency: facts.offers.currency}, category,
      field_sources: config.product.fieldSources};
    return {...captureProductEvidence(jsonld, microdata), facts, fact_source: 'microdata'};
  }

  function primaDonnaId(value) {
    try {
      const url = new URL(value);
      if (url.origin !== 'https://www.primadonna.com' || url.username || url.password) return null;
      return url.pathname.match(/^\/en-us\/p\/[^/]+-(\d{7}[A-Z0-9]{3})$/)?.[1] || null;
    } catch (_) { return null; }
  }

  function primaDonnaSameProduct(a, b) {
    const id = primaDonnaId(a);
    return !!id && id === primaDonnaId(b);
  }

  function primaDonnaListingState(doc, current, cards, queryIds) {
    const states = [];
    for (const script of doc.scripts) {
      const match = script.textContent.trim().match(/^self\.__next_f\.push\((\[1,[\s\S]*\])\);?$/);
      if (!match) continue;
      let text;
      try { text = JSON.parse(match[1])[1]; } catch (_) { continue; }
      if (!text.includes('"filters":"categoryPageId:\\"Lingerie\\""')) continue;
      for (const part of text.matchAll(/"nbHits":(\d+),"hitsPerPage":(\d+),"index":"prod_pd-us_en-us","page":0,"nbPages":(\d+)/g)) {
        const query = text.slice(part.index + part[0].length, part.index + part[0].length + 4000).match(/"queryID":"([^"]+)"/);
        states.push({total: Number(part[1]), size: Number(part[2]), pages: Number(part[3]), queryId: query?.[1]});
      }
    }
    const state = states[0];
    const batchCounts = new Map();
    for (const id of queryIds) batchCounts.set(id, (batchCounts.get(id) || 0) + 1);
    const main = doc.querySelector('main#maincontent');
    const button = main?.querySelector('button[data-qa="show-more-button"]');
    const valid = states.length === 1 && state.size === 36 && state.pages === Math.ceil(state.total / state.size) &&
      current <= state.pages && queryIds[0] === state.queryId && batchCounts.size === current &&
      [...batchCounts.values()].every((count, index) => count === Math.min(state.size, state.total - index * state.size)) &&
      cards.length === Math.min(current * state.size, state.total) &&
      (current === state.pages ? !button : !!button && !button.disabled);
    return {settled: !!valid, terminal: !!valid && current === state.pages,
      total: state?.total ?? null, batches: batchCounts.size, pages: state?.pages ?? null,
      reason: valid ? null : 'Prima Donna grid does not reconcile with initial Algolia state and load-more control'};
  }

  function sarrieriListingState(doc, url, current, cards) {
    const control = doc.querySelector('collection-load-more');
    const button = control?.querySelector('button.js-btn-load-more');
    const pager = doc.querySelector('nav.pagination[aria-label="Pagination"]');
    const numbered = [...(pager?.querySelectorAll('[aria-label^="Page "]') || [])].map(node =>
      Number(node.getAttribute('aria-label').match(/^Page (\d+)$/)?.[1])).filter(Number.isSafeInteger);
    const last = Math.max(0, ...numbered);
    let next = null;
    try { next = new URL(button?.getAttribute('data-href'), url.href); } catch (_) {}
    const hidden = control?.classList.contains('hidden') === true;
    const valid = !!doc.querySelector('#product-grid') && !!button && !button.disabled &&
      next?.origin === url.origin && next.pathname === url.pathname && current <= last &&
      Number(next.searchParams.get('page')) === (hidden ? current : current + 1) &&
      (hidden ? current === last && cards.length > (current - 1) * 36 && cards.length <= current * 36 :
        current < last && cards.length === current * 36);
    return {settled: !!valid, terminal: !!valid && hidden, pages: last,
      reason: valid ? null : 'Sarrieri grid does not match the load-more control and pager'};
  }

  function cumulativeListing(doc, pageUrl, config) {
    const url = new URL(pageUrl);
    const {path, parameter} = config.listing.pagination;
    if (url.origin !== 'https://' + config.domain || url.pathname !== path ||
        [...url.searchParams.keys()].some(key => key !== parameter) || url.searchParams.getAll(parameter).length > 1)
      throw new Error('Unexpected US lingerie listing URL');
    const current = Number(url.searchParams.get(parameter) || 1);
    if (!Number.isSafeInteger(current) || current < 1) throw new Error('Invalid listing page');
    const queryIds = [];
    const cards = [...doc.querySelectorAll(config.listing.productLinkSelector)].map(node => {
      const product = new URL(node.href);
      const productId = primaDonnaId(product.href);
      if (product.origin !== url.origin || product.username || product.password ||
          !(config.domain === 'www.primadonna.com' ? productId && productId === node.closest('article[data-qa="product-card"]')?.getAttribute('data-qa-product-id') :
            /^\/en-us\/products\/[^/]+$/.test(product.pathname)))
        throw new Error('Invalid US product link');
      queryIds.push(product.searchParams.get('queryID'));
      product.search = ''; product.hash = '';
      return {url: product.href, card_text: node.textContent.replace(/\s+/g, ' ').trim() || node.getAttribute('aria-label') || ''};
    });
    const products = [...new Set(cards.map(card => card.url))];
    const state = config.domain === 'www.primadonna.com'
      ? primaDonnaListingState(doc, current, cards, queryIds)
      : sarrieriListingState(doc, url, current, cards);
    if (!cards.length || products.length !== cards.length || config.domain === 'www.primadonna.com' &&
        (queryIds.some(id => !id) || new Set(products.map(primaDonnaId)).size !== products.length))
      state.settled = state.terminal = false;
    url.searchParams.set(parameter, String(current + 1));
    return {products, cards, next: state.settled && !state.terminal ? url.href : null,
      end: {type: 'cumulative-grid', current, ...state}};
  }

  function primaryMediaUrl(raw, base, pattern) {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !pattern.test(url.href)) throw productEvidenceError('Invalid primary media URL');
    return url.href;
  }

  function primaDonnaDecember(doc, pageUrl, _config, readJsonLd) {
    const fail = reason => { throw productEvidenceError('Prima Donna: ' + reason); };
    const canonical = doc.querySelector('link[rel=canonical]')?.href;
    const id = primaDonnaId(canonical);
    if (!id || !primaDonnaSameProduct(pageUrl, canonical) || new URL(canonical).search || new URL(canonical).hash)
      fail('US canonical identity mismatch');
    const jsonld = readJsonLd();
    const legacy = doc.querySelectorAll('script#__NEXT_DATA__');
    if (legacy.length) {
      if (legacy.length !== 1) fail('ambiguous legacy product data');
      const {facts, images} = vandeveldeProduct(JSON.parse(legacy[0].textContent), canonical);
      return {microdata: {name: facts.name, sku: facts.sku, productID: facts.product_id, color: facts.color,
        offers: {price: facts.offers.price, priceCurrency: facts.offers.currency}, category: facts.category},
        jsonld, images, videos: [], videoGaps: []};
    }
    if (doc.querySelector('meta[property="og:locale"]')?.content !== 'en-us') fail('US locale mismatch');
    const groups = jsonld.filter(group => group?.['@type'] === 'ProductGroup' && group.productGroupID === id.slice(0, 7));
    if (groups.length !== 1) fail('missing or ambiguous ProductGroup');
    const group = groups[0];
    const variants = (group.hasVariant || []).filter(item => item.productID === id);
    if (variants.length !== 1) fail('missing or ambiguous current variant');
    const variant = variants[0];
    const variantUrl = new URL(variant.url);
    if (variantUrl.origin !== new URL(canonical).origin || variantUrl.username || variantUrl.password ||
        variantUrl.search || variantUrl.hash || '/en-us/p' + variantUrl.pathname !== new URL(canonical).pathname ||
        variant.inProductGroupWithID !== group.productGroupID) fail('variant URL mismatch');
    if (!variant.color?.trim() || !group.name?.trim() || variant.offers?.priceCurrency !== 'USD' ||
        !Number.isFinite(variant.offers.price) || variant.offers.price < 0) fail('missing color, name or USD price');
    const selected = [...doc.querySelectorAll('[data-qa="colors-item"][aria-pressed="true"]')];
    const swatch = selected[0]?.closest('a');
    if (selected.length !== 1 || !primaDonnaSameProduct(swatch?.href, canonical) ||
        swatch.getAttribute('aria-label') !== variant.color ||
        doc.querySelector('[data-qa="style-color"]')?.textContent.trim() !== variant.color ||
        doc.querySelector('meta[property="og:url"]')?.content !== canonical)
      fail('selected color differs from canonical product');
    const gallery = doc.querySelector('[data-sentry-element="ProductImagesContainer"]');
    if (!gallery || !Array.isArray(group.image) || !group.image.length) fail('missing primary gallery');
    const pattern = /^https:\/\/(?:images\.ctfassets\.net|media\.lingeriestyling\.com)\//;
    const imageUrl = raw => primaryMediaUrl(raw, canonical, pattern);
    const mediaKey = raw => {
      const url = new URL(imageUrl(raw));
      if (url.hostname === 'images.ctfassets.net')
        for (const key of ['fit', 'fm', 'q', 'w', 'h']) url.searchParams.delete(key);
      else if (url.hostname === 'media.lingeriestyling.com' && url.pathname.startsWith('/eservices/'))
        for (const key of ['fit', 'fm', 'q', 'w']) url.searchParams.delete(key);
      url.searchParams.sort();
      return url.href;
    };
    const variantMediaKeys = item => (Array.isArray(item.image) ? item.image :
      typeof item.image === 'string' ? [item.image] : []).map(mediaKey);
    const images = group.image.map(imageUrl);
    const imageKeys = new Set(images.map(mediaKey));
    const selectedKeys = new Set(variantMediaKeys(variant));
    if (!group.name.trim().toLowerCase().endsWith(' ' + variant.color.trim().toLowerCase()) || !selectedKeys.size ||
        ![...selectedKeys].every(key => imageKeys.has(key)))
      fail('ProductGroup gallery does not bind the current color variant');
    const rendered = [...gallery.querySelectorAll('img[srcset]:not([alt="Video | Primadonna"])')].map(img => {
      const raw = img.getAttribute('srcset').trim().split(/\s+/)[0];
      return mediaKey(raw);
    });
    const hero = primaryMediaUrl(doc.querySelector('meta[property="og:image"]')?.content, canonical, pattern);
    const heroKey = mediaKey(hero);
    const distinctRendered = [...new Set(rendered)];
    const matches = distinctRendered.filter(url => imageKeys.has(url));
    const heroPresent = distinctRendered.includes(heroKey);
    const requiredMatches = Math.min(2, imageKeys.size);
    // Some colour pages show only coordinated-set photos. Require the first
    // visible photo and the absent hero to belong to the selected variant.
    const otherColors = new Set(group.hasVariant.filter(item => item.productID !== id).flatMap(variantMediaKeys));
    const selectedSetGallery = !heroPresent && selectedKeys.has(heroKey) &&
      selectedKeys.has(distinctRendered[0]) && !otherColors.has(distinctRendered[0]) &&
      matches.length >= 3 && matches.length === distinctRendered.length &&
      [...gallery.querySelectorAll('img:not([alt="Video | Primadonna"]), picture source[srcset]')].every(node => {
        // A Brightcove poster's <source> siblings are not product photos.
        if (node.tagName === 'SOURCE' && node.parentElement.tagName === 'PICTURE') {
          const siblings = node.parentElement.querySelectorAll(':scope > img');
          if (siblings.length === 1 && siblings[0].alt === 'Video | Primadonna') return true;
        }
        const candidates = (node.getAttribute('srcset') || '').split(',').map(s => s.trim().split(/\s+/)[0]);
        const urls = [node.currentSrc, node.getAttribute('src'), ...candidates].filter(Boolean);
        return urls.length > 0 && urls.every(url => distinctRendered.includes(mediaKey(url)));
      });
    if ((!heroPresent && !selectedSetGallery) || matches.length < requiredMatches)
      // Attach units to counts so 403/429 image counts cannot look like HTTP denial codes.
      fail(`rendered gallery does not match ProductGroup and canonical hero (hero_present=${Number(heroPresent)}, ` +
        `matches=${matches.length}img, required=${requiredMatches}img, rendered=${distinctRendered.length}img)`);
    const styleColor = new RegExp(`(^|[^0-9])${id.slice(0, 7)}-([a-z_]+)`, 'i');
    const colorTag = raw => new URL(raw).pathname.split('/').pop().match(styleColor)?.[2].toLowerCase();
    const heroTag = colorTag(hero);
    const heroBound = imageKeys.has(heroKey) || distinctRendered[0] === heroKey ||
      (heroTag && images.some(image => colorTag(image) === heroTag));
    const boundKeys = new Set(imageKeys);
    if (heroBound) boundKeys.add(heroKey);
    if ([...boundKeys, ...distinctRendered].some(key => otherColors.has(key) && !selectedKeys.has(key)))
      fail('gallery contains another variant image without selected-variant sharing evidence');
    const boundImages = selectedSetGallery
      ? [...new Set(images.filter(url => distinctRendered.includes(mediaKey(url))))]
      : [...new Set(heroBound ? [hero, ...images] : images)];
    const unbound = distinctRendered.filter(url => !boundKeys.has(url));
    const videos = [];
    const videoGaps = [];
    for (const node of gallery.querySelectorAll('video[data-video-id], video-js[data-video-id]')) {
      const video_id = node.dataset.videoId;
      const poster_url = node.getAttribute('poster') || node.querySelector('video')?.getAttribute('poster') || null;
      const prior = videoGaps.find(gap => gap.video_id === video_id);
      if (prior) prior.poster_url ||= poster_url;
      else videoGaps.push({provider: 'brightcove', video_id, poster_url, reason: 'no evidenced direct MP4 rendition'});
    }
    if (!videoGaps.length && gallery.querySelector('img[alt="Video | Primadonna"]'))
      videoGaps.push({provider: 'brightcove', video_id: null, reason: 'primary video poster without bound video ID'});
    const microdata = {name: group.name, productID: id, sku: group.productGroupID, color: variant.color,
      offers: {price: String(variant.offers.price), priceCurrency: 'USD'}, category: group.category?.join(' / '),
      url: canonical, unbound_rendered_images: unbound};
    return {microdata, jsonld, images: boundImages, videos, videoGaps};
  }

  function sarrieriProduct(doc, pageUrl, _config, readJsonLd) {
    const fail = reason => { throw productEvidenceError('Sarrieri: ' + reason); };
    const canonical = doc.querySelector('link[rel=canonical]')?.href;
    const page = new URL(pageUrl);
    const script = doc.querySelector('script#back-in-stock-helper')?.textContent || '';
    const match = script.match(/_BISConfig\.product\s*=\s*(\{[^\n]*\})\s*;/);
    let product;
    try { product = JSON.parse(match?.[1]); } catch (_) { fail('missing primary product JSON'); }
    if (page.origin !== 'https://sarrieri.com' || page.pathname !== '/en-us/products/' + product.handle ||
        canonical !== page.origin + page.pathname || !Number.isSafeInteger(product.id)) fail('US canonical identity mismatch');
    const currencies = [...doc.scripts].flatMap(node => [...node.textContent.matchAll(/Shopify\.currency\s*=\s*(\{[^}]+\})/g)])
      .map(match => { try { return JSON.parse(match[1]).active; } catch (_) { return null; } });
    if (!currencies.length || currencies.some(currency => currency !== 'USD') ||
        doc.querySelector('meta[property="og:price:currency"]')?.content !== 'USD' ||
        Number(doc.querySelector('meta[property="og:price:amount"]')?.content) !== product.price / 100) fail('USD price mismatch');
    const index = product.options?.indexOf('Color');
    const colors = new Set(product.variants?.map(variant => variant.options?.[index]));
    if (index < 0 || colors.size !== 1 || ![...colors][0]?.trim()) fail('ambiguous color identity');
    if (!product.title?.trim() || !Number.isSafeInteger(product.price) || product.price < 0 ||
        !doc.querySelector('product-media') || !Array.isArray(product.media)) fail('missing price or primary media');
    const color = [...colors][0];
    const selected = [...doc.querySelectorAll('input[name="options[Color]"]:checked')];
    const label = doc.querySelector('[data-option-name="Color"] [data-label]')?.cloneNode(true);
    label?.querySelectorAll('small').forEach(note => note.remove());
    if (selected.length !== 1 || selected[0].value !== color ||
        label?.textContent.trim() !== color)
      fail('selected color differs from product JSON');
    const pattern = /^https:\/\/sarrieri\.com\/cdn\/shop\/files\//;
    const imageMedia = product.media.filter(item => item?.media_type === 'image');
    const images = imageMedia.map(item => primaryMediaUrl(item.src, canonical, pattern));
    const imageById = new Map(imageMedia.map((item, index) => [String(item.id), images[index]]));
    if (!images.length || imageById.size !== images.length) fail('primary media images missing or ambiguous');
    const observed = new Set();
    const slides = doc.querySelectorAll('product-media .swiper-slide[data-media-id][data-media-type="image"]');
    for (const slide of slides) {
      const expected = imageById.get(slide.dataset.mediaId);
      if (!expected) fail('rendered gallery contains an unknown media ID');
      let matched = false;
      for (const img of slide.querySelectorAll('img')) {
        const sources = [img.currentSrc, img.getAttribute('src'), img.getAttribute('data-src'),
          ...['srcset', 'data-srcset'].flatMap(key => (img.getAttribute(key) || '').split(',')
            .map(value => value.trim().split(/\s+/)[0]))].filter(value => value && /^(https?:)?\/\//.test(value));
        for (const source of sources) {
          const actual = new URL(primaryMediaUrl(source, canonical, pattern));
          actual.searchParams.delete('width');
          if (actual.href !== expected) fail('rendered media URL differs from product JSON');
          matched = true;
        }
      }
      if (!matched) fail('rendered media URL missing');
      observed.add(slide.dataset.mediaId);
    }
    if (observed.size !== imageById.size) fail('rendered gallery does not contain all primary image IDs');
    const videos = [], videoGaps = [];
    const videoIds = new Set([...doc.querySelectorAll('product-media [data-media-type="video"][data-media-id]')]
      .map(node => node.dataset.mediaId));
    for (const item of product.media) {
      if (item?.media_type === 'image') continue;
      if (typeof item?.media_type === 'string' && item.media_type !== 'video') continue;
      try {
        if (item?.media_type !== 'video' || !Array.isArray(item.sources)) throw new Error('malformed or missing native video sources');
        const best = item.sources.filter(source => source?.format === 'mp4' &&
          Number.isInteger(source.height) && source.height > 0 && source.height <= 1080 &&
          Number.isInteger(source.width) && source.width > 0)
          .sort((a,b) => b.height - a.height || b.width - a.width)[0];
        if (!best) throw new Error('no MP4 rendition at or below 1080p');
        if (!videoIds.has(String(item.id)))
          throw new Error('native video is not bound to the primary gallery');
        const source_url = nativeVideoUrl(new URL(best.url, canonical).href, _config);
        if (!videos.some(video => video.source_url === source_url))
          videos.push({source_url, rendition: {format: 'mp4', height: best.height, width: best.width}});
      } catch (error) {
        videoGaps.push({provider: 'shopify', video_id: item?.id == null ? null : String(item.id), reason: error.message});
      }
    }
    const structuredVideoIds = new Set(product.media.filter(item => item?.media_type === 'video').map(item => String(item.id)));
    for (const video_id of videoIds)
      if (!structuredVideoIds.has(video_id)) videoGaps.push({provider: 'shopify', video_id, reason: 'rendered video missing primary product media evidence'});
    const microdata = {name: product.title, productID: String(product.id), sku: null, color: [...colors][0],
      offers: {price: (product.price / 100).toFixed(2), priceCurrency: 'USD'}, category: product.type,
      vendor: product.vendor, url: canonical};
    return {microdata, jsonld: readJsonLd(), images, videos, videoGaps};
  }

  function boundProductEvidence(reader, ...args) {
    const {microdata, jsonld} = reader(...args);
    const evidence = captureProductEvidence([], microdata);
    return {...evidence, jsonld, facts: {...evidence.facts, category: microdata.category}};
  }

  const siteHooks = {
    'cumulative-listing': {inspectListing: cumulativeListing},
    'primadonna-december': {
      productEvidence: (...args) => boundProductEvidence(primaDonnaDecember, ...args),
      documentGallery: (doc, config, pageUrl, readJsonLd) => primaDonnaDecember(doc, pageUrl, config, readJsonLd).images,
      productVideos: primaDonnaDecember
    },
    'sarrieri-shopify': {
      productEvidence: (...args) => boundProductEvidence(sarrieriProduct, ...args),
      documentGallery: (doc, config, pageUrl, readJsonLd) => sarrieriProduct(doc, pageUrl, config, readJsonLd).images,
      productVideos: sarrieriProduct
    },
    'vtex-br': {
      productEvidence: vtexBrProductEvidence, scope: vtexBrScope,
      documentGallery(document, config, pageUrl, readJsonLd) {
        return vtexBrReadProduct(document, pageUrl, config, readJsonLd(), true).images;
      },
      nonChallengeWidget(node, config) {
        return config.domain === 'www.hopeoficial.com.br' && vtexBrPassiveCaptchaBadge(node);
      }
    },
    'wacoal-jp': {
      productEvidence: wacoalJpEvidence, gallery: wacoalJpGallery,
      listingUrl: wacoalJpUrl, next: wacoalJpNext, scope: wacoalJpScope,
      captureEvidence(evidence, gallery, policy) {
        if (policy !== 'url') throw new Error('Wacoal JP requires URL identity for its mixed-colour gallery');
        evidence.microdata.gallery = wacoalJpGallery(gallery, evidence.facts.product_id);
      }
    },
    'pourmoi-webforms': {
      productEvidence: pourMoiEvidence, pageGallery: pourMoiGallery, scope: ukStorefrontScope,
      skipExcluded: true, visitedIdentity: true,
      // The inactive stock-alert form embeds a widget on ordinary product pages.
      nonChallengeWidget: '.notify-panel-form .notify-panel-captcha[data-sitekey]'
    },
    'panache-bigcommerce': {
      productEvidence: panacheEvidence, pageGallery: panacheGallery, scope: ukStorefrontScope,
      skipExcluded: true, visitedIdentity: true
    },
    'ewa-listing': {inspectListing: ewaListing},
    'polish-catalog': {
      productEvidence: polishCatalogProduct, documentGallery: polishCatalogGallery,
      scope: polishCatalogScope, inspectListing: gaiaListing,
      scopeCategory(document, config) {
        if (config.platform !== 'idosell') return '';
        const origin = 'https://' + config.domain;
        const trail = Array.from(document.querySelectorAll('#breadcrumbs ol > li.category > a.category[href]'));
        if (trail.some(link => ewaSwimCategoryLink(link, origin) ||
            /swimwear|kapielow/i.test(link.textContent.normalize('NFD').replace(/\p{M}/gu, ''))))
          return 'Swimwear';
        return trail.at(-1)?.textContent.trim() || '';
      }
    }
  };

  function wacoalJpNext(onclick, pageUrl) {
    if (!onclick) return null;
    const match = onclick.match(/^location\.href=['"]([^'"]+)['"];?$/);
    if (!match) throw new Error('Wacoal JP: unrecognized pagination');
    const page = new URL(pageUrl), next = new URL(match[1]);
    const valid = u => u.origin === 'https://store.wacoal.jp' && !u.username && !u.password &&
      !u.hash && /^\/disp\/\d+\/$/.test(u.pathname) &&
      [...u.searchParams.keys()].every(k => k === 'start') &&
      u.searchParams.getAll('start').length <= 1 && /^\d+$/.test(u.searchParams.get('start') || '0');
    if (!valid(page) || !valid(next) || next.pathname !== page.pathname ||
        Number(next.searchParams.get('start')) !== Number(page.searchParams.get('start') || 0) + 40)
      throw new Error('Wacoal JP: invalid start pagination');
    return next.href;
  }

  // Bind structured facts to the actual JP PDP, never a recommendation or another market.
  function shirohatoProduct(jsonld, pageUrl, canonicalUrl) {
    const fail = reason => { throw productEvidenceError(`Shirohato product: ${reason}`); };
    const identity = (raw, label) => {
      let url; try { url = new URL(raw); } catch (_) { return fail(`${label}: invalid URL`); }
      const match = url.pathname.match(/^\/productdetail\/([a-z0-9]+(?:-[a-z0-9]+)*)\/1\/$/);
      if (url.origin !== `https://${SITE_HOSTS.shirohato}` || url.username || url.password || !match)
        fail(`${label}: invalid JP product URL`);
      return match[1];
    };
    const id = identity(pageUrl, 'page');
    if (identity(canonicalUrl, 'canonical') !== id) fail('canonical product ID mismatch');
    const products = jsonld.filter(item => item?.['@type'] === 'Product');
    if (products.length !== 1) fail(`${products.length} Product nodes`);
    const p = products[0], offer = p.offers;
    if (identity(p.url, 'Product.url') !== id) fail('Product.url product ID mismatch');
    if (p.productID !== id) fail('productID mismatch');
    if (p.sku !== id) fail('sku mismatch');
    if (!p.name) fail('missing name');
    if (!p.category) fail('missing category');
    if (offer?.priceCurrency !== 'JPY') fail('no JPY offer');
    if (!/^\d+(?:\.0+)?$/.test(String(offer.price)) || Number(offer.price) <= 0)
      fail('price is not a positive integer');
    return {name: p.name, sku: p.sku, product_id: id, color: null,
      offers: {price: String(offer.price), currency: 'JPY'}};
  }

  // The saved listing's numeric bid is a brand navigation context, not a variant.
  // Keep every other query spelling intact so binding fails closed on unknown state.
  function shirohatoListingUrl(raw) {
    let url; try { url = new URL(raw); } catch (_) { return raw; }
    if (url.origin !== `https://${SITE_HOSTS.shirohato}` || url.username || url.password ||
        !/^\/productdetail\/[a-z0-9]+(?:-[a-z0-9]+)*\/1\/$/.test(url.pathname) || url.hash ||
        !/^\?bid=\d+$/.test(url.search)) return raw;
    url.search = '';
    return url.href;
  }

  function shirohatoGallery(urls, productId) {
    const fail = reason => { throw new Error(`Shirohato gallery: ${reason}`); };
    if (!urls.length) fail('no matching gallery images');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(productId || '')) fail('missing or invalid product ID');
    return [...new Set(urls.map((raw, index) => {
      const image = `image ${index + 1}`;
      let url; try { url = new URL(raw); } catch (_) { return fail(`${image} is not an absolute URL`); }
      if (url.protocol !== 'https:' || !['img.wakudoki.ne.jp', SITE_HOSTS.shirohato].includes(url.hostname) ||
          url.port || url.username || url.password) fail(`${image} has an unapproved origin`);
      if (url.search || url.hash) fail(`${image} has a query or fragment`);
      const file = url.pathname.slice('/Contents/ProductImages/0/'.length);
      // Saved originals use only -cfNN/-czNN and _subNN renditions after the complete ID.
      // Arbitrary suffixes would also admit another hyphenated product's image.
      const primary = url.pathname.startsWith('/Contents/ProductImages/0/') &&
        new RegExp('^' + productId + '(?:-(?:cf|cz)[0-9]{2}|_sub[0-9]{2})?_LL\\.jpg$').test(file);
      const subimage = new RegExp('^/Contents/ProductSubImages/0/' + productId +
        '_sub[0-9]+_LL\\.jpg$').test(url.pathname);
      if (!primary && !subimage) fail(`${image} is not a current-product original`);
      return url.href;
    }))];
  }

  function bareNecessitiesProduct(script, pageUrl, canonicalUrl, currency, defaultVariant) {
    const fail = reason => { throw productEvidenceError(`Bare Necessities product: ${reason}`); };
    const marker = 'window.SwymProductInfo.product = ';
    const start = String(script).indexOf(marker);
    if (start < 0) fail('missing Shopify product JSON');
    const text = script.slice(start + marker.length).trimStart();
    let depth = 0, quoted = false, escaped = false, end = -1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') { if (--depth === 0) { end = i + 1; break; } }
    }
    let product;
    try { product = JSON.parse(text.slice(0, end)); } catch (_) { fail('invalid Shopify product JSON'); }
    let page, canonical;
    try { page = new URL(pageUrl); canonical = new URL(canonicalUrl); } catch (_) { fail('invalid canonical'); }
    const origin = 'https://www.barenecessities.com';
    if (page.origin !== origin || canonical.origin !== origin || page.pathname !== canonical.pathname ||
        canonical.search || canonical.hash || canonical.pathname !== `/products/${product.handle}`) fail('canonical mismatch');
    if (!Number.isSafeInteger(product.id)) fail('invalid product id');
    if (!product.title) fail('missing title');
    if (!product.vendor) fail('missing vendor');
    if (currency !== 'USD') fail('currency is not USD');
    const variant = product.variants?.find(item => String(item.id) === defaultVariant?.variantId);
    const price = variant?.price;
    if (String(product.id) !== defaultVariant?.productId) fail('page variant price not bound: productId mismatch');
    if (defaultVariant?.name !== product.title) fail('page variant price not bound: name mismatch');
    if (!variant) fail('page variant price not bound: variantId missing from variants');
    if (!Number.isSafeInteger(price) || price < 0) fail('page variant price not bound: invalid Shopify price');
    if (Number(defaultVariant?.price) !== price / 100) fail('page variant price not bound: defaultVariant.price mismatch');
    if (!Array.isArray(product.images) || !product.images.length) fail('images missing');
    const images = product.images.map(raw => {
      let url;
      try { url = new URL(raw, origin); } catch (_) { fail('invalid original image'); }
      if (url.protocol !== 'https:' || url.hostname !== 'www.barenecessities.com' ||
          !url.pathname.startsWith('/cdn/shop/files/') || url.username || url.password) fail('foreign original image');
      return url.href;
    });
    return {facts: {name: product.title, sku: null, product_id: String(product.id), color: null,
      offers: {price: (price / 100).toFixed(2), currency}}, images, category: product.type || ''};
  }

  function bravissimoProduct(product, jsonld, pageUrl, canonicalUrl, selectedColor, currency) {
    const fail = message => { throw productEvidenceError('Bravissimo product: ' + message); };
    let page, canonical;
    try { page = new URL(pageUrl); } catch (_) { fail('invalid page URL'); }
    try { canonical = new URL(canonicalUrl); } catch (_) { fail('invalid canonical URL'); }
    if (page.origin !== 'https://www.bravissimo.com' || canonical.origin !== page.origin ||
        !/^\/us\/products\/[^/]+\/$/.test(page.pathname) || page.pathname !== canonical.pathname ||
        canonical.search || canonical.hash) fail('US canonical mismatch');
    if (!product?.brand) fail('missing brand');
    if (!product.styleCode) fail('missing styleCode');
    if (!product.styleColourCode) fail('missing styleColourCode');
    if (typeof product.styleName !== 'string' || !product.styleName.trim()) fail('invalid styleName');
    if (!canonical.pathname.endsWith('-' + product.styleCode.toLowerCase() + '/')) fail('canonical styleCode mismatch');
    if (product.colour?.colour !== selectedColor) fail('rendered colour mismatch');
    const nodes = jsonld.flat();
    const variant = nodes.find(x => x['@type'] === 'Product' && x.sku === product.styleColourCode);
    const group = nodes.find(x => x['@type'] === 'ProductGroup' && x['@id'] === product.styleCode);
    if (nodes.some(x => x['@type'] === 'Product') && !variant) fail('JSON-LD Product sku mismatch');
    if (nodes.some(x => x['@type'] === 'ProductGroup') && !group) fail('JSON-LD ProductGroup @id mismatch');
    if (currency !== 'USD') fail('currency is not USD');
    if (!Number.isFinite(product.prices?.price) || product.prices.price < 0) fail('invalid prices.price');
    if (variant) {
      if (variant.color !== selectedColor) fail('JSON-LD Product color mismatch');
      if (variant.offers?.priceCurrency !== 'USD') fail('JSON-LD offers.priceCurrency is not USD');
      if (Number(variant.offers.price) !== product.prices.price) fail('JSON-LD offers.price mismatch');
    }
    if (group && group.brand?.name !== product.brand) fail('JSON-LD ProductGroup brand mismatch');
    if (!Array.isArray(product.images) || !product.images.length) fail('missing images gallery');
    // Membership in this product's own images is the binding; filenames can be shared or renamed.
    const images = product.images.map((image, index) => {
      const field = `images[${index}].zoom`;
      let url;
      try { url = new URL(image?.zoom, page.origin); } catch (_) { fail(`${field}: invalid gallery URL`); }
      if (url.protocol !== 'https:') fail(`${field}: gallery scheme is not HTTPS`);
      if (url.hostname !== 'images.ctfassets.net') fail(`${field}: foreign gallery host`);
      if (!url.pathname.startsWith('/bz0fvtkbk5r1/')) fail(`${field}: foreign gallery space`);
      if (url.username || url.password) fail(`${field}: gallery credentials are not allowed`);
      return url.href;
    });
    const sizeLabels = node => node?.label ? [node.label] : (node?.variants || []).flatMap(item => sizeLabels(item.sizes || item));
    // Microdata evidence is trimmed by the receiver; emit the same normalized name.
    const facts = {name: product.styleName.trim(), sku: product.styleColourCode, product_id: product.styleCode,
      color: selectedColor, offers: {price: product.prices.price.toFixed(2), currency: 'USD'}};
    return {facts, images: [...new Set(images)], category: product.productGroup,
      microdata: {name: facts.name, sku: facts.sku, productID: facts.product_id, url: canonical.href,
        brand: product.brand, color: selectedColor, category: product.category, productGroup: product.productGroup,
        offers: {price: facts.offers.price, priceCurrency: 'USD'},
        colors: product.availableColours?.map(x => x.name) || [], sizes: [...new Set(sizeLabels(product.sizes))],
        field_sources: {productID: 'setDataLayer product.styleCode; canonical bound',
          brand: 'setDataLayer product.brand; ProductGroup JSON-LD corroborated when present',
          color: 'rendered selected-colour; matching Product JSON-LD corroborated when present',
          offers: 'setDataLayer product.prices; __STATE__.app.config.currency USD; matching JSON-LD corroborated when present',
          sizes: 'setDataLayer product.sizes (descriptive, not stock)'}}};
  }

  function bareNecessitiesGallery(originals, rendered) {
    const urls = rendered.map(raw => {
      let url;
      try { url = new URL(raw, 'https://www.barenecessities.com'); } catch (_) { throw new Error('Bare Necessities gallery: invalid image'); }
      const matches = originals.filter(original => {
        const candidate = new URL(original);
        return candidate.origin === url.origin && candidate.pathname === url.pathname;
      });
      if (matches.length !== 1) throw new Error('Bare Necessities gallery: rendered image not bound to product original');
      return matches[0];
    });
    if (!urls.length) throw new Error('Bare Necessities gallery: no rendered images');
    return [...new Set(urls)];
  }

  function listingResultTotal(text, pattern = null) {
    if (pattern) text = String(text).match(new RegExp(pattern))?.[1] || '';
    const japanese = String(text).match(/^\s*(\d+|\d{1,3}(?:,\d{3})+)\s*件\s*$/);
    if (japanese) {
      const total = Number(japanese[1].replace(/,/g, ''));
      return Number.isSafeInteger(total) ? total : null;
    }
    const range = String(text).match(/^\s*Items\s+(\d+)\s*-\s*(\d+)\s+of\s+(\d+)\s*$/i);
    if (range) {
      const [start, end, total] = range.slice(1).map(Number);
      return Number.isSafeInteger(total) && start >= 1 && start <= end && end <= total ? total : null;
    }
    const simple = String(text).match(/\b(\d+)\s*(?:results?|items?|products?)\b/i);
    return simple && Number.isSafeInteger(Number(simple[1])) ? Number(simple[1]) : null;
  }

  function victoriasSecretImage(raw, candidates = []) {
    const base = 'https://www.victoriassecret.com';
    const input = new URL(raw, base);
    if (input.origin !== base) throw new Error('VS gallery: foreign image host');
    const filename = decodeURIComponent(input.pathname.split('/').pop());
    const images = [raw, ...candidates].map(value => {
      try {
        const url = new URL(value.startsWith('www.victoriassecret.com/') ? 'https://' + value : value, base);
        const match = url.pathname.match(/^\/p\/(\d+)x(\d+)\/(?:png|jpg|webp|tif)\/[^?#]+$/);
        return url.origin === base && match && !url.search && !url.hash &&
          decodeURIComponent(url.pathname.split('/').pop()) === filename ?
          {url: url.href, width: Number(match[1]), height: Number(match[2])} : null;
      } catch (_) { return null; }
    }).filter(Boolean).sort((a, b) => b.width - a.width || b.height - a.height);
    if (!images.length) throw new Error('VS gallery: no evidenced original for ' + filename);
    return images[0].url;
  }

  const helpers = {
    SITE_HOSTS,
    siteHooks, wacoalJpUrl, wacoalJpProduct, wacoalJpGallery, wacoalJpNext,
    productEvidenceError, shirohatoProduct, shirohatoGallery, shirohatoListingUrl,
    liseCharmelGallery,
    liseCharmelListingProducts,
    primaDonnaSameProduct, vandeveldeProduct, vtexBrScope, vtexBrPassiveCaptchaBadge,
    bravissimoProduct, listingResultTotal, bareNecessitiesProduct, bareNecessitiesGallery,
    comparableUrl, sameDocumentUrl,
    victoriasSecretImage, victoriasSecretSameProductChoice, victoriasSecretUnavailableChoice,
    takeoverStatusText,
    canSaveShopifyFeed,
    collectShopifyFeed,
    prepareLazyGallery,
    captureProductFromJsonLd,
    captureProductEvidence,
    captureIdentity,
    captureIdentityKey,
    captureImageUrls,
    resolveGalleryOriginal,
    dedupeManualImages,
    galleryNodeOriginal,
    waitForCaptureState,
    waitForAutoCaptureReady,
    recordCaptureFailure,
    buildCaptureCompletion,
    exportProductCapture, nativeVideoUrl, fetchNativeVideo, videoHostDenied,
    SETTINGS_KEY,
    CREDENTIALS_KEY,
    createSettingsStore,
    settingsStorage,
    captureSha256,
    captureUrlError,
    validateReceiverSettings,
    captureResultMessage,
    saveCaptureDownload,
    sanitizeFolderPath,
    isFindImagesPageShortcut,
    filenameFromUrl,
    getScrollStep,
    getScreenshotLayout,
    getElementsForFixedCheck,
    buildCaptureVisibleTabResponse,
    buildGoldCaptureSettings
  };

  root.PageImageSaverHelpers = helpers;
  if (root.window) {
    root.window.PageImageSaverHelpers = helpers;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = helpers;
  }
})(globalThis);
