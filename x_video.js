// X plays fragmented HLS. Keep only the best progressive URL for each poster
// from the page's own responses. No extra requests or persistent storage.
(() => {
  const renditions = new Map();
  const direct = /^https:\/\/video\.twimg\.com\/(?:(?:ext_tw_video|amplify_video)\/\d+\/(?:pu\/)?vid\/(?:\w+\/)?\d+x\d+\/|tweet_video\/)[\w-]+\.mp4(?:\?|$)/;
  function remember(media) {
    const poster = media?.media_url_https;
    const variants = media?.video_info?.variants;
    if (typeof poster !== 'string' || !Array.isArray(variants)) return;
    const best = variants.filter(v => v?.content_type === 'video/mp4' && direct.test(v.url))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    if (!best) return;
    renditions.set(poster.split('?')[0].replace(/[.]jpg$/, ''), best.url);
    if (renditions.size > 256) renditions.delete(renditions.keys().next().value);
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const pending = originalFetch.apply(this, args);
    pending.then(response => {
      if (!response.ok || !/^https:\/\/(?:api\.)?x\.com\/(?:i\/api\/)?graphql\//.test(response.url)) return;
      return response.clone().text().then(text => {
        if (!text.includes('video_info')) return;
        JSON.parse(text, (key, value) => {
          if (value?.video_info) remember(value);
          return value;
        });
        window.dispatchEvent(new Event('page-image-saver-x-ready'));
      });
    }).catch(() => {}); // Leave failed requests and non-JSON responses to X.
    return pending;
  };

  window.pageImageSaverXVideos = () => {
    const urls = new Set();
    for (const video of document.querySelectorAll('video')) {
      const url = renditions.get(video.poster.split('?')[0].replace(/[.]jpg$/, '')) || video.currentSrc;
      if (direct.test(url)) urls.add(url);
    }
    return [...urls];
  };
})();
