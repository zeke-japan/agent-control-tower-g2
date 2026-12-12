'use strict';
// Phase 3: G2 専用リスナーと G2 用 API の統合テスト。一時ディレクトリと一時ポートのみを使う。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startRelay } = require('../server');
const { makeEnv, request, payloadFor, SECRET } = require('./helpers');
function makeDist(withIndex = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kct-g2dist-'));
  if (withIndex) {
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>G2-INDEX</title>');
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("g2")');
    fs.writeFileSync(path.join(dir, 'assets', 'ignored.map.bak'), 'x');
  }
  return dir;
}
async function withG2(opts, fn) {
  const env = makeEnv({ g2Enabled: true, g2Port: 0, g2DistDir: opts.dist || makeDist(), ...(opts.cfg || {}) });
  const clock = { t: 5_000_000 };
  const relay = await startRelay({ cfg: env.cfg, ...(opts.fakeClock ? { now: () => clock.t } : {}) });
  const c = { env, relay, clock, port: relay.port, gp: relay.g2Port, H: relay.hookToken, A: relay.adminToken };
  try {
    await fn(c);
  } finally {
    await relay.close();
  }
}
const register = (c, over) => request(c.port, 'POST', '/api/hook/requests', { token: c.H, body: payloadFor(c.env, over) });
const hookPoll = (c, r) => request(c.port, 'POST', `/api/hook/requests/${r.id}/poll`, { token: c.H, body: { fingerprint: r.fingerprint } });
const adminDecide = (c, id, decision) => request(c.port, 'POST', `/api/requests/${id}/decision`, { token: c.A, body: { decision } });
async function pair(c) {
  const p = await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
  assert.equal(p.status, 201);
  const code = /#pair=([0-9a-f]{64})$/.exec(p.json.url)[1];
  const r = await request(c.gp, 'POST', '/g2-api/pair', { body: { code } });
  assert.equal(r.status, 200);
  return r.json.token;
}
const state = (c, t) => request(c.gp, 'GET', '/g2-api/state', { token: t });
const intent = (c, t, r, fp) => request(c.gp, 'POST', `/g2-api/requests/${r.id}/allow-intent`, { token: t, body: { fp: fp === undefined ? r.fingerprint.slice(0, 8) : fp } });
const g2Decide = (c, t, r, body) => request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: t, body: { fp: r.fingerprint.slice(0, 8), ...body } });
const regOne = async (c, over) => {
  const r = await register(c, over);
  assert.equal(r.status, 201);
  return r.json;
};
test('既定では G2 は無効: G2 リスナーは作られず、G2 用の API も存在しない', async () => {
  const env = makeEnv();
  const relay = await startRelay({ cfg: env.cfg });
  try {
    assert.equal(env.cfg.g2Enabled, false);
    assert.equal(relay.g2Port, null);
    assert.equal(relay.g2, null);
    assert.equal((await request(relay.port, 'GET', '/api/g2/status')).status, 401);
    assert.equal((await request(relay.port, 'GET', '/api/g2/status', { token: relay.adminToken })).status, 404);
    assert.equal((await request(relay.port, 'POST', '/api/g2/pairing', { token: relay.adminToken, body: {} })).status, 404);
    assert.equal((await request(relay.port, 'GET', '/g2-api/state')).status, 404);
    assert.equal((await request(relay.port, 'GET', '/g2/')).status, 404);
  } finally {
    await relay.close();
  }
});
test('G2 リスナーは 127.0.0.1 の別ポートにのみバインドする', () =>
  withG2({}, async (c) => {
    assert.equal(c.relay.g2.server.address().address, '127.0.0.1');
    assert.equal(c.relay.server.address().address, '127.0.0.1');
    assert.notEqual(c.gp, c.port);
    assert.equal(c.env.cfg.g2Host, '127.0.0.1');
  }));
test('G2 リスナーは admin API / Hook API / 管理画面を提供しない（トークンがあっても 404）', () =>
  withG2({}, async (c) => {
    const calls = [
      ['GET', '/api/requests', c.A],
      ['POST', '/api/requests/' + 'a'.repeat(32) + '/decision', c.A, { decision: 'allow' }],
      ['POST', '/api/hook/requests', c.H, payloadFor(c.env)],
      ['POST', '/api/hook/requests/' + 'a'.repeat(32) + '/poll', c.H, { fingerprint: 'a'.repeat(64) }],
      ['GET', '/api/g2/status', c.A],
      ['POST', '/api/g2/pairing', c.A, {}],
      ['POST', '/api/g2/revoke', c.A, {}],
      ['GET', '/', null],
      ['GET', '/app.js', null],
    ];
    for (const [m, p, tok, body] of calls) {
      const r = await request(c.gp, m, p, { token: tok || undefined, body });
      assert.equal(r.status, 404, `${m} ${p}`);
    }
    // 逆方向: 既存リスナーは G2 の API を提供しない
    assert.equal((await request(c.port, 'GET', '/g2-api/state')).status, 404);
    assert.equal((await request(c.port, 'GET', '/g2/')).status, 404);
  }));
test('admin / hook トークンは G2 の API では使えない', () =>
  withG2({}, async (c) => {
    for (const tok of [c.A, c.H, undefined, 'x']) {
      assert.equal((await state(c, tok)).status, 401);
    }
    const r = await regOne(c);
    for (const tok of [c.A, c.H]) {
      assert.equal((await request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: tok, body: { decision: 'deny', fp: r.fingerprint.slice(0, 8) } })).status, 401);
    }
    assert.equal((await state(c, await pair(c))).json.pending_count, 1, '拒否されても要求は残る');
  }));
test('静的配信: 許可リスト方式。ディレクトリトラバーサル不可、CSP・no-store を付ける', () =>
  withG2({}, async (c) => {
    const idx = await request(c.gp, 'GET', '/g2/');
    assert.equal(idx.status, 200);
    assert.match(idx.text, /G2-INDEX/);
    assert.match(idx.headers['content-type'], /text\/html/);
    assert.equal(idx.headers['cache-control'], 'no-store');
    assert.match(idx.headers['content-security-policy'], /default-src 'none'/);
    assert.match(idx.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal((await request(c.gp, 'GET', '/g2/index.html')).status, 200);
    assert.equal((await request(c.gp, 'GET', '/g2/assets/app.js')).status, 200);
    for (const p of ['/g2', '/g2/assets/ignored.map.bak', '/g2/../package.json', '/g2/%2e%2e/x', '/g2/assets/']) {
      assert.equal((await request(c.gp, 'GET', p)).status, 404, p);
    }
    assert.equal((await request(c.gp, 'POST', '/g2/')).status, 404);
  }));
test('回帰: クエリ文字列付きの URL も pathname で判定する（/g2/?preview が 200）', () =>
  withG2({ cfg: { g2AllowedHosts: ['mac.tailnet-x.ts.net'] } }, async (c) => {
    const ts = { Host: 'mac.tailnet-x.ts.net' };
    for (const p of ['/g2/?preview', '/g2/?preview=1', '/g2/?', '/g2/index.html?preview', '/g2/?preview#pair=x']) {
      for (const headers of [{}, ts]) {
        const r = await request(c.gp, 'GET', p, { headers });
        assert.equal(r.status, 200, `${p} ${headers.Host || 'loopback'}`);
        assert.match(r.text, /G2-INDEX/);
        assert.match(r.headers['content-security-policy'], /default-src 'none'/, 'CSP は同じ');
        assert.equal(r.headers['cache-control'], 'no-store');
      }
    }
    assert.equal((await request(c.gp, 'GET', '/g2/assets/app.js?v=1')).status, 200);
    // クエリを付けても、許可していないパス・ルート・admin / Hook API は開かない
    const denied = [
      '/?preview', '/', '/?x=/g2/', '/index.html?preview', '/g2?preview', '/g2/assets/?x', '/g2/../package.json?preview',
      '/g2/%2e%2e/package.json?preview', '/g2/..%2fpackage.json', '/g2/assets/ignored.map.bak?preview', '/app.js?preview',
      '/api/requests?preview', '/api/hook/requests?x=1', '/api/g2/status?preview', '/x?/g2/',
    ];
    for (const p of denied) for (const headers of [{}, ts]) assert.equal((await request(c.gp, 'GET', p, { headers, token: p.startsWith('/api/requests') || p.startsWith('/api/g2') ? c.A : p.startsWith('/api/hook') ? c.H : undefined })).status, 404, p);
    assert.equal((await request(c.gp, 'POST', '/api/hook/requests?x=1', { token: c.H, body: payloadFor(c.env) })).status, 404);
    assert.equal((await request(c.gp, 'POST', '/api/requests/' + 'a'.repeat(32) + '/decision?x', { token: c.A, body: { decision: 'allow' } })).status, 404);
    assert.equal((await request(c.gp, 'POST', '/g2/?preview')).status, 404, 'GET 以外は配信しない');
    // クエリでは Host / Origin / 認証の検証を回避できない
    assert.equal((await request(c.gp, 'GET', '/g2/?preview', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(c.gp, 'GET', '/g2/?preview', { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request(c.gp, 'GET', '/g2-api/state?preview')).status, 401);
    assert.equal((await request(c.gp, 'GET', '/g2-api/state?token=' + c.A)).status, 401, 'クエリのトークンは使わない');
  }));
test('ビルド成果物が無い場合は /g2/ が 404（起動は継続）', () =>
  withG2({ dist: path.join(os.tmpdir(), 'kct-no-such-dist-' + process.pid) }, async (c) => {
    assert.equal((await request(c.gp, 'GET', '/g2/')).status, 404);
    assert.equal(c.relay.g2.assets.size, 0);
  }));
test('Host / Origin の検証: 許可リスト以外は 403', () =>
  withG2({ cfg: { g2AllowedHosts: ['mac.tailnet-x.ts.net'], g2PublicUrl: 'https://mac.tailnet-x.ts.net' } }, async (c) => {
    const ok = (h) => request(c.gp, 'GET', '/healthz', { headers: h });
    assert.equal((await ok({})).status, 200);
    assert.equal((await ok({ Host: `localhost:${c.gp}` })).status, 200);
    assert.equal((await ok({ Host: 'mac.tailnet-x.ts.net' })).status, 200);
    assert.equal((await ok({ Host: 'mac.tailnet-x.ts.net:443' })).status, 200);
    for (const host of ['evil.example', `evil.example:${c.gp}`, 'mac.tailnet-x.ts.net:8080', `127.0.0.1:${c.port}`, 'MAC.tailnet-x.ts.net.evil.com']) {
      const r = await ok({ Host: host });
      assert.equal(r.status, 403, `Host: [${host}] got ${r.status}`);
    }
    assert.equal((await ok({ Origin: 'https://mac.tailnet-x.ts.net' })).status, 200);
    assert.equal((await ok({ Origin: `http://127.0.0.1:${c.gp}` })).status, 200);
    for (const origin of ['https://evil.example', 'http://mac.tailnet-x.ts.net', `http://127.0.0.1:${c.port}`, 'null', 'https://mac.tailnet-x.ts.net:8443']) {
      assert.equal((await ok({ Origin: origin })).status, 403, `Origin: ${origin}`);
    }
    // 追加 Host が未設定のとき、ts.net 名は拒否される
  }));
test('追加 Host を設定しなければ、loopback 以外の Host は常に拒否', () =>
  withG2({}, async (c) => {
    assert.equal((await request(c.gp, 'GET', '/healthz', { headers: { Host: 'mac.tailnet-x.ts.net' } })).status, 403);
    assert.equal((await request(c.gp, 'GET', '/healthz', { headers: { Origin: 'https://mac.tailnet-x.ts.net' } })).status, 403);
  }));
test('CORS は許可しない（Access-Control ヘッダーを返さない）', () =>
  withG2({}, async (c) => {
    const r = await request(c.gp, 'GET', '/g2/', { headers: { Origin: `http://127.0.0.1:${c.gp}` } });
    assert.ok(!Object.keys(r.headers).some((h) => h.startsWith('access-control-')));
    assert.equal((await request(c.gp, 'OPTIONS', '/g2-api/state')).status, 405, 'preflight に許可を返さない');
  }));
test('ペアリング: admin のみ発行、URL は fragment 形式、1 回限り、コードの件数上限', () =>
  withG2({}, async (c) => {
    assert.equal((await request(c.port, 'POST', '/api/g2/pairing', { body: {} })).status, 401);
    assert.equal((await request(c.port, 'POST', '/api/g2/pairing', { token: c.H, body: {} })).status, 401);
    assert.equal((await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, raw: '{}', contentType: 'text/plain' })).status, 415);
    assert.equal((await request(c.port, 'GET', '/api/g2/pairing', { token: c.A })).status, 405);
    const p = await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
    assert.equal(p.status, 201);
    assert.match(p.json.url, new RegExp(`^http://127\\.0\\.0\\.1:${c.gp}/g2/#pair=[0-9a-f]{64}$`));
    const code = p.json.url.split('#pair=')[1];
    const bad = await request(c.gp, 'POST', '/g2-api/pair', { body: { code: 'a'.repeat(64) } });
    assert.equal(bad.status, 401);
    const ok = await request(c.gp, 'POST', '/g2-api/pair', { body: { code } });
    assert.equal(ok.status, 200);
    assert.match(ok.json.token, /^[0-9a-f]{64}$/);
    assert.equal((await request(c.gp, 'POST', '/g2-api/pair', { body: { code } })).status, 401, '再利用不可');
    assert.equal((await request(c.gp, 'POST', '/g2-api/pair', { raw: JSON.stringify({ code }), contentType: 'text/plain' })).status, 415);
    for (let i = 0; i < 5; i++) await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
    const st = await request(c.port, 'GET', '/api/g2/status', { token: c.A });
    assert.equal(st.json.codes, 3);
    assert.equal(st.json.sessions, 1);
    assert.deepEqual(Object.keys(st.json).sort(), ['base_url', 'codes', 'enabled', 'sessions']);
  }));
test('ペアリング URL の基点は KCT_G2_PUBLIC_URL（https のホスト名のみ）', () =>
  withG2({ cfg: { g2PublicUrl: 'https://mac.tailnet-x.ts.net' } }, async (c) => {
    const p = await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
    assert.match(p.json.url, /^https:\/\/mac\.tailnet-x\.ts\.net\/g2\/#pair=[0-9a-f]{64}$/);
  }));
test('ペアリングの失敗が続くと 429、期限切れコードは使えない', () =>
  withG2({ fakeClock: true }, async (c) => {
    const p = await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
    const code = p.json.url.split('#pair=')[1];
    c.clock.t += 120000;
    assert.equal((await request(c.gp, 'POST', '/g2-api/pair', { body: { code } })).status, 401);
    for (let i = 0; i < 9; i++) assert.equal((await request(c.gp, 'POST', '/g2-api/pair', { body: { code: 'b'.repeat(64) } })).status, 401);
    assert.equal((await request(c.gp, 'POST', '/g2-api/pair', { body: { code: 'b'.repeat(64) } })).status, 429);
  }));
test('G2 セッション: 失効（revoke）と有効期限', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t1 = await pair(c);
    assert.equal((await state(c, t1)).status, 200);
    const rv = await request(c.port, 'POST', '/api/g2/revoke', { token: c.A, body: {} });
    assert.equal(rv.json.revoked, 1);
    assert.equal((await state(c, t1)).status, 401);
    const t2 = await pair(c);
    c.clock.t += 4 * 3600 * 1000;
    assert.equal((await state(c, t2)).status, 401);
  }));
test('state: 表示に必要な最小項目だけを返す（絶対パス・session_id・完全な fingerprint・内容は返さない）', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const empty = await state(c, t);
    assert.equal(empty.status, 200);
    assert.equal(empty.json.pending_count, 0);
    assert.equal(empty.json.current, null);
    assert.equal(empty.json.last, null);
    const r = await regOne(c);
    const s = await state(c, t);
    assert.deepEqual(Object.keys(s.json.current).sort(), ['fp', 'id', 'remaining_ms', 'target', 'tool_name', 'waited_ms']);
    assert.equal(s.json.current.id, r.id);
    assert.equal(s.json.current.fp, r.fingerprint.slice(0, 8));
    assert.equal(s.json.current.target, '~/kiro-control-tower-sandbox/probe-target.txt');
    assert.equal(s.json.current.tool_name, 'read_file');
    assert.ok(s.json.current.remaining_ms > 0 && s.json.current.remaining_ms <= 120000);
    for (const forbidden of [c.env.home, SECRET, r.fingerprint, 'sess-test-1', c.A, c.H, t]) assert.ok(!s.text.includes(forbidden), forbidden);
  }));
test('state: 最も古い pending が current。件数を返す', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t = await pair(c);
    const a = await regOne(c);
    c.clock.t += 1000;
    const b = await regOne(c, { session_id: 'sess-2' });
    const s = await state(c, t);
    assert.equal(s.json.pending_count, 2);
    assert.equal(s.json.current.id, a.id);
    assert.equal(s.json.current.waited_ms, 1000);
    await g2Decide(c, t, a, { decision: 'deny' });
    assert.equal((await state(c, t)).json.current.id, b.id);
  }));
test('Deny: ナンス不要。決定受付 → Hook 取得 の状態が区別して見える', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const d = await g2Decide(c, t, r, { decision: 'deny' });
    assert.equal(d.status, 200);
    assert.equal(d.json.status, 'denied');
    let s = await state(c, t);
    assert.equal(s.json.pending_count, 0);
    assert.deepEqual({ id: s.json.last.id, decision: s.json.last.decision, status: s.json.last.status }, { id: r.id, decision: 'deny', status: 'denied' });
    const p = await hookPoll(c, r);
    assert.equal(p.json.decision, 'deny');
    s = await state(c, t);
    assert.equal(s.json.last.status, 'consumed');
    assert.equal((await hookPoll(c, r)).status, 409);
  }));
test('Allow: ナンスなし・不正なナンスは 403 で、要求は pending のまま', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    for (const nonce of [undefined, null, '', 'x', '0'.repeat(64), 5, {}]) {
      const d = await g2Decide(c, t, r, { decision: 'allow', nonce });
      assert.equal(d.status, 403, String(nonce));
      assert.equal(d.json.error, 'confirmation_required');
    }
    assert.equal((await state(c, t)).json.pending_count, 1);
    assert.deepEqual((await hookPoll(c, r)).json, { status: 'pending' });
  }));
test('Allow: intent → 確定の 2 段階。ナンスは 1 回限り。Hook が取得すると consumed', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const i = await intent(c, t, r);
    assert.equal(i.status, 200);
    assert.match(i.json.nonce, /^[0-9a-f]{64}$/);
    assert.ok(i.json.expires_in_ms > 0 && i.json.expires_in_ms <= 30000);
    assert.equal((await state(c, t)).json.pending_count, 1, 'intent だけでは決定されない');
    const d = await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce });
    assert.equal(d.status, 200);
    assert.equal(d.json.status, 'allowed');
    assert.equal((await state(c, t)).json.last.status, 'allowed', '受付済み（Hook 未取得）');
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce })).status, 409, '再利用不可');
    const p = await hookPoll(c, r);
    assert.deepEqual(p.json, { status: 'consumed', decision: 'allow', id: r.id, fingerprint: r.fingerprint });
    assert.equal((await state(c, t)).json.last.status, 'consumed');
  }));
test('ナンスは request ID に紐付く: 別の要求には使えず、使うとナンスは破棄される', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const a = await regOne(c);
    const b = await regOne(c, { session_id: 'sess-2' });
    const i = await intent(c, t, a);
    const d = await g2Decide(c, t, b, { decision: 'allow', nonce: i.json.nonce });
    assert.equal(d.status, 403);
    assert.equal((await g2Decide(c, t, a, { decision: 'allow', nonce: i.json.nonce })).status, 403, '不一致の試行でナンスは破棄済み');
    assert.equal((await state(c, t)).json.pending_count, 2);
  }));
test('新しい intent は古いナンスを破棄する（対象要求の変更）', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const a = await regOne(c);
    const b = await regOne(c, { session_id: 'sess-2' });
    const ia = await intent(c, t, a);
    const ib = await intent(c, t, b);
    assert.equal((await g2Decide(c, t, a, { decision: 'allow', nonce: ia.json.nonce })).status, 403);
    const ib2 = await intent(c, t, b);
    assert.equal((await g2Decide(c, t, b, { decision: 'allow', nonce: ib.json.nonce })).status, 403, '再発行で ib も破棄');
    assert.equal((await g2Decide(c, t, b, { decision: 'allow', nonce: ib2.json.nonce })).status, 200);
  }));
test('ナンスはセッションに紐付く: 別セッションのナンスは使えない', () =>
  withG2({}, async (c) => {
    const t1 = await pair(c);
    const t2 = await pair(c);
    const r = await regOne(c);
    const i = await intent(c, t1, r);
    assert.equal((await g2Decide(c, t2, r, { decision: 'allow', nonce: i.json.nonce })).status, 403);
    assert.equal((await g2Decide(c, t1, r, { decision: 'allow', nonce: i.json.nonce })).status, 200, '他セッションの試行は影響しない');
  }));
test('allow-cancel と Deny は保留中のナンスを破棄する', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const i = await intent(c, t, r);
    const cancel = await request(c.gp, 'POST', `/g2-api/requests/${r.id}/allow-cancel`, { token: t, body: {} });
    assert.equal(cancel.status, 200);
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce })).status, 403);
    const j = await intent(c, t, r);
    assert.equal((await g2Decide(c, t, r, { decision: 'deny' })).status, 200);
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: j.json.nonce })).status, 409);
  }));
test('ナンスの期限（30 秒）と要求の期限（120 秒）。期限切れは confirmation_expired', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const i = await intent(c, t, r);
    assert.equal(i.json.expires_in_ms, 30000);
    c.clock.t += 29999;
    const j0 = await intent(c, t, r); // 置換（i は使えなくなる）
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce })).json.error, 'confirmation_required', '置換済み');
    c.clock.t += 30000;
    const late = await g2Decide(c, t, r, { decision: 'allow', nonce: j0.json.nonce });
    assert.equal(late.status, 403);
    assert.equal(late.json.error, 'confirmation_expired', 'ナンスの期限切れ');
    assert.equal((await state(c, t)).json.pending_count, 1, '要求はまだ有効（再確認できる）');
    assert.equal((await intent(c, t, r)).json.expires_in_ms, 30000, '残り 60 秒なら 30 秒');
    c.clock.t += 40000; // 残り 20001 ms
    const j = await intent(c, t, r);
    assert.equal(j.json.expires_in_ms, 20001, '要求の残り時間で頭打ち（要求の期限を超えない）');
    c.clock.t += j.json.expires_in_ms;
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: j.json.nonce })).status, 410, '要求の期限切れ');
    assert.equal((await intent(c, t, r)).status, 410);
    assert.equal((await g2Decide(c, t, r, { decision: 'deny' })).status, 410);
    assert.equal((await state(c, t)).json.pending_count, 0);
    assert.equal((await hookPoll(c, r)).status, 410);
  }));
test('期限切れで拒否された後、要求が有効なら再確認（新しい intent）で承認できる', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const i = await intent(c, t, r);
    c.clock.t += 30000;
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce })).json.error, 'confirmation_expired');
    assert.equal((await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce })).json.error, 'confirmation_expired', '同じナンスでの再試行は不可');
    const j = await intent(c, t, r);
    const d = await g2Decide(c, t, r, { decision: 'allow', nonce: j.json.nonce });
    assert.equal(d.status, 200);
    assert.equal((await hookPoll(c, r)).json.decision, 'allow');
  }));
test('監査ログ: Allow の拒否理由を区別して記録する（ナンス・トークンは記録しない）', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t = await pair(c);
    const a = await regOne(c);
    const b = await regOne(c, { session_id: 'sess-2' });
    const nonces = [];
    const allow = async (r, nonce, fp) => request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: t, body: { decision: 'allow', fp: fp || r.fingerprint.slice(0, 8), nonce } });
    let i = (await intent(c, t, a)).json.nonce; nonces.push(i);
    c.clock.t += 30000;
    await allow(a, i); // nonce_expired
    await allow(a, 'x'); // nonce_malformed
    await allow(a, '0'.repeat(64)); // nonce_unknown
    i = (await intent(c, t, a)).json.nonce; nonces.push(i);
    const i2 = (await intent(c, t, a)).json.nonce; nonces.push(i2);
    await allow(a, i); // nonce_replaced
    await request(c.gp, 'POST', `/g2-api/requests/${a.id}/allow-cancel`, { token: t, body: {} });
    await allow(a, i2); // nonce_cancelled
    const k = (await intent(c, t, a)).json.nonce; nonces.push(k);
    await allow(b, k); // nonce_binding_mismatch
    const ok = (await intent(c, t, a)).json.nonce; nonces.push(ok);
    assert.equal((await allow(a, ok)).status, 200);
    await allow(a, ok); // request_already_decided（要求が処理済み）
    await allow(b, ok, 'ffffffff'); // request_fingerprint_mismatch
    await request(c.gp, 'POST', `/g2-api/requests/${'c'.repeat(32)}/decision`, { token: t, body: { decision: 'allow', fp: 'aaaaaaaa', nonce: ok } }); // request_not_found
    await request(c.gp, 'POST', '/g2-api/requests/not-an-id/decision', { token: t, body: { decision: 'allow', fp: 'aaaaaaaa' } }); // request_bad_id（id は記録しない）
    await request(c.gp, 'POST', `/g2-api/requests/${b.id}/decision`, { token: t, body: { decision: 'maybe', fp: b.fingerprint.slice(0, 8) } }); // bad_decision
    c.clock.t += 200000;
    await allow(b, ok); // request_expired
    const log = fs.readFileSync(c.env.cfg.auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const rej = log.filter((e) => e.ev === 'g2_decision_rejected');
    assert.deepEqual(rej.map((e) => e.reason), [
      'nonce_expired', 'nonce_malformed', 'nonce_unknown', 'nonce_replaced', 'nonce_cancelled', 'nonce_binding_mismatch',
      'request_already_decided', 'request_fingerprint_mismatch', 'request_not_found', 'request_bad_id', 'bad_decision', 'request_expired',
    ]);
    for (const e of rej) {
      assert.deepEqual(Object.keys(e).filter((k) => !['ts', 'ev', 'id', 'sid', 'decision', 'reason'].includes(k)), []);
      assert.match(e.sid, /^[0-9a-f]{8}$/);
    }
    assert.equal(rej.find((e) => e.reason === 'request_bad_id').id, undefined, '書式不正の id は記録しない');
    assert.equal(rej.find((e) => e.reason === 'bad_decision').decision, 'invalid');
    const text = JSON.stringify(log);
    for (const secret of [...nonces, t, c.A, c.H]) assert.ok(!text.includes(secret));
    assert.ok(!/[0-9a-f]{64}/.test(text), '64 桁の値（ナンス・ハッシュ・トークン）は記録しない');
    const intents = log.filter((e) => e.ev === 'g2_intent');
    assert.ok(intents.length >= 5 && intents.every((e) => Number.isInteger(e.ttl_ms) && e.ttl_ms <= 30000));
  }));
test('ナンスは要求の残り時間を超えて有効にならない', () =>
  withG2({ fakeClock: true }, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    c.clock.t += 120000 - 4000;
    const i = await intent(c, t, r);
    assert.equal(i.json.expires_in_ms, 4000);
  }));
test('fp / ID の不一致は何も処理しない（400 / 404 / 422）', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    for (const fp of [undefined, '', 'zzzzzzzz', 'a'.repeat(8), r.fingerprint, r.fingerprint.slice(0, 7)]) {
      assert.equal((await intent(c, t, r, fp === undefined ? null : fp)).status, 422, String(fp));
      assert.equal((await request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: t, body: { decision: 'deny', fp } })).status, 422);
    }
    assert.equal((await request(c.gp, 'POST', '/g2-api/requests/not-an-id/decision', { token: t, body: { decision: 'deny', fp: r.fingerprint.slice(0, 8) } })).status, 400);
    assert.equal((await request(c.gp, 'POST', `/g2-api/requests/${'a'.repeat(32)}/decision`, { token: t, body: { decision: 'deny', fp: r.fingerprint.slice(0, 8) } })).status, 404);
    assert.equal((await g2Decide(c, t, r, { decision: 'maybe' })).status, 400);
    assert.equal((await g2Decide(c, t, r, { decision: undefined })).status, 400);
    assert.equal((await state(c, t)).json.pending_count, 1);
  }));
test('ブラウザ（admin）と G2 の競合: 先着のみ。後からの操作は 409', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const a = await regOne(c);
    const i = await intent(c, t, a);
    assert.equal((await adminDecide(c, a.id, 'deny')).status, 200);
    assert.equal((await g2Decide(c, t, a, { decision: 'allow', nonce: i.json.nonce })).status, 409);
    assert.equal((await hookPoll(c, a)).json.decision, 'deny');
    const b = await regOne(c, { session_id: 'sess-2' });
    assert.equal((await g2Decide(c, t, b, { decision: 'deny' })).status, 200);
    assert.equal((await adminDecide(c, b.id, 'allow')).status, 409);
    assert.equal((await hookPoll(c, b)).json.decision, 'deny');
  }));
test('G2 は自分が決定した要求の状態だけを返す（他の要求の状態は見えない）', () =>
  withG2({}, async (c) => {
    const t1 = await pair(c);
    const t2 = await pair(c);
    const a = await regOne(c);
    await g2Decide(c, t1, a, { decision: 'deny' });
    assert.equal((await state(c, t1)).json.last.id, a.id);
    assert.equal((await state(c, t2)).json.last, null);
  }));
test('本文サイズ上限（4 KB）と Content-Type', () =>
  withG2({}, async (c) => {
    const t = await pair(c);
    const r = await regOne(c);
    const big = await request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: t, body: { decision: 'deny', fp: 'a'.repeat(8), pad: 'x'.repeat(5000) } });
    assert.equal(big.status, 413);
    const ct = await request(c.gp, 'POST', `/g2-api/requests/${r.id}/decision`, { token: t, raw: '{}', contentType: 'text/plain' });
    assert.equal(ct.status, 415);
    assert.equal((await request(c.gp, 'POST', '/g2-api/state', { token: t, body: {} })).status, 405);
    assert.equal((await request(c.gp, 'GET', `/g2-api/requests/${r.id}/decision`, { token: t })).status, 405);
  }));
test('監査ログと応答にトークン・コード・ナンスが残らない / 既存の承認対象制限は変わらない', () =>
  withG2({}, async (c) => {
    const p = await request(c.port, 'POST', '/api/g2/pairing', { token: c.A, body: {} });
    const code = p.json.url.split('#pair=')[1];
    const t = (await request(c.gp, 'POST', '/g2-api/pair', { body: { code } })).json.token;
    const r = await regOne(c);
    const i = await intent(c, t, r);
    await g2Decide(c, t, r, { decision: 'allow', nonce: i.json.nonce });
    await hookPoll(c, r);
    const log = fs.readFileSync(c.env.cfg.auditFile, 'utf8');
    for (const secret of [code, t, i.json.nonce, c.A, c.H, SECRET, c.env.home]) assert.ok(!log.includes(secret));
    for (const ev of ['g2_pair_issued', 'g2_paired', 'g2_intent', 'g2_decision']) assert.ok(log.includes(ev), ev);
    const other = await request(c.port, 'POST', '/api/hook/requests', { token: c.H, body: payloadFor(c.env, { resource: '/etc/hosts' }) });
    assert.equal(other.status, 422, '承認対象は専用テストファイルの read_file のみ');
  }));
