'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startRelay } = require('../server');
const { fingerprintOf } = require('../store');
const { DENY_MESSAGE } = require('../hook');
const { makeEnv, hookInput, request, payloadFor, runHook, sleep, waitPending, fakeServer, SECRET } = require('./helpers');

const ALLOW = '{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}';
const DENY = JSON.stringify({ hookSpecificOutput: { decision: { behavior: 'deny', message: DENY_MESSAGE } } });
const assertPassthrough = (r) => {
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
};

async function withRelay(cfgOver, fn) {
  const env = makeEnv(cfgOver);
  const relay = await startRelay({ cfg: env.cfg });
  try {
    await fn({ env, relay, port: relay.port, A: relay.adminToken, H: relay.hookToken });
  } finally {
    await relay.close();
  }
}
const decide = (c, id, d) => request(c.port, 'POST', `/api/requests/${id}/decision`, { token: c.A, body: { decision: d } });

// 空きポート（接続拒否の再現用）
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test('allow: ブラウザの Allow で Hook が allow を返す', () =>
  withRelay({}, async (c) => {
    const p = runHook(c.env, c.port, hookInput(c.env.target));
    const [item] = await waitPending(c.port, c.A);
    assert.equal(item.target, '~/kiro-control-tower-sandbox/probe-target.txt');
    assert.equal((await decide(c, item.id, 'allow')).status, 200);
    const r = await p;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, ALLOW);
    assert.ok(!r.stderr.includes(c.H) && !r.stdout.includes(SECRET));
  }));

test('deny: ブラウザの Deny で Hook が deny とメッセージを返す', () =>
  withRelay({}, async (c) => {
    const p = runHook(c.env, c.port, hookInput(c.env.target));
    const [item] = await waitPending(c.port, c.A);
    await decide(c, item.id, 'deny');
    const r = await p;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, DENY);
  }));

test('従来形の入力でも動作する（Phase 1 の classify を再利用）', () =>
  withRelay({}, async (c) => {
    const input = hookInput(c.env.target, {
      tool_input: { path: c.env.target },
      permission: { capability: 'fs_read', paths: [c.env.target] },
    });
    const p = runHook(c.env, c.port, input);
    const [item] = await waitPending(c.port, c.A);
    await decide(c, item.id, 'allow');
    assert.equal((await p).stdout, ALLOW);
  }));

test('複数の Hook が並行しても決定は混ざらない', () =>
  withRelay({}, async (c) => {
    const pa = runHook(c.env, c.port, hookInput(c.env.target, { session_id: 'sess-A' }));
    const pb = runHook(c.env, c.port, hookInput(c.env.target, { session_id: 'sess-B' }));
    const items = await waitPending(c.port, c.A, 2);
    const a = items.find((i) => i.session === 'sess-A');
    const b = items.find((i) => i.session === 'sess-B');
    await decide(c, b.id, 'deny');
    await decide(c, a.id, 'allow');
    assert.equal((await pa).stdout, ALLOW);
    assert.equal((await pb).stdout, DENY);
  }));

test('承認結果は再利用できない: 同じ決定を 2 回目の Hook は受け取れない', () =>
  withRelay({ requestTtlMs: 400, hookDeadlineMs: 1000 }, async (c) => {
    const envOver = { KCT_RELAY_TTL_MS: '400', KCT_RELAY_HOOK_DEADLINE_MS: '1000' };
    const p1 = runHook(c.env, c.port, hookInput(c.env.target), envOver);
    const [item] = await waitPending(c.port, c.A);
    await decide(c, item.id, 'allow');
    assert.equal((await p1).stdout, ALLOW);
    // 消費済みの ID は再消費できない
    const again = await request(c.port, 'POST', `/api/hook/requests/${item.id}/poll`, {
      token: c.H,
      body: { fingerprint: fingerprintOf(payloadFor(c.env)) },
    });
    assert.equal(again.status, 409);
    // 同じ内容の新しい要求は、新たな人間の決定を待つ（決定が無ければ passthrough）
    const r2 = await runHook(c.env, c.port, hookInput(c.env.target), envOver);
    assertPassthrough(r2);
  }));

test('有効期限切れ: 決定が無ければ passthrough（deny にも allow にもしない）', () =>
  withRelay({ requestTtlMs: 300, hookDeadlineMs: 2000 }, async (c) => {
    const r = await runHook(c.env, c.port, hookInput(c.env.target), { KCT_RELAY_HOOK_DEADLINE_MS: '2000' });
    assertPassthrough(r);
    assert.ok(r.ms < 1800, `期限（有効期限 300ms）で終了すること: ${r.ms}ms`);
  }));

test('Hook の待機上限: サーバーの期限より先に上限が来ても passthrough', () =>
  withRelay({ requestTtlMs: 5000 }, async (c) => {
    const r = await runHook(c.env, c.port, hookInput(c.env.target), { KCT_RELAY_HOOK_DEADLINE_MS: '400' });
    assertPassthrough(r);
    assert.ok(r.ms < 3000, `${r.ms}ms`);
  }));

test('期限後に Allow しても Hook には届かない', () =>
  withRelay({ requestTtlMs: 300 }, async (c) => {
    const p = runHook(c.env, c.port, hookInput(c.env.target), { KCT_RELAY_TTL_MS: '300', KCT_RELAY_HOOK_DEADLINE_MS: '1500' });
    const [item] = await waitPending(c.port, c.A);
    await sleep(400);
    assert.equal((await decide(c, item.id, 'allow')).status, 410);
    assertPassthrough(await p);
  }));

test('中継サーバー停止（接続拒否）: passthrough', async () => {
  const env = makeEnv();
  fs.mkdirSync(env.cfg.stateDir, { recursive: true });
  fs.writeFileSync(env.cfg.hookTokenFile, 'a'.repeat(64) + '\n');
  const r = await runHook(env, await freePort(), hookInput(env.target));
  assertPassthrough(r);
  assert.ok(r.ms < 3000, `${r.ms}ms`);
});

test('hook トークンファイルが無い（サーバー未起動）: passthrough・通信しない', async () => {
  const env = makeEnv();
  const fake = await fakeServer((req, res) => res.end('{}'));
  assertPassthrough(await runHook(env, fake.port, hookInput(env.target)));
  assert.equal(fake.seen.length, 0);
  await fake.close();
});

test('サーバーが途中で停止: passthrough', () =>
  withRelay({}, async (c) => {
    const p = runHook(c.env, c.port, hookInput(c.env.target));
    await waitPending(c.port, c.A);
    c.relay.server.close();
    c.relay.server.closeAllConnections();
    assertPassthrough(await p);
  }));

test('認証失敗（トークン不一致）: passthrough', () =>
  withRelay({}, async (c) => {
    fs.writeFileSync(c.env.cfg.hookTokenFile, 'b'.repeat(64) + '\n');
    assertPassthrough(await runHook(c.env, c.port, hookInput(c.env.target)));
    assert.equal((await request(c.port, 'GET', '/api/requests', { token: c.A })).json.pending_count, 0);
  }));

test('対象外の操作は passthrough し、サーバーへ送信しない', async () => {
  const env = makeEnv();
  const fake = await fakeServer((req, res) => res.end('{}'));
  fs.mkdirSync(env.cfg.stateDir, { recursive: true });
  fs.writeFileSync(env.cfg.hookTokenFile, 'a'.repeat(64) + '\n');
  const other = path.join(env.home, 'kiro-control-tower-sandbox', 'other.txt');
  fs.writeFileSync(other, 'x');
  const link = path.join(env.home, 'kiro-control-tower-sandbox', 'link.txt');
  fs.symlinkSync(env.target, link);
  const t = env.target;
  const cases = {
    他ファイル: hookInput(other, { permission: { capability: 'fs_read', resource: other } }),
    '/etc/hosts': hookInput('/etc/hosts', { permission: { capability: 'fs_read', resource: '/etc/hosts' } }),
    他ツール: hookInput(t, { tool_name: 'execute_bash' }),
    'capability 違い': hookInput(t, { permission: { capability: 'fs_write', resource: t } }),
    未知キー: hookInput(t, { tool_input: { path: t, limit: null, offset: null, extra: 1 } }),
    'limit が数値': hookInput(t, { tool_input: { path: t, limit: 10, offset: null } }),
    'resource 不一致': hookInput(t, { permission: { capability: 'fs_read', resource: other } }),
    '相対パス風': hookInput(t + '/../probe-target.txt', { permission: { capability: 'fs_read', resource: t } }),
    シンボリックリンク: hookInput(link, { permission: { capability: 'fs_read', resource: link } }),
    別イベント: hookInput(t, { hook_event_name: 'PreToolUse' }),
    session_id不正: hookInput(t, { session_id: 'a b\nc' }),
    session_id欠落: hookInput(t, { session_id: undefined }),
  };
  for (const [name, input] of Object.entries(cases)) assertPassthrough(await runHook(env, fake.port, input));
  assertPassthrough(await runHook(env, fake.port, '{not json'));
  assertPassthrough(await runHook(env, fake.port, ''));
  assert.equal(fake.seen.length, 0, '対象外の操作はサーバーへ送られない: ' + JSON.stringify(fake.seen));
  await fake.close();
});

test('専用ファイルが削除・差し替えられた場合は allow を返さない', () =>
  withRelay({}, async (c) => {
    const p = runHook(c.env, c.port, hookInput(c.env.target));
    const [item] = await waitPending(c.port, c.A);
    fs.unlinkSync(c.env.target); // 承認待ちの間に消える
    await decide(c, item.id, 'allow');
    assertPassthrough(await p);
  }));

// 不正な応答（fake サーバー）。いずれも passthrough になること。
async function withFake(handler, fn) {
  const env = makeEnv();
  fs.mkdirSync(env.cfg.stateDir, { recursive: true });
  fs.writeFileSync(env.cfg.hookTokenFile, 'a'.repeat(64) + '\n');
  const fake = await fakeServer(handler);
  try {
    return await fn(env, fake);
  } finally {
    await fake.close();
  }
}
const json = (res, status, obj) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
};
const ID = '1'.repeat(32);

test('不正な応答: 登録時', async () => {
  const variants = {
    '500': (req, res) => json(res, 500, { error: 'x' }),
    '非 JSON': (req, res) => json(res, 201, '{invalid'),
    '空本文': (req, res) => json(res, 201, ''),
    'id 形式不正': (req, res) => json(res, 201, { id: 'zz', fingerprint: 'a'.repeat(64), expires_at: Date.now() + 60000 }),
    // 登録の不正を見逃した場合に allow まで進んでしまう応答（poll が成功する）で、登録時の検証を確認する
    'fingerprint 不一致': (req, res) =>
      req.url.endsWith('/poll')
        ? json(res, 200, { status: 'consumed', decision: 'allow', id: ID, fingerprint: 'a'.repeat(64) })
        : json(res, 201, { id: ID, fingerprint: 'a'.repeat(64), expires_at: Date.now() + 60000 }),
    'expires_at 欠落': (req, res, b) => json(res, 201, { id: ID, fingerprint: fingerprintOf(b) }),
    リダイレクト: (req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/' });
      res.end();
    },
    巨大な応答: (req, res) => json(res, 201, '{"x":"' + 'y'.repeat(10000) + '"}'),
  };
  for (const [name, h] of Object.entries(variants)) {
    await withFake(h, async (env, fake) => assertPassthrough(await runHook(env, fake.port, hookInput(env.target))));
  }
});

test('不正な応答: poll 時（別 ID・別 fingerprint・不正な decision）', async () => {
  const reg = (res, b) => json(res, 201, { id: ID, fingerprint: fingerprintOf(b), expires_at: Date.now() + 60000 });
  const variants = {
    '別の ID の決定': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, { status: 'consumed', decision: 'allow', id: '2'.repeat(32), fingerprint: fingerprintOf({ ...b }) }) : reg(res, b)),
    '別の fingerprint の決定': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, { status: 'consumed', decision: 'allow', id: ID, fingerprint: 'c'.repeat(64) }) : reg(res, b)),
    '不正な decision': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, { status: 'consumed', decision: 'maybe', id: ID, fingerprint: fingerprintOf(b) }) : reg(res, b)),
    'status が consumed 以外': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, { status: 'allowed', decision: 'allow', id: ID, fingerprint: fingerprintOf(b) }) : reg(res, b)),
    'decision 欠落': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, { status: 'consumed', id: ID, fingerprint: fingerprintOf(b) }) : reg(res, b)),
    '410 expired': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 410, { error: 'expired' }) : reg(res, b)),
    '配列': (req, res, b) => (req.url.endsWith('/poll') ? json(res, 200, [1]) : reg(res, b)),
  };
  for (const [name, h] of Object.entries(variants)) {
    await withFake(h, async (env, fake) => assertPassthrough(await runHook(env, fake.port, hookInput(env.target))));
  }
  // 対照: 正しい応答なら allow になる（上の不合格が、前提の誤りでないことの確認）
  let fp;
  await withFake(
    (req, res, b) => {
      if (req.url.endsWith('/poll')) return json(res, 200, { status: 'consumed', decision: 'allow', id: ID, fingerprint: fp });
      fp = fingerprintOf(b);
      return reg(res, b);
    },
    async (env, fake) => assert.equal((await runHook(env, fake.port, hookInput(env.target))).stdout, ALLOW),
  );
});

test('応答しないサーバー: HTTP 個別タイムアウトで passthrough（待機上限を超えない）', async () => {
  await withFake(
    () => {
      /* 応答しない */
    },
    async (env, fake) => {
      const r = await runHook(env, fake.port, hookInput(env.target), { KCT_RELAY_HTTP_TIMEOUT_MS: '300', KCT_RELAY_HOOK_DEADLINE_MS: '1000' });
      assertPassthrough(r);
      assert.ok(r.ms < 2500, `${r.ms}ms`);
    },
  );
});

test('Hook 定義: relay Hook は無効で提供され、probe Hook と排他運用できる設定', { skip: !fs.existsSync(path.resolve(__dirname, '..', '..', '..', '.kiro', 'hooks')) && 'development Hooks are not part of the public repository' }, () => {
  const dir = path.resolve(__dirname, '..', '..', '..', '.kiro', 'hooks');
  const relay = JSON.parse(fs.readFileSync(path.join(dir, 'permission-request-relay.json'), 'utf8')).hooks[0];
  assert.equal(relay.enabled, false);
  assert.equal(relay.trigger, 'PermissionRequest');
  assert.equal(relay.matcher, '^read_file$');
  assert.equal(relay.timeout, 180);
  assert.equal(relay.action.type, 'command');
  assert.match(relay.action.command, /tools\/relay\/hook\.js$/);
  const probe = JSON.parse(fs.readFileSync(path.join(dir, 'permission-request-probe.json'), 'utf8')).hooks[0];
  assert.equal(probe.name, 'permission-request-probe');
});
