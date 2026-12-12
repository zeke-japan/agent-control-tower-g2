'use strict';
// Phase 3: G2 専用リスナー（既定で無効）。127.0.0.1 の別ポート（暫定 47616）にのみバインドする。
//
// - 提供するのは、G2 アプリの静的ファイル（/g2/）と G2 用 API（/g2-api/）だけ。
//   Hook API と admin API は提供しない（トークンも持たない）。それ以外のパスはすべて 404。
// - Tailscale serve からは、このリスナーにのみ転送する（人間が設定する）。
// - 認証: G2 セッショントークン（ペアリングコードと引き換えに発行）。admin / hook トークンでは通らない。
// - Host / Origin の検証、Bearer + application/json 必須、本文サイズ上限は Phase 2 と同じ方針。CORS は許可しない
//   （G2 アプリは同一 origin から配信するため不要）。
// - ログ: トークン、コード、ナンス、本文、ファイル内容は出力しない。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { RelayError, ID_RE } = require('./store');
const { readJson } = require('./http-util');
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};
// ビルド済みの G2 アプリを起動時に読み込む（許可リスト方式。パス結合によるファイル読み出しは行わない）。
function loadAssets(dir, maxBytes) {
  const assets = new Map();
  let total = 0;
  const walk = (abs, rel, depth) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, ent.name);
      const r = rel + '/' + ent.name;
      if (ent.isDirectory() && depth < 2) walk(a, r, depth + 1);
      else if (ent.isFile() && TYPES[path.extname(ent.name)] && assets.size < 200) {
        const buf = fs.readFileSync(a);
        total += buf.length;
        if (total > maxBytes) throw new Error('g2 assets too large');
        assets.set('/g2' + r, [TYPES[path.extname(ent.name)], buf]);
      }
    }
  };
  try {
    walk(dir, '', 0);
  } catch (e) {
    if (e && e.code === 'ENOENT') return new Map();
    throw e;
  }
  const index = assets.get('/g2/index.html');
  if (index) assets.set('/g2/', index);
  return assets;
}
function createG2Server({ cfg, store, auth, audit, displayTarget }) {
  const assets = loadAssets(cfg.g2DistDir, cfg.g2MaxAssetBytes);
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!(e instanceof RelayError)) e = new RelayError(500, 'internal');
      send(res, e.status, { error: e.code });
    });
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 2000;
  function send(res, status, body, extra = {}) {
    if (res.headersSent) return res.end();
    const isBuf = Buffer.isBuffer(body);
    res.writeHead(status, {
      'Content-Type': isBuf ? extra.type : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': isBuf ? PAGE_CSP : API_CSP,
      ...(status === 413 ? { Connection: 'close' } : {}),
    });
    res.end(isBuf ? body : JSON.stringify(body));
  }
  function checkHostAndOrigin(req) {
    const port = server.address() && server.address().port;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    for (const h of cfg.g2AllowedHosts) {
      hosts.add(h);
      hosts.add(`${h}:443`);
      origins.add(`https://${h}`);
    }
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) throw new RelayError(403, 'bad_host');
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) throw new RelayError(403, 'bad_origin');
  }
  function session(req) {
    const m = /^Bearer ([0-9a-f]{64})$/.exec(typeof req.headers.authorization === 'string' ? req.headers.authorization : '');
    const s = m ? auth.authenticate(m[1]) : null;
    if (!s) throw new RelayError(401, 'unauthorized');
    return s;
  }
  const view = () => store.g2View(displayTarget);
  async function handle(req, res) {
    checkHostAndOrigin(req);
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) throw new RelayError(400, 'bad_request');
    // ルーティングは pathname の完全一致で判定する。クエリ文字列は静的配信でも API でも使わない（無視する）。
    // 例: /g2/?preview は /g2/ と同じ index.html を返す（preview の判定は G2 アプリ側のみ）。
    const { pathname } = new URL(req.url, 'http://localhost');
    const m = req.method;
    if (m === 'GET' && assets.has(pathname)) {
      const [type, buf] = assets.get(pathname);
      return send(res, 200, buf, { type });
    }
    if (m === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true });
    let r;
    if (pathname === '/g2-api/pair') {
      if (m !== 'POST') throw new RelayError(405, 'method_not_allowed');
      const body = await readJson(req, cfg.bodyMax);
      const out = auth.pair(body.code);
      return send(res, 200, { token: out.token, expires_in_ms: out.expires_in_ms });
    }
    if (pathname === '/g2-api/state') {
      if (m !== 'GET') throw new RelayError(405, 'method_not_allowed');
      const s = session(req);
      const v = view();
      const last = s.last ? { id: s.last.id, decision: s.last.decision, status: store.statusOf(s.last.id), ago_ms: auth.now() - s.last.at } : null;
      return send(res, 200, { ...v, last, session_remaining_ms: Math.max(0, s.expires - auth.now()) });
    }
    if ((r = /^\/g2-api\/requests\/([^/]+)\/(allow-intent|allow-cancel|decision)$/.exec(pathname))) {
      if (m !== 'POST') throw new RelayError(405, 'method_not_allowed');
      const s = session(req);
      const body = await readJson(req, cfg.bodyMax);
      const id = r[1];
      if (r[2] === 'allow-cancel') {
        auth.cancelNonce(s);
        return send(res, 200, { ok: true });
      }
      // 決定の拒否を監査ログに記録する（id は書式が正しい場合のみ。トークン・ナンス・本文は記録しない）。
      const decisionLabel = body.decision === 'allow' || body.decision === 'deny' ? body.decision : 'invalid';
      const rejected = (reason) =>
        audit('g2_decision_rejected', { ...(ID_RE.test(id) ? { id } : {}), sid: s.sid, decision: decisionLabel, reason });
      // 画面に表示した ID と fp（要求内容の指紋の先頭）に固定する。一致しなければ何も処理しない。
      let rec;
      try {
        rec = store.g2Check(id, body.fp);
      } catch (e) {
        if (r[2] === 'decision' && e instanceof RelayError) rejected(`request_${e.code}`);
        throw e;
      }
      if (r[2] === 'allow-intent') {
        const out = auth.issueNonce(s, rec.id, rec.fingerprint, rec.expires_at - auth.now());
        return send(res, 200, { nonce: out.nonce, expires_in_ms: out.expires_in_ms });
      }
      // decision
      if (body.decision === 'deny') {
        auth.cancelNonce(s); // Deny が確定したら、保留中の Allow 確認は破棄する
        const out = store.decide(rec.id, 'deny');
        s.last = { id: rec.id, decision: 'deny', at: auth.now() };
        audit('g2_decision', { id: rec.id, sid: s.sid, decision: 'deny' });
        return send(res, 200, out);
      }
      if (body.decision === 'allow') {
        const reason = auth.consumeNonce(s, body.nonce, rec.id, rec.fingerprint);
        if (reason !== 'ok') {
          rejected(reason);
          // 期限切れは利用者に理由を示して再確認できるよう、別のエラーコードで返す。
          throw new RelayError(403, reason === 'nonce_expired' ? 'confirmation_expired' : 'confirmation_required');
        }
        const out = store.decide(rec.id, 'allow');
        s.last = { id: rec.id, decision: 'allow', at: auth.now() };
        audit('g2_decision', { id: rec.id, sid: s.sid, decision: 'allow' });
        return send(res, 200, out);
      }
      rejected('bad_decision');
      throw new RelayError(400, 'bad_decision');
    }
    throw new RelayError(404, 'not_found');
  }
  return { server, assets };
}
module.exports = { createG2Server, loadAssets };
