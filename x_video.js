// X plays fragmented HLS. Keep the best progressive URL for each poster
// from the page's own responses. No extra requests or persistent storage.
(() => {
  const renditions = new Map();
  const direct = /^https:\/\/video\.twimg\.com\/(?:(?:ext_tw_video|amplify_video)\/\d+\/(?:pu\/)?vid\/(?:\w+\/)?\d+x\d+\/|tweet_video\/)[\w-]+\.mp4(?:\?|$)/;
  const posterKey = poster => poster.split('?')[0].replace(/\.(?:jpe?g|png|webp)$/i, '');
  const graphql = /^https:\/\/(?:api\.)?x\.com\/(?:i\/api\/)?graphql\//;
  const posterId = poster => poster.match(/^https:\/\/pbs\.twimg\.com\/(?:amplify_video|ext_tw_video)_thumb\/(\d+)\//)?.[1];
  function remember(media) {
    const poster = media.media_url_https;
    const variants = media.video_info.variants;
    if (!Array.isArray(variants)) return;
    const best = variants.filter(v => v?.content_type === 'video/mp4' && direct.test(v.url))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    if (!best) return;
    // X may serve a different thumbnail path for the same media ID.
    const id = best.url.match(/\/(?:ext_tw_video|amplify_video)\/(\d+)\//)?.[1];
    const keys = [];
    if (id) keys.push(id);
    if (typeof poster === 'string' && poster) keys.push(posterKey(poster));
    for (const key of keys) {
      const bitrate = best.bitrate || 0;
      if (!renditions.has(key) || renditions.get(key).bitrate < bitrate) {
        renditions.set(key, {url: best.url, bitrate});
        if (renditions.size > 512) renditions.delete(renditions.keys().next().value);
      }
    }
  }

  function readMetadata(data) {
    if (typeof data === 'string') {
      if (!data.includes('video_info')) return;
      data = JSON.parse(data);
    }
    const seen = new WeakSet();
    const pending = [data];
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (value.video_info) remember(value);
      for (const child of Object.values(value)) {
        if (child && typeof child === 'object') pending.push(child);
      }
    }
    window.dispatchEvent(new Event('page-image-saver-x-ready'));
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const pending = originalFetch.apply(this, args);
    pending.then(response => {
      if (!response.ok || !graphql.test(response.url)) return;
      return response.clone().text().then(readMetadata);
    }).catch(() => {}); // Leave failed requests and non-JSON responses to X.
    return pending;
  };

  const xhr = window.XMLHttpRequest?.prototype;
  if (xhr) {
    const originalSend = xhr.send;
    function onLoad() {
      if (this.status !== 200 || !graphql.test(this.responseURL)) return;
      if (!['', 'text', 'json'].includes(this.responseType)) return;
      try { readMetadata(this.response); } catch { /* Leave malformed responses to X. */ }
    }
    xhr.send = function (...args) {
      this.addEventListener('load', onLoad, {once: true});
      return originalSend.apply(this, args);
    };
  }

  window.pageImageSaverXVideos = () => {
    const videos = [];
    for (const video of document.querySelectorAll('video')) {
      const poster = video.poster;
      const best = renditions.get(posterId(poster)) || renditions.get(posterKey(poster));
      if (best) videos.push({...best, poster, source: 'graphql'});
      else if (direct.test(video.currentSrc)) videos.push({url: video.currentSrc, poster, source: 'player'});
    }
    return videos;
  };
})();
