function cleanText(value, limit = 320) {
  let text = String(value || '').slice(0, 4096).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  text = text.replace(/(?:https?|socks(?:4a?|5h?)):\/\/[^\s"'<>]+/gi, (raw) => {
    try {
      const url = new URL(raw);
      const safePath = url.pathname
        .replace(/\/api\/webhooks\/\d+\/[\w-]+/gi, '/api/webhooks/[redacted]')
        .replace(/\/proxy\/list\/download\/.*/gi, '/proxy/list/download/[redacted]');
      return `${url.host}${safePath}`;
    } catch {
      return '[URL]';
    }
  });
  text = text.replace(/(mega:\/\/[^\s"'<>#]+)#[^/\s"'<>]+/gi, '$1#[redacted]');
  text = text.replace(/cdmhu_[A-Za-z0-9_-]{12,}/gi, 'cdmhu_[redacted]');
  text = text.replace(/\bcd_[a-f0-9]{32}\b/gi, 'cd_[redacted]');
  text = text.replace(/\b(?:bearer|basic)\s+[^\s"',;]+/gi, '[redacted]');
  text = text.replace(/(["']?(?:api[_-]?key|token|password|passwd|secret|cookie|authorization|session)["']?\s*[:=]\s*["']?)[^,;\s}"']+/gi, '$1[redacted]');
  return text.slice(0, limit);
}

function normalizeFailureDetails(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') return null;
  const httpStatus = Number.isInteger(Number(diagnostic.http)) && Number(diagnostic.http) >= 100 && Number(diagnostic.http) <= 599
    ? Number(diagnostic.http)
    : null;
  const contentType = cleanText(diagnostic.contentType, 120);
  const responseSnippet = cleanText(diagnostic.payloadSnippet, 320);
  const details = {};
  if (httpStatus !== null) details.httpStatus = httpStatus;
  if (contentType) details.contentType = contentType;
  if (responseSnippet) details.responseSnippet = responseSnippet;
  return Object.keys(details).length > 0 ? details : null;
}

module.exports = { normalizeFailureDetails, cleanText };
