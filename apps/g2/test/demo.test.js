import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemoClient, DEMO_NONCE_MS, DEMO_REQUEST_MS } from '../src/demo.js';
import { createClient } from '../src/client.js';
import { runEffect, selectClient } from '../src/effects.js';
import { initialState, reduce, listName } from '../src/state.js';
import { render } from '../src/screens.js';
import { Sim } from './helpers.js';
function clock(t = 1000) {
  const c = () => c.t;
  c.t = t;
  return c;
}
async function withFetchSpy(fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (...a) => {
    calls.push(a);
    return Promise.reject(new Error('fetch must not be called'));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}
test('デモ要求: DEMO ラベル、~/demo/notes.txt、期限は 120 秒', async () => {
  const now = clock();
  const d = createDemoClient({ now });
  const v = await d.state();
  assert.equal(v.label, 'DEMO');
  assert.equal(v.current.target, '~/demo/notes.txt');
  assert.equal(v.current.test, false);
  assert.equal(v.current.remaining_ms, DEMO_REQUEST_MS);
  assert.match(v.current.fp, /^[0-9a-f]{8}$/);
  now.t += 5000;
  assert.equal((await d.state()).current.waited_ms, 5000);
});
test('デモ: Allow はナンス必須・1 回限り・30 秒で失効。Deny / Use PC は 1 回で確定', async () => {
  const now = clock();
  const d = createDemoClient({ now });
  const { id, fp } = (await d.state()).current;
  await assert.rejects(() => d.decide(id, fp, 'allow'), { status: 403, code: 'confirmation_required' });
  const i1 = await d.intent(id, fp);
  assert.equal(i1.expires_in_ms, DEMO_NONCE_MS);
  await assert.rejects(() => d.decide(id, fp, 'allow', 'wrong'), { status: 403 });
  await assert.rejects(() => d.decide(id, fp, 'allow', i1.nonce), { status: 403 }, '誤ったナンスで 1 回消費される');
  const i2 = await d.intent(id, fp);
  now.t += DEMO_NONCE_MS;
  await assert.rejects(() => d.decide(id, fp, 'allow', i2.nonce), { status: 403, code: 'confirmation_expired' });
  const i3 = await d.intent(id, fp);
  await d.cancel(id);
  await assert.rejects(() => d.decide(id, fp, 'allow', i3.nonce), { status: 403 });
  const i4 = await d.intent(id, fp);
  assert.deepEqual(await d.decide(id, fp, 'allow', i4.nonce), { id, status: 'consumed' });
  await assert.rejects(() => d.decide(id, fp, 'deny'), { status: 409 });
  const v = await d.state();
  assert.equal(v.current, null);
  assert.equal(v.last.decision, 'allow');
});
test('デモ: ID・fp の不一致、期限切れ、defer', async () => {
  const now = clock();
  const d = createDemoClient({ now });
  const { id, fp } = (await d.state()).current;
  await assert.rejects(() => d.intent('x'.repeat(32), fp), { status: 404 });
  await assert.rejects(() => d.intent(id, 'ffffffff'), { status: 422 });
  await d.defer(id, fp);
  assert.equal((await d.state()).last.decision, 'defer');
  const d2 = createDemoClient({ now });
  const r = (await d2.state()).current;
  now.t += DEMO_REQUEST_MS;
  await assert.rejects(() => d2.intent(r.id, r.fp), { status: 410 });
  assert.equal((await d2.state()).current, null);
});
test('デモの分離: 全操作で fetch を呼ばない（スパイで確認）', async () => {
  const calls = await withFetchSpy(async () => {
    const now = clock();
    const d = createDemoClient({ now });
    const real = createClient({ mode: 'cloud', base: 'https://example.invalid' }); // 既定の fetch を使う実クライアント（未接続）
    const dispatched = [];
    let s = initialState('t1', { cloud: true });
    s = reduce(s, { type: 'pair_fail', message: '' }, 1000).state;
    // 未接続画面で "Try demo"（index 省略 = 先頭、コンテナ名あり）
    const r = reduce(s, { type: 'input', input: { kind: 'select', index: undefined, name: undefined, container: listName(s) } }, 5000);
    assert.deepEqual(r.effects, [{ type: 'demo_start' }]);
    assert.equal(r.state.demo, true);
    const deps = (state) => ({ client: selectClient(state, real, d), dispatch: (e) => dispatched.push(e), exit() {}, startDemo() {}, clearSession() {} });
    s = r.state;
    // デモ状態ではクライアントはデモ側が選ばれる
    assert.equal(selectClient(s, real, d), d);
    const v = await d.state();
    s = reduce(s, { type: 'poll_ok', view: v, sentAt: 5000 }, 5000).state;
    assert.equal(s.phase, 'request');
    assert.equal(s.lock.id, v.current.id);
    // Allow（index 0。ホストは省略）→ 保留 → intent → 確認 → 保留 → 確定、のすべての effect をデモクライアントで実行
    const step = (st, input, t) => reduce(st, { type: 'input', input }, t);
    const guardDone = (st, o, t) => {
      const later = o.effects.find((f) => f.type === 'later');
      assert.ok(later, 'G2 の Allow 系はダブルタップ保留を経由する');
      assert.equal(later.ms, 350);
      return reduce(st, later.event, t);
    };
    s = reduce(s, { type: 'rendered', name: listName(s) }, 5000).state;
    let o = step(s, { kind: 'select', source: 'list', index: undefined, container: listName(s) }, 5700);
    assert.equal(o.effects.some((f) => f.type === 'intent'), false, '保留が完了するまで intent は出ない');
    o = guardDone(o.state, o, 6050);
    s = o.state;
    for (const fx of o.effects) runEffect(fx, deps(s));
    await new Promise((r2) => setImmediate(r2));
    const ev = dispatched.shift();
    assert.equal(ev.type, 'intent_ok');
    s = reduce(s, ev, 6100).state;
    s = reduce(s, { type: 'rendered', name: listName(s) }, 6100).state;
    o = step(s, { kind: 'select', source: 'list', index: undefined, container: listName(s) }, 7000);
    o = guardDone(o.state, o, 7350);
    s = o.state;
    for (const fx of o.effects) runEffect(fx, deps(s));
    await new Promise((r2) => setImmediate(r2));
    assert.equal(dispatched.shift().type, 'decide_ok');
  });
  assert.equal(calls.length, 0, 'fetch は呼ばれない');
});
test('デモの結果表示と、結果の後の未接続画面への復帰（通信なし）', async () => {
  const s = new Sim(100000, { cloud: true });
  s.send({ type: 'pair_fail', message: '' });
  s.select(0, 'Try demo');
  assert.equal(s.s.demo, true);
  assert.equal(s.phase, 'booting');
  const d = createDemoClient({ now: () => s.t });
  s.send({ type: 'poll_ok', view: await d.state() });
  assert.equal(s.phase, 'request');
  assert.match(render(s.s, s.t).text, /^DEMO - nothing is sent/);
  const [fx] = s.select(1, 'Deny');
  assert.equal(fx.type, 'decide');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  assert.match(render(s.s, s.t).text, /Demo: nothing was sent\./);
  s.send({ type: 'tick' }, 7000);
  assert.equal(s.phase, 'unpaired', '結果の後は Not connected へ');
  assert.equal(s.s.demo, false);
  assert.match(render(s.s, s.t).text, /^Not connected\./);
  assert.deepEqual(s.fxOf('demo_start').length, 1);
  assert.equal(s.fx.some((f) => f.type === 'clear_session'), false);
});
test('デモ中のダブルタップは終了確認（ルートページ）。デモ中の期限切れも未接続画面へ戻る', async () => {
  const s = new Sim(100000, { cloud: true });
  s.send({ type: 'pair_fail', message: '' });
  s.select(0, 'Try demo');
  const d = createDemoClient({ now: () => s.t });
  s.send({ type: 'poll_ok', view: await d.state() });
  assert.deepEqual(s.send({ type: 'input', input: { kind: 'double', container: s.list() } }, 400), [{ type: 'exit' }]);
  s.send({ type: 'tick' }, DEMO_REQUEST_MS + 1000);
  assert.equal(s.phase, 'notice');
  s.send({ type: 'tick' }, 4000);
  assert.equal(s.phase, 'unpaired');
  assert.equal(s.s.demo, false);
});
test('デモ: スマートフォンの demo → allow → confirm も、通信なし（fetch を呼ばない）', async () => {
  const calls = await withFetchSpy(async () => {
    const s = new Sim(100000, { cloud: true, autoRender: false });
    s.send({ type: 'pair_fail', message: '' });
    const real = createClient({ mode: 'cloud', base: 'https://example.invalid' });
    const d = createDemoClient({ now: () => s.t });
    const dispatched = [];
    const run = (fxs) => fxs.forEach((fx) => runEffect(fx, { client: selectClient(s.s, real, d), dispatch: (e) => dispatched.push(e), exit() {}, startDemo() {}, clearSession() {} }));
    run(s.phone('demo'));
    assert.equal(s.s.demo, true);
    s.send({ type: 'poll_ok', view: await d.state() });
    assert.equal(s.phase, 'request');
    run(s.phone('allow', 800));
    await new Promise((r) => setImmediate(r));
    const ev = dispatched.shift();
    assert.equal(ev.type, 'intent_ok');
    s.send(ev, 10);
    run(s.phone('confirm', 800));
    await new Promise((r) => setImmediate(r));
    assert.equal(dispatched.shift().type, 'decide_ok');
  });
  assert.equal(calls.length, 0, 'fetch は呼ばれない');
});
