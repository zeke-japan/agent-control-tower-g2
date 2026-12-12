'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startRelay } = require('../server');
const { makeEnv, request, payloadFor, SECRET } = require('./helpers');

async function withRelay(opts, fn) {
  const env = makeEnv(opts.cfg || {});
  const clock = { t: 5_000_000 };
  const relay = await startRelay({ cfg: env.cfg, ...(opts.fakeClock ? { now: () => clock.t } : {}) });
  try {
    await fn({ env, relay, clock, port: relay.port, H: relay.hookToken, A: relay.adminToken });
  } finally {
    await relay.close();
  }
}
const register = (c, over) => request(c.port, 'POST', '/api/hook/requests', { token: c.H, body: payloadFor(c.env, over) });
const poll = (c, r) => request(c.port, 'POST', `/api/hook/requests/${r.id}/poll`, { token: c.H, body: { fingerprint: r.fingerprint } });
const decide = (c, id, decision) => request(c.port, 'POST', `/api/requests/${id}/decision`, { token: c.A, body: { decision } });
const list = (c) => request(c.port, 'GET', '/api/requests', { token: c.A });

test('127.0.0.1 のみにバインドする', () =>
  withRelay({}, async (c) => {
    assert.equal(c.relay.server.address().address, '127.0.0.1');
  }));

test('登録して一覧に表示される（表示は ~ 形式、ファイル内容は含まない）', () =>
  withRelay({}, async (c) => {
    const r = await register(c);
    assert.equal(r.status, 201);
    assert.match(r.json.id, /^[0-9a-f]{32}$/);
    assert.match(r.json.fingerprint, /^[0-9a-f]{64}$/);
    const l = await list(c);
    assert.equal(l.status, 200);
    assert.equal(l.json.pending_count, 1);
    const item = l.json.pending[0];
    assert.equal(item.id, r.json.id);
    assert.equal(item.target, '~/kiro-control-tower-sandbox/probe-target.txt');
    assert.equal(item.tool_name, 'read_file');
    assert.equal(item.capability, 'fs_read');
    assert.ok(!l.text.includes(SECRET));
    assert.ok(!l.text.includes(c.env.home), 'home の絶対パスは返さない');
  }));

test('allow: 決定が 1 回だけ返る / deny も同様', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    const b = (await register(c, { session_id: 'sess-2' })).json;
    assert.deepEqual((await poll(c, a)).json, { status: 'pending' });
    assert.equal((await decide(c, a.id, 'allow')).status, 200);
    assert.equal((await decide(c, b.id, 'deny')).status, 200);
    const pa = await poll(c, a);
    assert.deepEqual(pa.json, { status: 'consumed', decision: 'allow', id: a.id, fingerprint: a.fingerprint });
    assert.equal((await poll(c, b)).json.decision, 'deny');
    assert.equal((await poll(c, a)).status, 409);
    assert.equal((await poll(c, b)).status, 409);
    const l = await list(c);
    assert.equal(l.json.pending_count, 0);
    assert.equal(l.json.recent.length, 2);
  }));

test('二重承認は 409。決定の変更もできない', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    assert.equal((await decide(c, a.id, 'allow')).status, 200);
    assert.equal((await decide(c, a.id, 'allow')).status, 409);
    assert.equal((await decide(c, a.id, 'deny')).status, 409);
    assert.equal((await poll(c, a)).json.decision, 'allow');
  }));

test('並行 poll でも決定を受け取れるのは 1 回だけ', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    await decide(c, a.id, 'allow');
    const rs = await Promise.all(Array.from({ length: 8 }, () => poll(c, a)));
    assert.equal(rs.filter((r) => r.status === 200 && r.json.decision === 'allow').length, 1);
    assert.equal(rs.filter((r) => r.status === 409).length, 7);
  }));

test('並行 decision でも確定できるのは 1 回だけ', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) => decide(c, a.id, i % 2 ? 'allow' : 'deny')),
    );
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    assert.equal(rs.filter((r) => r.status === 409).length, 7);
  }));

test('複数要求の独立性: 別の要求の決定や fingerprint は使えない', () =>
  withRelay({}, async (c) => {
    const a = (await register(c, { session_id: 'A' })).json;
    const b = (await register(c, { session_id: 'B' })).json;
    await decide(c, a.id, 'allow');
    assert.deepEqual((await poll(c, b)).json, { status: 'pending' });
    // a の決定を b の fingerprint で取得しようとする
    const cross = await request(c.port, 'POST', `/api/hook/requests/${a.id}/poll`, { token: c.H, body: { fingerprint: b.fingerprint } });
    assert.equal(cross.status, 422);
    assert.equal((await poll(c, a)).json.decision, 'allow'); // 失敗した試行で消費されない
    assert.deepEqual((await poll(c, b)).json, { status: 'pending' });
  }));

test('有効期限切れ: 決定も消費もできない（未消費の allow も失効）', () =>
  withRelay({ fakeClock: true }, async (c) => {
    const a = (await register(c)).json;
    const b = (await register(c, { session_id: 'B' })).json;
    assert.equal(a.expires_at, c.clock.t + 120000);
    await decide(c, b.id, 'allow');
    c.clock.t += 120000;
    assert.equal((await decide(c, a.id, 'allow')).status, 410);
    assert.equal((await poll(c, a)).status, 410);
    assert.equal((await poll(c, b)).status, 410);
    const l = await list(c);
    assert.equal(l.json.pending_count, 0);
    assert.ok(l.json.recent.every((r) => r.status === 'expired'));
  }));

test('不正な request ID', () =>
  withRelay({}, async (c) => {
    assert.equal((await decide(c, 'not-an-id', 'allow')).status, 400);
    assert.equal((await decide(c, '0'.repeat(32), 'allow')).status, 404);
    assert.equal((await decide(c, '..%2f..%2fetc', 'allow')).status, 400);
    const a = (await register(c)).json;
    assert.equal((await decide(c, a.id, 'maybe')).status, 400);
    assert.equal((await request(c.port, 'POST', `/api/hook/requests/${'0'.repeat(32)}/poll`, { token: c.H, body: { fingerprint: a.fingerprint } })).status, 404);
    assert.equal((await request(c.port, 'POST', `/api/hook/requests/${a.id}/poll`, { token: c.H, body: {} })).status, 422);
  }));

test('認証: トークンなし・誤り・hook と admin の取り違え', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    const body = payloadFor(c.env);
    const bad = 'f'.repeat(64);
    const cases = [
      ['POST', '/api/hook/requests', undefined, body],
      ['POST', '/api/hook/requests', bad, body],
      ['POST', '/api/hook/requests', c.A, body], // admin では登録できない
      ['POST', `/api/hook/requests/${a.id}/poll`, c.A, { fingerprint: a.fingerprint }],
      ['GET', '/api/requests', undefined],
      ['GET', '/api/requests', bad],
      ['GET', '/api/requests', c.H], // hook では一覧を見られない
      ['POST', `/api/requests/${a.id}/decision`, c.H, { decision: 'allow' }], // hook は自分で承認できない
      ['POST', `/api/requests/${a.id}/decision`, undefined, { decision: 'allow' }],
    ];
    for (const [m, p, t, b] of cases) {
      const r = await request(c.port, m, p, { token: t, body: b });
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    // ヘッダー形式の不正
    for (const h of ['Basic abc', `Bearer ${c.A} extra`, `bearer ${c.A}`, c.A]) {
      const r = await request(c.port, 'GET', '/api/requests', { headers: { Authorization: h } });
      assert.equal(r.status, 401, h);
    }
    assert.equal((await list(c)).json.pending_count, 1); // 状態は変わっていない
  }));

test('Host / Origin の検証（DNS rebinding・CSRF）', () =>
  withRelay({}, async (c) => {
    const ok = { token: c.A };
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Host: `evil.example:${c.port}` } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Host: '127.0.0.1' } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Origin: 'null' } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Origin: `https://127.0.0.1:${c.port}` } })).status, 403);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Origin: `http://127.0.0.1:${c.port}` } })).status, 200);
    assert.equal((await request(c.port, 'GET', '/api/requests', { ...ok, headers: { Host: `localhost:${c.port}`, Origin: `http://localhost:${c.port}` } })).status, 200);
    // 悪意あるページからの POST（Origin 不正）は、正しいトークンがあっても拒否
    const a = (await register(c)).json;
    const r = await request(c.port, 'POST', `/api/requests/${a.id}/decision`, { token: c.A, body: { decision: 'allow' }, headers: { Origin: 'http://evil.example' } });
    assert.equal(r.status, 403);
    assert.equal((await list(c)).json.pending[0].status, 'pending');
  }));

test('Content-Type / 本文の検証', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    const p = `/api/requests/${a.id}/decision`;
    const body = JSON.stringify({ decision: 'allow' });
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'text/plain;charset=UTF-8', null]) {
      const r = await request(c.port, 'POST', p, { token: c.A, raw: body, contentType: ct });
      assert.equal(r.status, 415, String(ct));
    }
    assert.equal((await request(c.port, 'POST', p, { token: c.A, raw: '{bad' })).status, 400);
    assert.equal((await request(c.port, 'POST', p, { token: c.A, raw: '[1]' })).status, 400);
    assert.equal((await request(c.port, 'POST', p, { token: c.A, raw: JSON.stringify({ x: 'y'.repeat(5000) }) })).status, 413);
    assert.equal((await list(c)).json.pending[0].status, 'pending');
    assert.equal((await request(c.port, 'POST', p, { token: c.A, raw: body, contentType: 'application/json; charset=utf-8' })).status, 200);
  }));

test('対象外の操作は登録できない（422）', () =>
  withRelay({}, async (c) => {
    for (const over of [{ tool_name: 'execute_bash' }, { capability: 'shell' }, { resource: '/etc/hosts' }, { resource: path.join(c.env.home, 'other.txt') }]) {
      assert.equal((await register(c, over)).status, 422, JSON.stringify(over));
    }
    assert.equal((await list(c)).json.pending_count, 0);
  }));

test('pending 上限 20 件（21 件目は 429）', () =>
  withRelay({}, async (c) => {
    for (let i = 0; i < 20; i++) assert.equal((await register(c, { session_id: `s${i}` })).status, 201);
    assert.equal((await register(c)).status, 429);
  }));

test('未知のルート・メソッド', () =>
  withRelay({}, async (c) => {
    assert.equal((await request(c.port, 'GET', '/api/nothing', { token: c.A })).status, 404);
    assert.equal((await request(c.port, 'GET', '/api/hook/requests', { token: c.H })).status, 405);
    assert.equal((await request(c.port, 'DELETE', '/api/requests', { token: c.A })).status, 405);
    assert.equal((await request(c.port, 'GET', '/healthz')).json.ok, true);
  }));

test('静的ファイル: トークンやデータを含まず、CSP が付く', () =>
  withRelay({}, async (c) => {
    await register(c);
    const page = await request(c.port, 'GET', '/');
    const js = await request(c.port, 'GET', '/app.js');
    assert.equal(page.status, 200);
    assert.equal(js.status, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(page.headers['cache-control'], 'no-store');
    for (const t of [page.text, js.text]) {
      assert.ok(!t.includes(c.A) && !t.includes(c.H));
    }
    assert.ok(!js.text.includes('innerHTML'));
    assert.ok(!js.text.includes('localStorage') && !js.text.includes('sessionStorage'));
  }));

test('秘匿: 監査ログ・応答にトークンとファイル内容が出ない。state に admin トークンを保存しない', () =>
  withRelay({}, async (c) => {
    const a = (await register(c)).json;
    await decide(c, a.id, 'allow');
    await poll(c, a);
    await request(c.port, 'GET', '/api/requests', { token: 'f'.repeat(64) });
    const audit = fs.readFileSync(c.env.cfg.auditFile, 'utf8');
    for (const s of [c.A, c.H, SECRET, c.env.home]) assert.ok(!audit.includes(s));
    const types = audit.trim().split('\n').map((l) => JSON.parse(l).ev);
    assert.deepEqual(types, ['registered', 'decided', 'consumed']);
    // state 配下の hook トークンは 0600。admin トークンはどのファイルにも無い
    assert.equal(fs.readFileSync(c.env.cfg.hookTokenFile, 'utf8').trim(), c.H);
    assert.equal(fs.statSync(c.env.cfg.hookTokenFile).mode & 0o777, 0o600);
    for (const f of fs.readdirSync(c.env.cfg.stateDir)) {
      assert.ok(!fs.readFileSync(path.join(c.env.cfg.stateDir, f), 'utf8').includes(c.A));
    }
  }));

test('監査ログはサイズ上限で退避され、肥大化しない', () =>
  withRelay({ cfg: { auditMaxBytes: 600 } }, async (c) => {
    for (let i = 0; i < 12; i++) {
      const a = (await register(c, { session_id: `s${i}` })).json;
      await decide(c, a.id, 'deny');
      await poll(c, a);
    }
    const files = fs.readdirSync(c.env.cfg.logDir).filter((f) => f.startsWith('relay-audit'));
    assert.deepEqual(files.sort(), ['relay-audit.jsonl', 'relay-audit.jsonl.1']);
    assert.ok(fs.statSync(c.env.cfg.auditFile).size < 600 + 300);
  }));

test('終了時に hook トークンファイルを削除する', async () => {
  const env = makeEnv();
  const relay = await startRelay({ cfg: env.cfg });
  assert.ok(fs.existsSync(env.cfg.hookTokenFile));
  await relay.close();
  assert.ok(!fs.existsSync(env.cfg.hookTokenFile));
});
