'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { G2Auth } = require('../g2-auth');
const mk = (over = {}) => {
  const clock = { t: 1_000_000 };
  const events = [];
  const auth = new G2Auth({
    now: () => clock.t,
    pairTtlMs: 120000,
    sessionTtlMs: 4 * 3600 * 1000,
    nonceTtlMs: 30000,
    maxCodes: 3,
    maxSessions: 3,
    failLimit: 5,
    failWindowMs: 60000,
    onEvent: (ev, f) => events.push([ev, f]),
    ...over,
  });
  return { auth, clock, events };
};
const pairOne = (auth) => auth.pair(auth.issuePairingCode().code);
test('ペアリングコードは 1 回限り', () => {
  const { auth } = mk();
  const { code } = auth.issuePairingCode();
  assert.match(code, /^[0-9a-f]{64}$/);
  const a = auth.pair(code);
  assert.match(a.token, /^[0-9a-f]{64}$/);
  assert.notEqual(a.token, code);
  assert.throws(() => auth.pair(code), { status: 401 });
});
test('ペアリングコードは期限で失効する', () => {
  const { auth, clock } = mk();
  const { code } = auth.issuePairingCode();
  clock.t += 120000;
  assert.throws(() => auth.pair(code), { status: 401 });
});
test('コードの件数に上限がある（古いものから破棄）', () => {
  const { auth } = mk();
  const codes = [1, 2, 3, 4].map(() => auth.issuePairingCode().code);
  assert.equal(auth.counts().codes, 3);
  assert.throws(() => auth.pair(codes[0]), { status: 401 });
  assert.ok(auth.pair(codes[3]).token);
});
test('不正なコードは書式を問わず 401。失敗が続くと 429（正しいコードも拒否）', () => {
  const { auth, clock } = mk();
  const { code } = auth.issuePairingCode();
  for (const bad of [undefined, null, 5, 'zz', 'a'.repeat(64)]) assert.throws(() => auth.pair(bad), { status: 401 });
  assert.throws(() => auth.pair(code), { status: 429 });
  clock.t += 60000;
  assert.ok(auth.pair(code).token, '窓を過ぎれば再び使える');
});
test('セッション: 認証、期限、件数上限、失効', () => {
  const { auth, clock } = mk();
  const s = [1, 2, 3, 4].map(() => pairOne(auth));
  assert.equal(auth.counts().sessions, 3);
  assert.equal(auth.authenticate(s[0].token), null, '最古のセッションは追い出される');
  assert.ok(auth.authenticate(s[3].token));
  assert.equal(auth.authenticate('x'), null);
  assert.equal(auth.authenticate(undefined), null);
  assert.equal(auth.authenticate('0'.repeat(64)), null);
  assert.equal(auth.revokeAll(), 3);
  assert.equal(auth.authenticate(s[3].token), null);
  const t = pairOne(auth);
  clock.t += 4 * 3600 * 1000;
  assert.equal(auth.authenticate(t.token), null);
  assert.equal(auth.counts().sessions, 0);
});
test('平文のトークン・コードは監査イベントに出ない', () => {
  const { auth, events } = mk();
  const { code } = auth.issuePairingCode();
  const { token } = auth.pair(code);
  try {
    auth.pair(code);
  } catch {
    /* 想定内 */
  }
  const dump = JSON.stringify(events);
  assert.ok(!dump.includes(code) && !dump.includes(token));
  assert.deepEqual(events.map((e) => e[0]), ['g2_pair_issued', 'g2_paired', 'g2_pair_failed']);
});
const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);
const FP = 'f'.repeat(64);
test('ナンス: 発行・消費は 1 回限り。使用済みは nonce_already_used', () => {
  const { auth } = mk();
  const { session } = pairOne(auth);
  const { nonce, expires_in_ms } = auth.issueNonce(session, ID_A, FP, 100000);
  assert.equal(expires_in_ms, 30000);
  assert.equal(auth.consumeNonce(session, nonce, ID_A, FP), 'ok');
  assert.equal(auth.consumeNonce(session, nonce, ID_A, FP), 'nonce_already_used');
});
test('ナンス: request ID / fingerprint の不一致は nonce_binding_mismatch で、そのナンスは破棄される', () => {
  const { auth } = mk();
  const { session } = pairOne(auth);
  const a = auth.issueNonce(session, ID_A, FP, 100000).nonce;
  assert.equal(auth.consumeNonce(session, a, ID_B, FP), 'nonce_binding_mismatch');
  assert.equal(auth.consumeNonce(session, a, ID_A, FP), 'nonce_binding_mismatch', '破棄済み（正しい組でも使えない）');
  const b = auth.issueNonce(session, ID_A, FP, 100000).nonce;
  assert.equal(auth.consumeNonce(session, b, ID_A, 'e'.repeat(64)), 'nonce_binding_mismatch');
  assert.equal(auth.consumeNonce(session, b, ID_A, FP), 'nonce_binding_mismatch');
});
test('ナンス: セッションに紐付く（他セッションでは nonce_unknown。元のセッションのナンスは壊れない）', () => {
  const { auth } = mk();
  const s1 = pairOne(auth).session;
  const s2 = pairOne(auth).session;
  const { nonce } = auth.issueNonce(s1, ID_A, FP, 100000);
  assert.equal(auth.consumeNonce(s2, nonce, ID_A, FP), 'nonce_unknown');
  assert.equal(auth.consumeNonce(s1, nonce, ID_A, FP), 'ok');
});
test('ナンス: 当て推量（nonce_unknown）は有効なナンスを壊さない / 書式不正は nonce_malformed', () => {
  const { auth } = mk();
  const { session } = pairOne(auth);
  const { nonce } = auth.issueNonce(session, ID_A, FP, 100000);
  for (const bad of [undefined, '', 'x', 5, null, 'A'.repeat(64)]) assert.equal(auth.consumeNonce(session, bad, ID_A, FP), 'nonce_malformed', String(bad));
  assert.equal(auth.consumeNonce(session, '0'.repeat(64), ID_A, FP), 'nonce_unknown');
  assert.equal(auth.consumeNonce(session, nonce, ID_A, FP), 'ok');
});
test('ナンスの期限境界: 期限の 1 ms 前は有効、ちょうど期限と以降は nonce_expired', () => {
  for (const [dt, want] of [[29999, 'ok'], [30000, 'nonce_expired'], [30001, 'nonce_expired'], [600000, 'nonce_expired']]) {
    const { auth, clock } = mk();
    const { session } = pairOne(auth);
    const { nonce } = auth.issueNonce(session, ID_A, FP, 100000);
    clock.t += dt;
    assert.equal(auth.consumeNonce(session, nonce, ID_A, FP), want, `+${dt}ms`);
    assert.equal(auth.consumeNonce(session, nonce, ID_A, FP), want === 'ok' ? 'nonce_already_used' : 'nonce_expired', '再試行しても理由は変わらない');
  }
});
test('ナンスの期限は承認要求の残り時間を超えない（30 秒より短い場合はそちら）', () => {
  const { auth, clock } = mk();
  const { session } = pairOne(auth);
  const a = auth.issueNonce(session, ID_A, FP, 4000);
  assert.equal(a.expires_in_ms, 4000);
  clock.t += 4000;
  assert.equal(auth.consumeNonce(session, a.nonce, ID_A, FP), 'nonce_expired');
  assert.equal(auth.issueNonce(session, ID_A, FP, 30001).expires_in_ms, 30000);
  assert.throws(() => auth.issueNonce(session, ID_A, FP, 0), { status: 410 });
  assert.throws(() => auth.issueNonce(session, ID_A, FP, -5), { status: 410 });
});
test('ナンス: 新しい intent は古いものを置換（nonce_replaced）、取消は nonce_cancelled', () => {
  const { auth } = mk();
  const { session } = pairOne(auth);
  const a = auth.issueNonce(session, ID_A, FP, 100000).nonce;
  const b = auth.issueNonce(session, ID_A, FP, 100000).nonce;
  assert.equal(auth.consumeNonce(session, a, ID_A, FP), 'nonce_replaced');
  assert.equal(auth.cancelNonce(session), true);
  assert.equal(auth.consumeNonce(session, b, ID_A, FP), 'nonce_cancelled');
  assert.equal(auth.cancelNonce(session), false, '有効なナンスが無ければ何もしない');
});
test('終了済みナンスの履歴: 件数（8）と期間（10 分）に上限。超えたものは nonce_unknown', () => {
  const { auth, clock } = mk();
  const { session } = pairOne(auth);
  const used = [];
  for (let k = 0; k < 12; k++) {
    const n = auth.issueNonce(session, ID_A, FP, 100000).nonce;
    assert.equal(auth.consumeNonce(session, n, ID_A, FP), 'ok');
    used.push(n);
  }
  assert.equal(session.history.length, 8);
  assert.equal(auth.consumeNonce(session, used[0], ID_A, FP), 'nonce_unknown', '古いものは履歴から消える');
  assert.equal(auth.consumeNonce(session, used[11], ID_A, FP), 'nonce_already_used');
  clock.t += 10 * 60 * 1000;
  assert.equal(auth.consumeNonce(session, used[11], ID_A, FP), 'nonce_unknown');
  assert.equal(session.history.length, 0);
});
test('ナンスの平文は保持せず、監査イベントにも出さない（ハッシュも出さない）', () => {
  const { auth, events } = mk();
  const { session } = pairOne(auth);
  const { nonce } = auth.issueNonce(session, ID_A, FP, 100000);
  auth.consumeNonce(session, nonce, ID_A, FP);
  const dump = JSON.stringify(events) + JSON.stringify(session.history);
  assert.ok(!dump.includes(nonce));
  assert.ok(!JSON.stringify(events).match(/[0-9a-f]{64}/));
  const intent = events.find((e) => e[0] === 'g2_intent');
  assert.deepEqual(Object.keys(intent[1]).sort(), ['id', 'sid', 'ttl_ms']);
  assert.equal(intent[1].ttl_ms, 30000);
});
test('セッション失効でナンスも使えなくなる', () => {
  const { auth } = mk();
  const { token, session } = pairOne(auth);
  auth.issueNonce(session, ID_A, FP, 100000);
  auth.revokeAll();
  assert.equal(auth.authenticate(token), null);
});
