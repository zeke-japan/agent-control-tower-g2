'use strict';
// Minimal HTTPS client for the cloud relay. Every call has a hard timeout. Only https origins are accepted,
// except http://127.0.0.1:<port> (local development server and automated tests).
const ORIGIN_RE = /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/127\.0\.0\.1:\d+)$/;
class CallError extends Error {
  constructor(status, code) {
    super(code || `http_${status}`);
    this.status = status; // 0 = network / timeout / bad response
    this.code = code;
  }
}
function validOrigin(api) {
  return typeof api === 'string' && ORIGIN_RE.test(api);
}
async function call(api, method, path, { token, body, timeoutMs = 3000 } = {}) {
  if (!validOrigin(api)) throw new CallError(0, 'bad_api_origin');
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(api + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CallError(0, 'network');
  }
  let text;
  try {
    text = await res.text();
  } catch {
    throw new CallError(0, 'network');
  }
  if (text.length > 16384) throw new CallError(0, 'response_too_large');
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new CallError(0, 'bad_json');
  }
  if (!res.ok) throw new CallError(res.status, json && typeof json.error === 'string' ? json.error : undefined);
  return json;
}
module.exports = { call, CallError, validOrigin };
