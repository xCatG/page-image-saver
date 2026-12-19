(function(root) {
  'use strict';

  const {validateReceiverSettings, captureUrlError, exportProductCapture, captureSha256, videoHostDenied} =
    root.PageImageSaverHelpers || require('./extension_helpers.js');

  async function testReceiverConnection(settings, io = {}) {
    const errors = validateReceiverSettings({...settings, enabled: true});
    if (Object.keys(errors).length) return {success: false, code: 'invalid', message: Object.values(errors).join(' ')};
    const target = new URL(settings.url).origin + '/v1/already';
    const originHelp = `Receiver --extension-origin must match this extension: ${io.origin}.`;
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await (io.fetch || globalThis.fetch)(target, {
            method: 'POST', headers: {'Content-Type': 'application/json', 'X-Capture-Token': settings.token},
            // Deliberately invalid identity: authenticates but cannot match or publish a capture.
            body: JSON.stringify({identity: {}}), credentials: 'omit',
            referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal
          });
          if (response.status === 401) return {success: false, code: 'token_rejected', message: 'Receiver token rejected. Check the token in this form.'};
          if (response.status === 403) return {success: false, code: 'origin_rejected', message: `Receiver origin rejected. ${originHelp}`};
          const body = await response.json().catch(() => null);
          if (response.status === 400 && body?.error === 'invalid identity' && body.complete === false) {
            return {success: true, code: 'accepted', message: 'Receiver reachable and token accepted. No capture was written.'};
          }
          return {success: false, code: 'unexpected', message: `Unexpected receiver response (HTTP ${response.status}) at ${target}. Check the receiver address and service.`};
        })(),
        new Promise(resolve => {
          timer = setTimeout(() => {
            resolve({success: false, code: 'timeout', message: `Receiver timed out at ${target}. Check the address and service.`});
            controller.abort();
          }, io.timeoutMs ?? 10000);
        })
      ]);
    } catch (_) {
      // Fetch deliberately hides whether a failure was CORS or transport; do not invent a distinction.
      return {success: false, code: 'unreachable', message: `Receiver unreachable or blocked by CORS at ${target}. Check the address and service. ${originHelp}`};
    } finally {
      clearTimeout(timer);
    }
  }

  async function captureWithReceiver(payload, settings, io) {
    let url;
    try { url = new URL(settings.url); }
    catch (_) { throw captureUrlError('receiver URL', settings.url, 'invalid address; include http:// or https://'); }
    const host = url.hostname.toLowerCase();
    const privateIp = /^(?:127|10)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
    if (!['http:', 'https:'].includes(url.protocol) || !privateIp && host !== 'localhost' &&
        !host.endsWith('.local') || url.username || url.password || url.pathname !== '/' ||
        url.search || url.hash || !settings.token) {
      throw captureUrlError('receiver URL', settings.url, 'invalid local receiver URL or token');
    }
    const base = url.origin;
    const fetcher = io.fetch || globalThis.fetch;
    const delay = io.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const validTimestamp = value => typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
      Number.isFinite(Date.parse(value));
    const validateReply = (endpoint, result, body, extraHeaders) => {
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error(`invalid receiver ${endpoint} response`);
      }
      if (endpoint === 'already' && (typeof result.complete !== 'boolean' ||
          result.complete && !validTimestamp(result.captured_at))) {
        throw new Error('invalid receiver already response');
      }
      if (endpoint === 'evidence' && (result.sha256 !== extraHeaders['X-Content-SHA256'] ||
          result.bytes !== body.byteLength || !['stored', 'reused'].includes(result.status))) {
        throw new Error('invalid receiver evidence response');
      }
      if (endpoint === 'completion' && (!['published', 'reused'].includes(result.status) ||
          !validTimestamp(result.captured_at))) {
        throw new Error('invalid receiver completion response');
      }
      return result;
    };
    const request = async (endpoint, method, body, extraHeaders = {}) => {
      const replyType = endpoint.slice('/v1/'.length);
      let lastNetworkError = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const controller = new AbortController();
        let timeout;
        let response;
        let result;
        try {
          result = await Promise.race([
            (async () => {
              response = await fetcher(base + endpoint, {method, body,
                credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal,
                headers: {'X-Capture-Token': settings.token,
                  'Content-Type': body instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
                  ...extraHeaders}});
              let parsed;
              try {
                parsed = await response.json();
              } catch (error) {
                if (controller.signal.aborted || error?.name === 'AbortError') throw error;
                throw new Error('invalid receiver JSON response');
              }
              return parsed;
            })(),
            new Promise((_resolve, reject) => {
              timeout = setTimeout(() => {
                controller.abort();
                const error = new Error('receiver request timed out');
                error.name = 'AbortError';
                reject(error);
              }, io.timeoutMs ?? (extraHeaders['X-Capture-Path']?.includes('/videos/') ? 60000 : 10000));
            })
          ]);
        } catch (error) {
          if (response && !response.ok && (error instanceof TypeError || error?.name === 'AbortError')) {
            // Headers establish an HTTP rejection even when its diagnostic body stalls.
            result = {};
          } else {
            if (!(error instanceof TypeError) && error?.name !== 'AbortError') throw error;
            lastNetworkError = error;
            if (attempt === 2) break;
            await delay(200 * (attempt + 1));
            continue;
          }
        } finally {
          clearTimeout(timeout);
        }
        if (response.ok) return validateReply(replyType, result, body, extraHeaders);
        if (![408, 429].includes(response.status) && response.status < 500) {
          throw new Error(`receiver HTTP ${response.status}: ${result.error || 'rejected'}`);
        }
        if (attempt === 2) throw new Error(`receiver HTTP ${response.status}: ${result.error || 'transient failure'}`);
        await delay(200 * (attempt + 1));
      }
      const failure = new Error(`receiver transport unavailable: ${lastNetworkError?.message || 'network or redirect failure'}`);
      failure.receiverTransportFailure = true;
      throw failure;
    };
    let hostDenial = false;
    try {
      const already = await request('/v1/already', 'POST', JSON.stringify({identity: payload.identity}));
      if (already.complete === true) {
        return {storage: 'receiver', status: 'already', captured_at: already.captured_at,
          ...(Array.isArray(already.videos) ? {videos: already.videos, videoGaps: already.video_gaps || []} :
            payload.videos ? {videoCoverage: 'unknown', videoGaps: payload.videoGaps || []} : {})};
      }
      if (io.verifyOnly === true) return {storage: 'receiver', status: 'missing'};
      let publication = null;
      const record = await exportProductCapture(payload, {
        attemptId: io.attemptId,
        onVideoDenial: () => { hostDenial = true; },
        fetchImage: io.fetchImage, fetchVideo: io.fetchVideo,
        saveBytes: async (filename, bytes) => {
          if (filename.endsWith('/complete.json')) {
            publication = await request('/v1/completion', 'POST', JSON.stringify({
              bundle: filename.slice(0, -'/complete.json'.length),
              record: JSON.parse(new TextDecoder().decode(bytes))
            }));
            return;
          }
          const digest = await captureSha256(bytes);
          await request('/v1/evidence', 'PUT', bytes, {
            'X-Capture-Path': filename, 'X-Capture-Domain': payload.identity.domain,
            'X-Content-SHA256': digest});
        }
      });
      return {storage: 'receiver', status: publication.status, captured_at: publication.captured_at,
        ...(hostDenial ? {hostDenial: true} : {}),
        ...(payload.videos ? {videos: record.evidence.videos, videoGaps: record.evidence.video_gaps} : {})};
    } catch (error) {
      if (io.verifyOnly === true) throw error;
      if (hostDenial || error.hostDenial) return {storage: 'receiver', status: 'incomplete', hostDenial: true,
        reason: 'video host denial; receiver completion failed; uploaded image evidence remains unverified', record: error.record, bundle: error.bundle};
      if (!error.receiverTransportFailure) throw error;
      try {
        const record = await io.download();
        return {storage: 'downloads', status: 'fallback', reason: 'receiver transport unavailable', record,
          ...(videoHostDenied({record}) ? {hostDenial: true} : {})};
      } catch (failure) {
        if (!failure.hostDenial) throw failure;
        return {storage: 'downloads', status: 'incomplete', hostDenial: true,
          reason: 'video host denial; Downloads completion failed', record: failure.record, bundle: failure.bundle};
      }
    }
  }

  const transport = {testReceiverConnection, captureWithReceiver};
  root.PageImageSaverReceiverTransport = transport;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = transport;
  }
})(globalThis);
