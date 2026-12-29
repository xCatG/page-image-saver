const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const mp4 = 'https://video.twimg.com/ext_tw_video/123/pu/vid/avc1/720x1280/a.mp4?tag=1';

test('videos precede images on initial render and late arrival without resetting choices', () => {
  const rows = [];
  const list = {
    children: rows,
    get firstElementChild() { return rows[0] ?? null; },
    insertBefore(row, next) {
      row.remove();
      rows.splice(next ? rows.indexOf(next) : rows.length, 0, row);
    }
  };
  const container = {
    querySelector: selector => selector === '#image-list' ? list : {},
    getAttribute() {}, setAttribute() {}
  };
  const renderedImageRows = new WeakMap();
  const scope = {
    document: {getElementById: () => container}, renderedImageRows,
    ignoredImageUrls: new Set(), alreadyUploadedUrls: new Set(), normalizeImageUrl: url => url,
    location: {origin: 'https://example.org'},
    _createImageItemElement(image, isIgnored, alreadyUploaded) {
      const row = {
        get nextElementSibling() { return rows[rows.indexOf(this) + 1] ?? null; },
        remove() { if (rows.includes(this)) rows.splice(rows.indexOf(this), 1); }
      };
      renderedImageRows.set(row, {image, isIgnored, alreadyUploaded, checkbox: {checked: true}});
      return row;
    }
  };
  const source = read('content_script.js');
  vm.runInNewContext(source.slice(source.indexOf('const xVideoOrigin'),
    source.indexOf('function handleXVideo(')), scope);
  vm.runInNewContext(source.slice(source.indexOf('const imageRowFields'),
    source.indexOf('function showStatusMessage(')), scope);
  const first = {type: 'img', url: 'https://example.org/a.jpg'};
  const second = {type: 'img', url: 'https://example.org/b.jpg'};
  const stream = {type: 'stream', url: 'https://example.org/playlist.m3u8'};
  const video = {type: 'video', url: mp4};
  const order = () => rows.map(row => renderedImageRows.get(row).image);
  scope.updateImageList([first, stream, second]);
  assert.deepEqual(order(), [stream, first, second]);
  renderedImageRows.get(rows[1]).checkbox.checked = false;
  scope.updateImageList([first, stream, second, video]);
  assert.deepEqual(order().slice(2), [first, second]);
  assert.deepEqual(new Set(order().slice(0, 2)), new Set([video, stream]));
  assert.equal(renderedImageRows.get(rows[2]).checkbox.checked, false);
  const playlist = {...stream, url: 'https://video.twimg.com/ext_tw_video/123/pu/pl/master.m3u8'};
  scope.updateImageList([first, playlist, second]);
  assert.deepEqual(order(), [playlist, first, second]);
  assert.deepEqual(scope.withCurrentXVideos([first, playlist, second, video]), [first, second, video]);
  scope.updateImageList([first, playlist, second, video]);
  assert.deepEqual(order(), [video, first, second]);
});

test('X matches the highest bitrate MP4 to the player, excluding unrelated media and fragments', async () => {
  const poster = 'https://pbs.twimg.com/amplify_video_thumb/123/img/poster';
  const other = mp4.replace('/123/', '/456/');
  const variant = (url, bitrate) => ({content_type: 'video/mp4', url, bitrate});
  const media = [
    {media_url_https: poster + '.jpg', video_info: {variants: [
      variant(mp4.replace('720x1280', '360x640'), 500000),
      variant(mp4, 2000000),
      variant(mp4.replace('avc1/', 'avc1/0/0/'), 5000000),
      variant(mp4.replace('video.twimg.com', 'example.org'), 9000000),
      {content_type: 'application/x-mpegURL', url: mp4.replace('.mp4', '.m3u8')}
    ]}},
    {media_url_https: poster + '2.jpg', video_info: {variants: [variant(other, 1000000)]}}
  ];
  const response = {ok: true, url: 'https://api.x.com/graphql/id/TweetResultByRestId',
    clone: () => ({text: async () => JSON.stringify({data: {media}})})};
  const window = {fetch: async () => response, dispatchEvent() {}};
  const document = {querySelectorAll: () => [{poster: poster + '?format=jpg', currentSrc: 'blob:https://x.com/id'}]};
  vm.runInNewContext(read('x_video.js'), {window, document, Event});
  assert.equal(await window.fetch(response.url), response);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(window.pageImageSaverXVideos())),
    [{url: mp4, bitrate: 2000000, poster: poster + '?format=jpg', source: 'graphql'}]);
});

const playlist = 'https://video.twimg.com/ext_tw_video/123/pu/pl/master.m3u8';
const otherMp4 = mp4.replace('/123/', '/456/');
const lowerMp4 = mp4.replace('720x1280', '360x640');
const posterUrl = id => 'https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/poster?format=jpg';
const player = id => ({poster: posterUrl(id), currentSrc: 'blob:https://x.com/' + id});
const graph = (url, id) => ({url, poster: posterUrl(id), bitrate: 2000000, source: 'graphql'});

function contentScope() {
  let videos = [player(123)];
  const callbacks = [];
  const sandbox = {
    location: {origin: 'https://x.com', href: 'https://x.com/user/status/100'},
    document: {querySelectorAll: () => videos},
    chrome: {runtime: {sendMessage: (_message, callback) => callbacks.push(callback)}},
    normalizeImageUrl: url => url.split('?')[0].split('#')[0],
    filenameFromUrl: url => url.split('?')[0].split('/').pop(),
    scheduleUpdateImageList() {},
    imageSelections: new Map()
  };
  const source = read('content_script.js');
  vm.runInNewContext(source.slice(source.indexOf('const xVideoOrigin'),
    source.indexOf('function recordDynamicImage(')), sandbox);
  vm.runInNewContext(source.slice(source.indexOf('function imageSelectionKey('),
    source.indexOf('function _createImageItemElement(')), sandbox);
  return {
    sandbox, callbacks,
    videos: () => videos,
    replaceVideos: replacement => { videos = replacement; },
    items: () => [...sandbox.withCurrentXVideos([])],
    urls: () => Array.from(sandbox.withCurrentXVideos([]), image => image.url)
  };
}

test('X coalesces network streams and MP4s, and upgrades to the best GraphQL rendition', async () => {
  const {sandbox, callbacks, items, urls} = contentScope();
  sandbox.handleDynamicStream(playlist.replace('/123/', '/456/'));
  sandbox.handleDynamicStream(playlist.replace('/master', '/audio/master'));
  sandbox.handleXVideo(otherMp4);
  assert.deepEqual(urls(), []);
  sandbox.handleDynamicStream(playlist);
  assert.deepEqual(urls(), [playlist]);
  const selection = {image: items()[0], checkbox: {checked: true}, isIgnored: false};
  sandbox.setImageSelected(selection, false);
  sandbox.handleXVideo(lowerMp4);
  assert.deepEqual(urls(), [lowerMp4]);
  const networkBest = mp4.replace('720x1280', '1080x1920');
  sandbox.handleXVideo(networkBest);
  assert.deepEqual(urls(), [networkBest]);
  const discovery = sandbox.discoverXVideos();
  callbacks.shift()([graph(mp4, 123), graph(otherMp4, 456)]);
  await discovery;
  sandbox.handleXVideo(networkBest);
  sandbox.handleDynamicStream(playlist);
  assert.deepEqual(urls(), [mp4]);
  assert.equal(sandbox.imageSelections.get(sandbox.imageSelectionKey(items()[0])).checked, false);
  const stale = [{url: playlist, type: 'stream'}, {url: lowerMp4, type: 'video'},
    {url: 'https://example.org/image.jpg', type: 'img'}];
  assert.deepEqual(Array.from(sandbox.withCurrentXVideos(stale), image => image.url),
    ['https://example.org/image.jpg', mp4]);
});

test('X discards results across SPA navigations, replaced players and changed posters', async () => {
  const {sandbox, callbacks, videos, replaceVideos, urls} = contentScope();
  sandbox.handleDynamicStream(playlist);
  sandbox.location.href += '/video/1?ref=test';
  assert.deepEqual(urls(), [playlist]);
  const first = sandbox.discoverXVideos();
  sandbox.location.href = 'https://x.com/user/status/200';
  assert.deepEqual(urls(), []);
  sandbox.handleXVideo(mp4); // The old DOM may still be present after a route change.
  assert.deepEqual(urls(), []);
  callbacks.shift()([graph(mp4, 123)]);
  await first;
  assert.deepEqual(urls(), []);

  videos()[0].poster = posterUrl(456);
  videos()[0].currentSrc = 'blob:https://x.com/456';
  const second = sandbox.discoverXVideos();
  replaceVideos([player(456)]); // Even an identical media ID in a replacement node invalidates the scan.
  callbacks.shift()([graph(otherMp4, 456)]);
  await second;
  assert.deepEqual(urls(), []);

  const third = sandbox.discoverXVideos();
  videos()[0].poster = posterUrl(123);
  callbacks.shift()([graph(otherMp4, 456)]);
  await third;
  assert.deepEqual(urls(), []);

  const fourth = sandbox.discoverXVideos();
  callbacks.shift()([graph(mp4, 123)]);
  await fourth;
  assert.deepEqual(urls(), [mp4]);
  replaceVideos([]);
  assert.deepEqual(urls(), []);
});

test('early X master waits for its player and is forgotten after navigation', () => {
  const {sandbox, replaceVideos, urls} = contentScope();
  replaceVideos([]);
  sandbox.handleDynamicStream(playlist);
  assert.deepEqual(urls(), []);
  replaceVideos([player(456)]);
  assert.deepEqual(urls(), []);
  replaceVideos([player(123)]);
  assert.deepEqual(urls(), [playlist]);
  sandbox.handleXVideo(mp4);
  assert.deepEqual(urls(), [mp4]);
  sandbox.location.href = 'https://x.com/user/status/200';
  replaceVideos([player(123)]);
  assert.deepEqual(urls(), []);
});

test('X matches a changed thumbnail by MP4 media ID and rejects a mismatched player', async () => {
  const response = {ok: true, url: 'https://x.com/i/api/graphql/id/TweetDetail',
    clone: () => ({text: async () => JSON.stringify({media: [{
      media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/original.jpg',
      video_info: {variants: [{content_type: 'video/mp4', url: mp4, bitrate: 900000}]}
    }]})})};
  const window = {fetch: async () => response, dispatchEvent() {}};
  const document = {querySelectorAll: () => [player(123), player(456)]};
  vm.runInNewContext(read('x_video.js'), {window, document, Event});
  await window.fetch(response.url);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Array.from(window.pageImageSaverXVideos(), item => item.url), [mp4]);
});
