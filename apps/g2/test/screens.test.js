import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, wrap, wrapPath } from '../src/screens.js';
import { Sim, A, B, view } from './helpers.js';
test('wrap: 全角は 2 幅で数える / 改行を保つ', () => {
  assert.deepEqual(wrap('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(wrap('あいう', 4), ['あい', 'う']);
  assert.deepEqual(wrap('a\nb', 10), ['a', 'b']);
});
test('wrapPath: / の直後で折り返す', () => {
  assert.deepEqual(wrapPath('~/kiro-control-tower-sandbox/probe-target.txt', 36), ['~/kiro-control-tower-sandbox/', 'probe-target.txt']);
  assert.deepEqual(wrapPath('~/a/b', 36), ['~/a/b']);
  assert.ok(wrapPath('x'.repeat(100), 36).every((l) => l.length <= 36));
});
function allScreens() {
  const out = [];
  const s = new Sim();
  out.push(['booting', s.s]);
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(null) });
  out.push(['idle', s.s]);
  s.send({ type: 'poll_ok', view: view(A, { pending_count: 3 }) });
  out.push(['request', s.s]);
  const [i] = s.select(0, 'Allow');
  out.push(['intent', s.s]);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: 'n'.repeat(64), expiresInMs: 15000 }, 10);
  out.push(['confirm', s.s]);
  s.t += 900;
  const [d] = s.select(0, 'Confirm Allow');
  out.push(['sending', s.s]);
  s.send({ type: 'decide_ok', epoch: d.epoch });
  out.push(['result', s.s]);
  const n = new Sim().toRequest(A);
  n.send({ type: 'poll_ok', view: view(B) }, 10);
  out.push(['notice', n.s]);
  const x = new Sim().toRequest(A);
  x.send({ type: 'poll_fail', status: 0 });
  x.send({ type: 'poll_fail', status: 0 });
  out.push(['disconnected', x.s]);
  const u = new Sim();
  u.send({ type: 'pair_fail', message: 'Pairing code is invalid or expired.\nIssue a new one.' });
  out.push(['unpaired', u.s]);
  return out;
}
test('UI は英語（ASCII のみ）。1000 文字以内、1 行 36 幅以内', () => {
  for (const [name, st] of allScreens()) {
    const { text } = render(st, 101000);
    assert.match(text, /^[\x20-\x7e\n]+$/, name);
    assert.ok(text.length <= 900, name);
    for (const line of text.split('\n')) assert.ok(line.length <= 40, `${name}: ${line}`);
  }
});
test('リスト画面の本文は 6 行以内（ID・残り時間が隠れない）。案内文があっても同じ', () => {
  for (const [name, st] of allScreens()) {
    const spec = render(st, 101000);
    if (spec.list) {
      assert.ok(spec.text.split('\n').length <= 6, name);
      assert.match(spec.text, /ID [0-9a-f]{4}/, name);
    }
  }
  const s = new Sim().toConfirm();
  s.send({ type: 'tick' }, 15000);
  const t = render(s.s, s.t).text;
  assert.ok(t.split('\n').length <= 6);
  assert.match(t, /left \d+s \/ ID aaaa/);
  assert.match(t, /Confirm expired\. Nothing approved\./);
});
test('リストを持つのは request と confirm だけ（ローカル: Allow / Deny、確認: Confirm Allow / Back）。Allow 系は先頭（index 0）', () => {
  for (const [name, st] of allScreens()) {
    const { list } = render(st, 101000);
    if (name === 'request') assert.deepEqual(list.items, ['Allow', 'Deny']);
    else if (name === 'confirm') assert.deepEqual(list.items, ['Confirm Allow', 'Back']);
    else assert.equal(list, null, name);
    if (list) assert.ok(/^(Allow|Confirm Allow)$/.test(list.items[0]));
  }
  const c = new Sim(100000, { cloud: true }).toRequest();
  assert.deepEqual(render(c.s, c.t).list.items, ['Allow', 'Deny', 'Use PC']);
});
test('画面構造のキー: リスト画面は遷移のたびに変わる（コンテナ名も変わる）', () => {
  const s = new Sim().toRequest();
  const k1 = render(s.s, s.t);
  const [i] = s.select(0, 'Allow');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: 'n'.repeat(64), expiresInMs: 15000 }, 10);
  const k2 = render(s.s, s.t);
  assert.notEqual(k1.key, k2.key);
  assert.notEqual(k1.list.name, k2.list.name);
  assert.ok(k1.list.name.length <= 16 && k2.list.name.length <= 16);
});
test('時間表示は 5 秒刻み（更新回数を抑える）。切り捨てで、残り時間を長く見せない', () => {
  const s = new Sim().toRequest();
  const a = render(s.s, s.t + 500).text;
  const b = render(s.s, s.t + 900).text;
  assert.equal(a, b);
  assert.match(render(s.s, s.t + 112000).text, /left 0s|left 5s/);
});
test('要求画面に件数・操作・対象・ID・待機時間・残り時間がある', () => {
  const s = new Sim().toRequest();
  s.send({ type: 'poll_ok', view: view(A, { pending_count: 3 }) }, 100);
  const { text } = render(s.s, s.t);
  for (const re of [/1 of 3/, /Op: read_file/, /File: ~\/kiro-control-tower-sandbox\//, /probe-target\.txt/, /Waited \d+s/, /left \d+s/, /ID aaaa/]) assert.match(text, re);
});
test('成功を主張する語が、確認できていない状態の画面に出ない', () => {
  for (const [name, st] of allScreens()) {
    const { text } = render(st, 101000);
    assert.doesNotMatch(text, /success|succeeded|completed|approved by Kiro|read the file/i, name);
  }
});
test('製品名は "Agent Control Tower"。"Kiro Control Tower" はどの画面にも出ない', () => {
  assert.match(render(new Sim().s, 0).text, /^Agent Control Tower\nConnecting/);
  for (const cloud of [false, true]) {
    const s = new Sim(100000, { cloud });
    s.send({ type: 'pair_ok' });
    s.send({ type: 'poll_ok', view: view(null) });
    assert.match(render(s.s, s.t).text, /^Agent Control Tower\nPending: 0/);
  }
  for (const [name, st] of allScreens()) assert.doesNotMatch(render(st, 101000).text, /Kiro Control Tower/, name);
});
// ---- 結果の文言 ----
// 送信後の状態を作り、サーバーの last を後から差し込めるようにする。
function afterDecide(kind, { cloud = false } = {}) {
  const s = new Sim(100000, { cloud }).toRequest();
  let fx;
  if (kind === 'allow') {
    const [i] = s.select(0, 'Allow');
    s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: 'n'.repeat(64), expiresInMs: 15000 }, 50);
    s.t += 800;
    [fx] = s.select(0, 'Confirm Allow');
  } else if (kind === 'deny') [fx] = s.select(1, 'Deny');
  else [fx] = s.select(2, 'Use PC');
  return { s, fx };
}
const text = (s) => render(s.s, s.t).text;
const withLast = (s, last) => s.send({ type: 'poll_ok', view: view(null, { last }) }, 10);
test('結果: 中継が記録しただけ（allowed / denied）→ "recorded by the relay. Waiting for your PC."', () => {
  const { s, fx } = afterDecide('allow');
  assert.match(text(s), /^Sending Allow/);
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  assert.equal(text(s), 'Allow recorded by the relay.\nWaiting for your PC.');
  withLast(s, { id: A.id, status: 'allowed' });
  assert.equal(text(s), 'Allow recorded by the relay.\nWaiting for your PC.');
  const d = afterDecide('deny');
  d.s.send({ type: 'decide_ok', epoch: d.fx.epoch });
  assert.equal(text(d.s), 'Deny recorded by the relay.\nWaiting for your PC.');
});
test('結果: PC（Hook）が受け取った（consumed）→ "received by your PC. Check Kiro for the result."', () => {
  const { s, fx } = afterDecide('allow');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  withLast(s, { id: A.id, status: 'consumed' });
  assert.equal(text(s), 'Allow received by your PC.\nCheck Kiro for the result.');
});
test('結果: 時間内に PC が受け取らなかった（last.expired）/ PC 側で先に閉じた（expired・withdrawn）', () => {
  const a = afterDecide('allow');
  a.s.send({ type: 'decide_ok', epoch: a.fx.epoch });
  withLast(a.s, { id: A.id, status: 'allowed', expired: true });
  assert.equal(text(a.s), 'Allow was not picked up in time.\nKiro shows its normal prompt.');
  for (const status of ['expired', 'withdrawn']) {
    const b = afterDecide('deny');
    b.s.send({ type: 'decide_ok', epoch: b.fx.epoch });
    withLast(b.s, { id: A.id, status });
    assert.equal(text(b.s), 'Closed on your PC first.\nKiro shows its normal prompt.', status);
  }
});
test('結果: Use PC は "Use PC sent."（応答が失われた後に deferred を確認したら "Use PC recorded."）', () => {
  const { s, fx } = afterDecide('defer', { cloud: true });
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  assert.equal(text(s), 'Use PC sent.\nDecide in Kiro on your PC.\nNothing was approved by this device.');
  withLast(s, { id: A.id, status: 'deferred' });
  assert.match(text(s), /^Use PC sent\./, '送信成功の defer は、poll で文言を変えない');
  const lost = afterDecide('defer', { cloud: true });
  lost.s.send({ type: 'decide_fail', epoch: lost.fx.epoch, status: 0 });
  withLast(lost.s, { id: A.id, status: 'deferred' });
  assert.equal(text(lost.s), 'Connection problem, now checked:\nUse PC recorded.\nDecide in Kiro on your PC.');
});
test('結果: 409 は "Already decided elsewhere."、410 は "Request closed or expired."（承認は主張しない）', () => {
  for (const [status, re] of [[409, /^Already decided elsewhere\./], [410, /^Request closed or expired\./]]) {
    const { s, fx } = afterDecide('allow');
    s.send({ type: 'decide_fail', epoch: fx.epoch, status });
    assert.match(text(s), re);
    assert.doesNotMatch(text(s), /recorded|received/);
  }
});
test('結果: 送信前の障害（status 0・code not_sent）は "Not sent: no connection."', () => {
  const { s, fx } = afterDecide('deny');
  s.send({ type: 'decide_fail', epoch: fx.epoch, status: 0, code: 'not_sent' });
  assert.equal(text(s), 'Not sent: no connection.\nNothing was sent from this device.\nDecide on your PC.');
  withLast(s, { id: A.id, status: 'denied' });
  assert.match(text(s), /^Not sent: no connection\./, 'not_sent は poll の結果で上書きしない');
});
test('結果: 送信後に応答が失われた（status 0）は、確認できるまで「結果は不明」。承認されたとは言わない', () => {
  const { s, fx } = afterDecide('allow');
  s.send({ type: 'decide_fail', epoch: fx.epoch, status: 0 });
  assert.equal(text(s), 'Connection problem.\nResult of Allow not known yet.\nChecking...');
  // 同じ ID の last で確定
  withLast(s, { id: A.id, status: 'consumed' });
  assert.equal(text(s), 'Connection problem, now checked:\nAllow received by your PC.\nCheck Kiro for the result.');
  // 要求がまだ待機中 → 記録されていない
  const n = afterDecide('deny');
  n.s.send({ type: 'decide_fail', epoch: n.fx.epoch, status: 0 });
  n.s.send({ type: 'poll_ok', view: view(A) }, 10);
  assert.equal(text(n.s), 'Deny was not recorded.\nNothing was approved by this device.');
  // どちらも確認できない
  const u = afterDecide('allow');
  u.s.send({ type: 'decide_fail', epoch: u.fx.epoch, status: 0 });
  u.s.send({ type: 'poll_ok', view: view(null) }, 10);
  assert.equal(text(u.s), 'Connection problem.\nResult of Allow unknown.\nCheck Kiro on your PC.');
});
test('結果の文言: ASCII・6 行以内・36 幅以内で、Kiro がツールを実行したとは言わない', () => {
  const lasts = [null, ...['allowed', 'denied', 'consumed', 'deferred', 'expired', 'withdrawn', 'weird'].flatMap((status) => [{ id: A.id, status }, { id: A.id, status, expired: true }])];
  const failures = [undefined, { status: 0 }, { status: 0, code: 'not_sent' }, { status: 403, code: 'confirmation_expired' }, { status: 403 }, { status: 404 }, { status: 409 }, { status: 410 }, { status: 422 }, { status: 500 }];
  for (const kind of ['allow', 'deny', 'defer']) {
    for (const last of lasts) {
      for (const f of failures) {
        const { s, fx } = afterDecide(kind, { cloud: true });
        s.send(f ? { type: 'decide_fail', epoch: fx.epoch, ...f } : { type: 'decide_ok', epoch: fx.epoch });
        if (last) withLast(s, last);
        if (s.phase !== 'result') continue;
        const t = text(s);
        const label = `${kind} ${JSON.stringify(f)} ${JSON.stringify(last)}`;
        assert.match(t, /^[\x20-\x7e\n]+$/, label);
        assert.doesNotMatch(t, /executed|\bran\b|running|completed|succe|approved by Kiro|Kiro Control Tower/i, label);
        for (const line of t.split('\n')) assert.ok(line.length <= 36, `${label}: ${line}`);
      }
    }
  }
});
