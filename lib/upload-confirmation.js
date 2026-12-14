const SUPPORTED_HOSTERS = new Set([
  'doodstream.com',
  'voe.sx',
  'vidmoly.me',
  'byse.sx',
  'clouddrop.cc'
]);

const FILE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
const FILENAME_ECHO_EXT_RE = /\.[a-z0-9]{2,5}$/i;
const HOSTER_RESULT_DOMAINS = {
  'doodstream.com': [
    'doodstream.com',
    'dood.to',
    'dood.la',
    'dood.so',
    'dsvplay.com',
    'dood.wf',
    'dood.yt',
    'dood.re',
    'dood.pm',
    'dood.sh',
    'dood.cx',
    'dood.li',
    'dood.watch',
    'ds2play.com',
    'd0000d.com',
    'd000d.com',
    'myvidplay.com',
    'vidply.com',
    'do7go.com',
    'doply.net'
  ],
  'vidmoly.me': ['vidmoly.me', 'vidmoly.to', 'vidmoly.net', 'vidmoly.biz']
};

function isExpectedHostUrl(value, expectedHost) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    const url = new URL(value.trim());
    const hostname = url.hostname.toLowerCase();
    const acceptedDomains = HOSTER_RESULT_DOMAINS[expectedHost] || [expectedHost];
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && acceptedDomains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function getUrlHost(value) {
  try {
    return new URL(String(value || '').trim()).hostname.toLowerCase();
  } catch {
    return 'invalid';
  }
}

function normalizeHosterUrl(value, expectedHost) {
  if (typeof value !== 'string' || value.trim() === '') return value;
  const trimmed = value.trim();
  const domains = HOSTER_RESULT_DOMAINS[expectedHost];
  if (!domains) return trimmed;
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    const matchesDomain = domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`));
    if (hostname !== expectedHost && matchesDomain) {
      url.hostname = expectedHost;
      return url.toString();
    }
  } catch {}
  return trimmed;
}

function normalizeConfirmedResult(result, hoster, fileCode) {
  const rawDownload = typeof result.download_url === 'string' ? result.download_url.trim() : result.download_url;
  const rawEmbed = typeof result.embed_url === 'string' ? result.embed_url.trim() : result.embed_url;
  const downloadUrl = normalizeHosterUrl(rawDownload, hoster);
  const embedUrl = normalizeHosterUrl(rawEmbed, hoster);
  if (
    fileCode === result.file_code
    && downloadUrl === result.download_url
    && embedUrl === result.embed_url
  ) {
    return result;
  }
  return {
    ...result,
    file_code: fileCode,
    download_url: downloadUrl,
    embed_url: embedUrl
  };
}

function assertUploadConfirmation(result, hoster) {
  const expectedHost = typeof hoster === 'string' ? hoster.trim().toLowerCase() : '';
  const fileCode = typeof result?.file_code === 'string' ? result.file_code.trim() : '';
  const urls = [result?.download_url, result?.embed_url].filter(value => (
    value !== null
    && value !== undefined
    && !(typeof value === 'string' && value.trim() === '')
  ));
  const supported = SUPPORTED_HOSTERS.has(expectedHost);
  const validCode = FILE_CODE_PATTERN.test(fileCode);
  const hasUrls = urls.length > 0;
  const validUrls = hasUrls && urls.every(value => isExpectedHostUrl(value, expectedHost));
  const explicitlyRejected = Boolean(result && result.fileRejected === true);
  if (supported && validCode && validUrls && !explicitlyRejected) {
    return normalizeConfirmedResult(result, expectedHost, fileCode);
  }
  const isFilenameEcho = !validCode && fileCode.indexOf('.') > 0 && FILENAME_ECHO_EXT_RE.test(fileCode);
  const reason = !supported
    ? 'unsupported_hoster'
    : (explicitlyRejected
      ? 'file_rejected'
      : (!validCode ? 'invalid_file_code' : (!hasUrls ? 'missing_urls' : 'unexpected_host')));
  const error = new Error(`Upload zu ${hoster || 'unbekanntem Hoster'} wurde nicht bestätigt`);
  error.uploadUnconfirmed = true;
  if (explicitlyRejected) {
    error.fileRejected = true;
    error.hosterTransient = false;
  } else if (isFilenameEcho && expectedHost !== 'vidmoly.me') {
    error.filenameEcho = true;
    error.hosterTransient = false;
  } else {
    error.hosterTransient = true;
  }
  error.diagnostic = {
    payloadSnippet: JSON.stringify({
      reason,
      fileCodeLength: fileCode.length,
      fileCodeHasDot: fileCode.includes('.'),
      ...(isFilenameEcho ? { filenameEcho: true } : {}),
      ...(explicitlyRejected ? { fileRejected: true } : {}),
      urlHosts: urls.map(getUrlHost)
    })
  };
  throw error;
}

module.exports = { assertUploadConfirmation };
