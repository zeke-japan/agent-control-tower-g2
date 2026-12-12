'use strict';
// Phase 2 ローカル中継サーバー。Node.js 標準機能のみ。127.0.0.1 にのみバインドする。
//
// 認証: hook トークン（登録・poll のみ）と admin トークン（一覧・決定のみ）を分離。
// 防御: Host 検証（DNS rebinding）、Origin 検証、Bearer + application/json 必須（CSRF）、本文サイズ上限。
// ログ: トークン・リクエスト本文・ファイル内容は出力しない。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getRelayConfig } = require('./config');
const { Store, RelayError } = require('./store');
const { readJson } = require('./http-util');
const { G2Auth } = require('./g2-auth');
const { createG2Server } = require('./g2-server');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// 監査ログ: id と状態のみ。サイズ上限を超えたら .1 に退避する（最大 2 ファイル）。
function makeAudit(cfg) {
  return (ev, fields = {}) => {
    try {
      fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o700 });
      try {
        if (fs.statSync(cfg.auditFile).size >= cfg.auditMaxBytes) fs.renameSync(cfg.auditFile, cfg.auditFile + '.1');
      } catch {
        /* ファイル未作成 */
      }
      fs.appendFileSync(cfg.auditFile, JSON.stringify({ ts: new Date().toISOString(), ev, ...fields }) + '\n', {
        mode: 0o600,
      });
    } catch {
      /* 監査ログの失敗でサーバーを止めない */
    }
  };
}

function tokenOk(header, expected) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(typeof header === 'string' ? header : '');
  return !!m && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
}

function createRelay(opts = {}) {
  const cfg = opts.cfg || getRelayConfig();
  const audit = opts.audit || makeAudit(cfg);
  const hookToken = opts.hookToken || crypto.randomBytes(32).toString('hex');
  const adminToken = opts.adminToken || crypto.randomBytes(32).toString('hex');
  const store = new Store({
    now: opts.now,
    ttlMs: cfg.requestTtlMs,
    maxActive: cfg.maxActive,
    maxFinished: cfg.maxFinished,
    retentionMs: cfg.retentionMs,
    target: cfg.target,
    onEvent: (type, r) => audit(type, r.decision ? { id: r.id, status: r.status, decision: r.decision } : { id: r.id, status: r.status }),
  });
  const displayTarget = (p) => (p.startsWith(cfg.home + path.sep) ? '~' + p.slice(cfg.home.length) : p);
  // Phase 3: G2 連携（既定で無効）。有効時のみ、G2 専用のループバックリスナーを別ポートに作る。
  let g2 = null;
  if (cfg.g2Enabled) {
    const auth = new G2Auth({
      now: opts.now,
      pairTtlMs: cfg.g2PairTtlMs,
      sessionTtlMs: cfg.g2SessionTtlMs,
      nonceTtlMs: cfg.g2NonceTtlMs,
      maxCodes: cfg.g2MaxCodes,
      maxSessions: cfg.g2MaxSessions,
      failLimit: cfg.g2PairFailLimit,
      failWindowMs: cfg.g2PairFailWindowMs,
      onEvent: (ev, f) => audit(ev, f),
    });
    g2 = { auth, ...createG2Server({ cfg, store, auth, audit, displayTarget }) };
  }
  const assets = {
    '/': ['text/html; charset=utf-8', fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'))],
    '/app.js': ['text/javascript; charset=utf-8', fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'))],
  };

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
      'Content-Security-Policy': CSP,
      ...(status === 413 ? { Connection: 'close' } : {}),
    });
    res.end(isBuf ? body : JSON.stringify(body));
  }

  function checkHostAndOrigin(req) {
    const port = server.address() && server.address().port;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) throw new RelayError(403, 'bad_host');
    const origin = req.headers.origin;
    if (origin !== undefined && ![...hosts].some((h) => origin === `http://${h}`)) throw new RelayError(403, 'bad_origin');
  }

  async function handle(req, res) {
    checkHostAndOrigin(req);
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) throw new RelayError(400, 'bad_request');
    const { pathname } = new URL(req.url, 'http://localhost');
    const m = req.method;

    if (m === 'GET' && assets[pathname]) return send(res, 200, assets[pathname][1], { type: assets[pathname][0] });
    if (m === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true });

    let r;
    if ((r = /^\/api\/hook\/requests$/.exec(pathname))) {
      if (m !== 'POST') throw new RelayError(405, 'method_not_allowed');
      if (!tokenOk(req.headers.authorization, hookToken)) throw new RelayError(401, 'unauthorized');
      const body = await readJson(req, cfg.bodyMax);
      return send(res, 201, store.register(body));
    }
    if ((r = /^\/api\/hook\/requests\/([^/]+)\/poll$/.exec(pathname))) {
      if (m !== 'POST') throw new RelayError(405, 'method_not_allowed');
      if (!tokenOk(req.headers.authorization, hookToken)) throw new RelayError(401, 'unauthorized');
      const body = await readJson(req, cfg.bodyMax);
      return send(res, 200, store.poll(r[1], body.fingerprint));
    }
    if (pathname === '/api/g2/status' || pathname === '/api/g2/pairing' || pathname === '/api/g2/revoke') {
      // admin 専用。G2 が無効なら存在しないものとして扱う（認証前に有効・無効を漏らさない）。
      if (!tokenOk(req.headers.authorization, adminToken)) throw new RelayError(401, 'unauthorized');
      if (!g2) throw new RelayError(404, 'g2_disabled');
      const want = pathname === '/api/g2/status' ? 'GET' : 'POST';
      if (m !== want) throw new RelayError(405, 'method_not_allowed');
      if (pathname === '/api/g2/status') {
        const base = cfg.g2PublicUrl || `http://127.0.0.1:${g2.server.address().port}`;
        return send(res, 200, { enabled: true, base_url: base, ...g2.auth.counts() });
      }
      const body = await readJson(req, cfg.bodyMax);
      void body;
      if (pathname === '/api/g2/revoke') return send(res, 200, { revoked: g2.auth.revokeAll() });
      const out = g2.auth.issuePairingCode();
      const base = cfg.g2PublicUrl || `http://127.0.0.1:${g2.server.address().port}`;
      // 表示用 URL。コードは fragment に入れる（サーバーのログ・Referer に残らない）。1 回限り・短命。
      return send(res, 201, { url: `${base}/g2/#pair=${out.code}`, expires_at: out.expires_at });
    }
    if (/^\/api\/requests$/.test(pathname)) {
      if (m !== 'GET') throw new RelayError(405, 'method_not_allowed');
      if (!tokenOk(req.headers.authorization, adminToken)) throw new RelayError(401, 'unauthorized');
      return send(res, 200, store.view(displayTarget));
    }
    if ((r = /^\/api\/requests\/([^/]+)\/decision$/.exec(pathname))) {
      if (m !== 'POST') throw new RelayError(405, 'method_not_allowed');
      if (!tokenOk(req.headers.authorization, adminToken)) throw new RelayError(401, 'unauthorized');
      const body = await readJson(req, cfg.bodyMax);
      return send(res, 200, store.decide(r[1], body.decision));
    }
    throw new RelayError(404, 'not_found');
  }

  return { server, store, cfg, hookToken, adminToken, g2 };
}

// 起動。127.0.0.1 固定。hook トークンのみファイルに書く（admin トークンはメモリのみ）。
function startRelay(opts = {}) {
  const relay = createRelay(opts);
  const { cfg, server, g2 } = relay;
  const listen = (srv, port) =>
    new Promise((res, rej) => {
      srv.once('error', rej);
      srv.listen(port, '127.0.0.1', res);
    });
  return (async () => {
    await listen(server, cfg.port);
    try {
      // G2 専用リスナー（有効時のみ）。127.0.0.1 の別ポート。
      if (g2) await listen(g2.server, cfg.g2Port);
      fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${cfg.hookTokenFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, relay.hookToken + '\n', { mode: 0o600 });
      fs.renameSync(tmp, cfg.hookTokenFile);
    } catch (e) {
      if (g2) g2.server.close();
      server.close();
      throw e;
    }
    return {
      ...relay,
      port: server.address().port,
      g2Port: g2 ? g2.server.address().port : null,
      close: () =>
        new Promise((r) => {
          try {
            fs.unlinkSync(cfg.hookTokenFile);
          } catch {
            /* 既に無い */
          }
          if (g2) {
            g2.server.close();
            g2.server.closeAllConnections();
          }
          server.close(() => r());
          server.closeAllConnections();
        }),
    };
  })();
}
module.exports = { createRelay, startRelay, makeAudit };

if (require.main === module) {
  startRelay()
    .then((r) => {
      // 操作用の表示。admin トークンを含むため、ログやファイルに保存しないこと。
      console.log(`Kiro Control Tower relay: listening on http://127.0.0.1:${r.port} (localhost only)`);
      console.log('管理画面 URL（このターミナルにのみ表示。共有・記録しないでください）:');
      console.log(`  http://127.0.0.1:${r.port}/#t=${r.adminToken}`);
      if (r.g2Port) {
        console.log(`G2 listener: http://127.0.0.1:${r.g2Port} (localhost only; G2 routes only). Pair from the admin page.`);
        if (r.g2.assets.size === 0) console.log('  warning: apps/g2/dist is missing. Run: npm --prefix apps/g2 run build');
      }
      const stop = () => r.close().then(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      console.error(`failed to start: ${e && e.code ? e.code : 'error'}`);
      process.exit(1);
    });
}
