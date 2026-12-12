'use strict';
// Lambda entry point (API Gateway HTTP API, payload v2) and a transport-neutral router used by the local server.
// Logging: never logs bodies, headers, tokens, query strings or display strings. Only route, status and error code.
const { createDomain, ApiError } = require('./domain');

const MAX_BODY = 4096;
const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
};
const routes = [
  ['POST', /^\/v1\/setup$/, 'setup', false],
  ['POST', /^\/v1\/pc\/pairing-code$/, 'pcPairingCode', true],
  ['GET', /^\/v1\/pc\/status$/, 'pcStatus', true],
  ['POST', /^\/v1\/pc\/test-notification$/, 'testNotification', true],
  ['DELETE', /^\/v1\/account$/, 'deleteAccount', true],
  ['POST', /^\/v1\/pair$/, 'pair', false],
  ['POST', /^\/v1\/requests$/, 'register', true],
  ['POST', /^\/v1\/requests\/([^/]+)\/poll$/, 'poll', true],
  ['POST', /^\/v1\/requests\/([^/]+)\/withdraw$/, 'withdraw', true],
  ['POST', /^\/v1\/notices$/, 'notice', true],
  ['POST', /^\/v1\/events\/turn-end$/, 'turnEnd', true],
  ['GET', /^\/v1\/g2\/state$/, 'g2State', true],
  ['POST', /^\/v1\/g2\/requests\/([^/]+)\/allow-intent$/, 'intent', true],
  ['POST', /^\/v1\/g2\/requests\/([^/]+)\/allow-cancel$/, 'cancel', true],
  ['POST', /^\/v1\/g2\/requests\/([^/]+)\/decision$/, 'decide', true],
  ['POST', /^\/v1\/g2\/requests\/([^/]+)\/defer$/, 'defer', true],
  ['POST', /^\/v1\/g2\/disconnect$/, 'disconnect', true],
  ['GET', /^\/v1\/widget$/, 'widget', false],
  ['POST', /^\/v1\/widget$/, 'widget', false],
  ['POST', /^\/v1\/notify$/, 'notify', false],
];

// req: { method, path, headers (lower-case), body (string), ip }
async function route(domain, req, log = () => {}) {
  const started = Date.now();
  let status = 500;
  let code = 'internal';
  let name = 'unknown';
  try {
    if (req.method === 'OPTIONS') {
      status = 204;
      name = 'options';
      code = 'ok';
      return { status, headers: { ...BASE_HEADERS, 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-EvenHub-Recipient-Id,X-EvenHub-Plugin-Version', 'Access-Control-Max-Age': '600' }, body: '' };
    }
    let match = null;
    let r;
    for (const [m, re, n, needsAuth] of routes) {
      const x = re.exec(req.path || '');
      if (x) {
        if (m !== req.method) {
          match = match || 'method';
          continue;
        }
        r = { n, needsAuth, id: x[1] };
        break;
      }
    }
    // Only the widget route reads the query string (the Even App's GET data request carries the widget key there).
    const query = {};
    if (r && r.n === 'widget' && typeof req.query === 'string' && req.query.length <= 512) {
      for (const [k, v] of new URLSearchParams(req.query)) if (k === 'key') query.key = v;
    }
    if (!r) throw new ApiError(match ? 405 : 404, match ? 'method_not_allowed' : 'not_found');
    name = r.n;
    let body = {};
    if (req.method === 'POST') {
      const raw = req.body || '';
      if (Buffer.byteLength(raw) > MAX_BODY) throw new ApiError(413, 'too_large');
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (raw.length && ct !== 'application/json') throw new ApiError(415, 'unsupported_media_type');
      try {
        body = raw.length ? JSON.parse(raw) : {};
      } catch {
        throw new ApiError(400, 'bad_json');
      }
    }
    const authz = String(req.headers.authorization || '');
    const token = /^Bearer (\S{1,128})$/.exec(authz)?.[1];
    if (r.needsAuth && !token) throw new ApiError(401, 'unauthorized');
    const out = await domain[r.n]({ token, id: r.id, body, query, ip: req.ip, recipient: req.headers['x-evenhub-recipient-id'] });
    status = out.status;
    code = 'ok';
    return { status, headers: BASE_HEADERS, body: JSON.stringify(out.body) };
  } catch (e) {
    if (e instanceof ApiError) {
      status = e.status;
      code = e.code;
    } else {
      code = 'internal';
      name = `${name}:${(e && e.name) || 'Error'}`; // error type only; messages may contain data
    }
    return { status, headers: BASE_HEADERS, body: JSON.stringify({ error: code }) };
  } finally {
    log({ route: name, status, code, ms: Date.now() - started });
  }
}

let domain = null;
function getDomain() {
  if (!domain) {
    const { DynamoStore } = require('./store-dynamo');
    domain = createDomain({ store: new DynamoStore({ table: process.env.TABLE_NAME }) });
  }
  return domain;
}
// AWS Lambda handler (HTTP API payload format 2.0)
async function handler(event) {
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = v;
  const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  const res = await route(getDomain(), {
    method: event.requestContext?.http?.method || 'GET',
    path: event.rawPath || event.requestContext?.http?.path || '/',
    query: event.rawQueryString || '',
    headers,
    body,
    ip: event.requestContext?.http?.sourceIp || '',
  }, (entry) => console.log(JSON.stringify(entry)));
  return { statusCode: res.status, headers: res.headers, body: res.body };
}
module.exports = { handler, route };
