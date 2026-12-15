import {AwsClient} from './vendor/aws4fetch.esm.mjs';

const PUT_TIMEOUT_MS = 25000;

function encodeSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

function metadataHeaders(blob, image, source, addMetadata) {
  const headers = {'content-type': blob.type || 'application/octet-stream'};
  if (!addMetadata || !source) return headers;

  const dimensions = image?.naturalWidth && image?.naturalHeight
    ? [image.naturalWidth, image.naturalHeight] : [image?.width, image?.height];
  const metadata = {
    'source-url': source.url,
    'source-title': source.title,
    'upload-date': source.timestamp || new Date().toISOString(),
    'alt-text': image?.alt !== 'No description' ? image?.alt : undefined,
    width: dimensions[0] && dimensions[1] ? dimensions[0] : undefined,
    height: dimensions[0] && dimensions[1] ? dimensions[1] : undefined
  };
  for (const [name, value] of Object.entries(metadata)) {
    if (value !== undefined && value !== '') {
      // Fetch headers need ASCII. Preserve printable ASCII and encode other values.
      const text = String(value);
      headers['x-amz-meta-' + name] = /^[\x20-\x7E]+$/.test(text) ? text : encodeSegment(text);
    }
  }
  return headers;
}

export async function putCloudObject(blob, path, image, source, settings) {
  const {useS3, addMetadata} = settings;
  const config = useS3 ? settings.s3 : settings.r2;
  const provider = useS3 ? 'S3' : 'R2';
  const {bucketName, accessKeyId, secretAccessKey} = config;
  const useToken = !useS3 && config.useApiToken;
  const region = useS3 ? config.region || 'us-east-1' : 'auto';
  const account = config.accountId;
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucketName || '') ||
      !/^[a-z0-9-]+$/.test(region) ||
      (!useS3 && !/^[a-z0-9]+$/i.test(account || ''))) {
    throw new Error(provider + ' destination is invalid');
  }
  if (useToken ? !config.apiToken : !accessKeyId || !secretAccessKey) {
    throw new Error(provider + ' credentials are missing');
  }

  const segments = path.split('/');
  const urlSegments = useToken ? [path] : segments;
  if (urlSegments.some(part => part === '.' || part === '..')) {
    throw new Error(provider + ' object path contains a dot segment');
  }
  const encodedPath = segments.map(encodeSegment).join('/');
  const headers = metadataHeaders(blob, image, source, addMetadata);
  const init = {method: 'PUT', body: blob, headers, redirect: 'error', credentials: 'omit'};
  let endpoint;
  let publicUrl;
  if (useS3) {
    const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    const host = 's3.' + region + '.' + suffix;
    // A dotted bucket cannot use the wildcard TLS certificate.
    endpoint = bucketName.includes('.')
      ? 'https://' + host + '/' + bucketName + '/' + encodedPath
      : 'https://' + bucketName + '.' + host + '/' + encodedPath;
    publicUrl = endpoint;
    if (config.makePublic) headers['x-amz-acl'] = 'public-read';
  } else if (useToken) {
    endpoint = 'https://api.cloudflare.com/client/v4/accounts/' + account +
      '/r2/buckets/' + bucketName + '/objects/' + encodeSegment(path);
    headers.authorization = 'Bearer ' + config.apiToken;
    publicUrl = 'https://' + bucketName + '.' + account + '.r2.dev/' + encodedPath;
  } else {
    const host = account + '.r2.cloudflarestorage.com';
    endpoint = 'https://' + host + '/' + bucketName + '/' + encodedPath;
    publicUrl = 'https://' + bucketName + '.' + host + '/' + encodedPath;
  }

  const signal = AbortSignal.timeout(PUT_TIMEOUT_MS);
  init.signal = signal;
  let response;
  try {
    if (useToken) {
      response = await fetch(endpoint, init);
    } else {
      const client = new AwsClient({accessKeyId, secretAccessKey, service: 's3', region, retries: 0});
      response = await client.fetch(endpoint, init);
    }
  } catch {
    if (signal.aborted) throw new Error(provider + ' upload request timed out');
    throw new Error(provider + ' upload request failed');
  }
  if (response.redirected || response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)) {
    throw new Error(provider + ' upload redirect refused');
  }
  if (!response.ok) {
    throw new Error(provider + ' upload failed (HTTP ' + response.status + ')');
  }
  const url = config.makePublic ? publicUrl : provider.toLowerCase() + '://' + bucketName + '/' + encodedPath;
  return {success: true, url, size: blob.size, type: blob.type, path, bucket: bucketName,
    sourceInfo: addMetadata ? source : null};
}
