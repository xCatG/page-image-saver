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
  assert.deepEqual([...window.pageImageSaverXVideos()], [mp4]);
});
