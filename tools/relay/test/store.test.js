'use strict';
// 実行: node --test tools/relay/test/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Store, RelayError } = require('../store');

const TARGET = '/home/u/kiro-control-tower-sandbox/probe-target.txt';
const payload = (over = {}) => ({ session_id: 's1', tool_name: 'read_file', capability: 'fs_read', resource: TARGET, ...over });

function make(over = {}) {
  const clock = { t: 1_000_000 };
  const events = [];
  const store = new Store({
    now: () => clock.t,
    ttlMs: 120000,
    maxActive: 20,
    maxFinished: 100,
    retentionMs: 24 * 3600 * 1000,
    target: TARGET,
    onEvent: (type, r) => events.push([type, r.id, r.status]),
    ...over,
  });
  return { store, clock, events };
}
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof RelayError, String(e));
    return `${e.status}:${e.code}`;
  }
  return 'ok';
};

test('登録: 一意な ID、有効期限 120 秒、pending', () => {
  const { store, clock } = make();
  const a = store.register(payload());
  const b = store.register(payload());
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.notEqual(a.id, b.id);
  assert.equal(a.expires_at, clock.t + 120000);
  const v = store.view();
  assert.equal(v.pending_count, 2);
  assert.equal(v.pending[0].status, 'pending');
});

test('登録: 対象外の操作・不正な項目は 422', () => {
  const { store } = make();
  for (const over of [
    { tool_name: 'execute_bash' },
    { capability: 'shell' },
    { resource: '/etc/hosts' },
    { resource: TARGET + '/../x' },
    { session_id: '' },
    { session_id: 'a b' },
    { session_id: 'x'.repeat(129) },
    { session_id: 5 },
    { resource: null },
  ]) {
    assert.equal(code(() => store.register(payload(over))), '422:unsupported_operation', JSON.stringify(over));
  }
  assert.equal(code(() => store.register(null)), '422:unsupported_operation');
  assert.equal(store.size(), 0);
});

test('allow / deny は 1 回だけ消費できる', () => {
  const { store, events } = make();
  const a = store.register(payload());
  const b = store.register(payload());
  store.decide(a.id, 'allow');
  store.decide(b.id, 'deny');
  assert.deepEqual(store.poll(a.id, a.fingerprint), { status: 'consumed', decision: 'allow', id: a.id, fingerprint: a.fingerprint });
  assert.equal(store.poll(b.id, b.fingerprint).decision, 'deny');
  assert.equal(code(() => store.poll(a.id, a.fingerprint)), '409:already_consumed');
  assert.deepEqual(
    events.map((e) => e[0]),
    ['registered', 'registered', 'decided', 'decided', 'consumed', 'consumed'],
  );
});

test('pending の間は decision を返さない', () => {
  const { store } = make();
  const a = store.register(payload());
  assert.deepEqual(store.poll(a.id, a.fingerprint), { status: 'pending' });
  assert.deepEqual(store.poll(a.id, a.fingerprint), { status: 'pending' });
});

test('二重承認・決定の変更を禁止する', () => {
  const { store } = make();
  const a = store.register(payload());
  store.decide(a.id, 'allow');
  assert.equal(code(() => store.decide(a.id, 'allow')), '409:already_decided');
  assert.equal(code(() => store.decide(a.id, 'deny')), '409:already_decided');
  store.poll(a.id, a.fingerprint);
  assert.equal(code(() => store.decide(a.id, 'deny')), '409:already_decided');
});

test('複数要求は独立している', () => {
  const { store } = make();
  const a = store.register(payload({ session_id: 'A' }));
  const b = store.register(payload({ session_id: 'B' }));
  store.decide(a.id, 'allow');
  assert.deepEqual(store.poll(b.id, b.fingerprint), { status: 'pending' });
  store.decide(b.id, 'deny');
  assert.equal(store.poll(a.id, a.fingerprint).decision, 'allow');
  assert.equal(store.poll(b.id, b.fingerprint).decision, 'deny');
});

test('別要求の fingerprint では消費できず、状態も変わらない', () => {
  const { store } = make();
  const a = store.register(payload({ session_id: 'A' }));
  const b = store.register(payload({ session_id: 'B' }));
  store.decide(a.id, 'allow');
  assert.equal(code(() => store.poll(a.id, b.fingerprint)), '422:fingerprint_mismatch');
  assert.equal(code(() => store.poll(a.id, 'z'.repeat(64))), '422:fingerprint_mismatch');
  assert.equal(code(() => store.poll(a.id, undefined)), '422:fingerprint_mismatch');
  assert.equal(store.poll(a.id, a.fingerprint).decision, 'allow'); // 失敗した試行で消費されていない
});

test('不正な ID', () => {
  const { store } = make();
  for (const id of ['', 'abc', 'G'.repeat(32), '../x', undefined, 5, 'a'.repeat(33)]) {
    assert.equal(code(() => store.decide(id, 'allow')), '400:bad_id');
  }
  assert.equal(code(() => store.decide('0'.repeat(32), 'allow')), '404:not_found');
  const a = store.register(payload());
  assert.equal(code(() => store.decide(a.id, 'maybe')), '400:bad_decision');
  assert.equal(code(() => store.decide(a.id, undefined)), '400:bad_decision');
});

test('有効期限: 期限後は決定も消費もできず expired になる', () => {
  const { store, clock } = make();
  const a = store.register(payload());
  clock.t += 119999;
  store.decide(a.id, 'allow'); // 期限の 1ms 前は有効
  clock.t += 1; // ちょうど期限
  assert.equal(code(() => store.poll(a.id, a.fingerprint)), '410:expired'); // 未消費の allow も期限で失効
  const b = store.register(payload());
  clock.t += 120000;
  assert.equal(code(() => store.decide(b.id, 'allow')), '410:expired');
  assert.equal(code(() => store.poll(b.id, b.fingerprint)), '410:expired');
  assert.equal(store.view().pending_count, 0);
});

test('期限は延長されない（決定しても expires_at は変わらない）', () => {
  const { store, clock } = make();
  const a = store.register(payload());
  const before = a.expires_at;
  clock.t += 60000;
  store.decide(a.id, 'deny');
  assert.equal(store.view().recent[0].expires_at, before);
});

test('pending 上限 20 件。消費・失効で枠が空く', () => {
  const { store, clock } = make();
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push(store.register(payload({ session_id: `s${i}` })));
  assert.equal(code(() => store.register(payload())), '429:too_many_pending');
  store.decide(ids[0].id, 'deny');
  assert.equal(code(() => store.register(payload())), '429:too_many_pending'); // 未消費の決定も枠を使う
  store.poll(ids[0].id, ids[0].fingerprint);
  assert.equal(code(() => store.register(payload())), 'ok');
  clock.t += 120000;
  assert.equal(code(() => store.register(payload())), 'ok');
});

test('終了済みの保持件数上限: 古いものから削除され、削除済み ID は承認も再消費もできない', () => {
  const { store } = make({ maxFinished: 3 });
  const recs = [];
  for (let i = 0; i < 5; i++) {
    const r = store.register(payload({ session_id: `s${i}` }));
    store.decide(r.id, 'allow');
    store.poll(r.id, r.fingerprint);
    recs.push(r);
  }
  store.view();
  assert.equal(store.size(), 3);
  assert.equal(code(() => store.decide(recs[0].id, 'allow')), '404:not_found');
  assert.equal(code(() => store.poll(recs[0].id, recs[0].fingerprint)), '404:not_found');
  assert.equal(code(() => store.poll(recs[4].id, recs[4].fingerprint)), '409:already_consumed');
});

test('終了済みの保持期間 24 時間: 経過後は削除される', () => {
  const { store, clock } = make();
  const a = store.register(payload());
  store.decide(a.id, 'allow');
  store.poll(a.id, a.fingerprint);
  clock.t += 24 * 3600 * 1000 - 1;
  assert.equal(code(() => store.poll(a.id, a.fingerprint)), '409:already_consumed');
  clock.t += 1;
  assert.equal(code(() => store.poll(a.id, a.fingerprint)), '404:not_found');
  assert.equal(store.size(), 0);
});

test('失効した要求も保持期間後に削除される', () => {
  const { store, clock } = make();
  const a = store.register(payload());
  clock.t += 120000;
  store.view();
  assert.equal(store.size(), 1);
  clock.t += 24 * 3600 * 1000;
  store.view();
  assert.equal(store.size(), 0);
  assert.equal(code(() => store.decide(a.id, 'allow')), '404:not_found');
});

test('view は表示用の項目のみを返す', () => {
  const { store } = make();
  store.register(payload({ session_id: 'abcdefghijklmnopqrstuvwxyz' }));
  const item = store.view((p) => '~/' + p.split('/').pop()).pending[0];
  assert.deepEqual(Object.keys(item).sort(), ['capability', 'created_at', 'decision', 'expires_at', 'id', 'session', 'status', 'target', 'tool_name']);
  assert.equal(item.session, 'abcdefghijkl');
  assert.equal(item.target, '~/probe-target.txt');
});
