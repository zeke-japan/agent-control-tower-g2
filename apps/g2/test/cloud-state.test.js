import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduce, listName, ITEMS, requestItems, initialState } from '../src/state.js';
import { render, noticeLines } from '../src/screens.js';
import { Sim, A, B, view } from './helpers.js';
import { CONFIG } from '../src/config.js';
const cloud = (t) => new Sim(t, { cloud: true });
// ---- 項目の構成 ----
test('項目: クラウドは Allow / Deny / Use PC（Allow が先頭 = 初期選択。確認画面へ進むだけ）。ローカルは Allow / Deny。確認は Confirm Allow / Back', () => {
  assert.deepEqual(ITEMS.requestCloud, ['Allow', 'Deny', 'Use PC']);
  assert.deepEqual(ITEMS.confirm, ['Confirm Allow', 'Back']);
  assert.deepEqual(ITEMS.unpaired, ['Try demo']);
  assert.deepEqual(requestItems(initialState('a', { cloud: true })), ['Allow', 'Deny', 'Use PC']);
  assert.deepEqual(requestItems(initialState('a')), ['Allow', 'Deny']);
  const s = cloud().toRequest();
  assert.deepEqual(render(s.s, s.t).list.items, ['Allow', 'Deny', 'Use PC']);
  const l = new Sim().toRequest();
  assert.deepEqual(render(l.s, l.t).list.items, ['Allow', 'Deny']);
  const c = cloud().toConfirm();
  assert.deepEqual(render(c.s, c.t).list.items, ['Confirm Allow', 'Back']);
});
test('クラウド: Allow の 2 段階。名前が返れば検証する', () => {
  const s = cloud().toConfirm();
  assert.equal(s.phase, 'confirm');
  const [fx] = s.select(0, 'Confirm Allow');
  assert.equal(fx.type, 'decide');
  assert.equal(fx.decision, 'allow');
  assert.equal(fx.nonce, 'n'.repeat(64));
});
test('Allow 側（index 0。ホストは省略する）は、描画前・待機中・コンテナ名の欠落・不一致・名前の食い違いでは intent にならない', () => {
  const s = new Sim(100000, { cloud: true, autoRender: false }).toRequest();
  assert.deepEqual(s.select(0, undefined, 400, s.list()), [], '描画成功の前');
  s.render();
  assert.deepEqual(s.select(0, undefined, 300), [], '描画成功の直後（待機中）');
  assert.equal(s.lastTrace, 'ignored:not-armed');
  assert.deepEqual(s.select(0, undefined, 400, undefined), []);
  assert.deepEqual(s.select(0, undefined, 400, 'zz9'), []);
  assert.deepEqual(s.select(undefined, undefined, 400, undefined), [], 'index 省略 + コンテナ名なし');
  assert.deepEqual(s.select(0, 'Use PC', 400), [], '名前が index の項目と食い違う');
  assert.deepEqual(s.select(2, 'Allow', 400), [], '名前が index の項目と食い違う（Use PC の位置）');
  assert.deepEqual(s.select(3, undefined, 400), [], '範囲外');
  assert.equal(s.fx.length, 0, 'ここまでは何の effect も出ない');
  assert.equal(s.select(0, 'Allow', CONFIG.quietMs + 100)[0].type, 'intent', '直前の入力から quietMs 空けた単独のタップ');
  assert.equal(s.select(0, 'Allow', 400).length, 0);
});
// ---- Use PC ----
test('Use PC: defer effect（固定した ID・fp）。結果は "Decide on your PC"。承認は送らない', () => {
  const s = cloud().toRequest();
  const fx = s.select(2, 'Use PC');
  assert.deepEqual(fx.map((f) => ({ ...f, epoch: undefined })), [{ type: 'defer', epoch: undefined, id: A.id, fp: A.fp }]);
  assert.equal(s.phase, 'sending');
  assert.match(render(s.s, s.t).text, /Sending Use PC/);
  s.send({ type: 'decide_ok', epoch: fx[0].epoch });
  assert.equal(s.phase, 'result');
  const t = render(s.s, s.t).text;
  assert.match(t, /^Use PC sent\.\nDecide in Kiro on your PC\./);
  assert.doesNotMatch(t, /approved by Kiro|Allow/);
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.fxOf('intent').length, 0);
});
test('Use PC: コンテナ名が古ければ無視。index の省略は Allow であり Deny / Use PC ではない。失敗しても承認にならない', () => {
  const s = cloud().toRequest();
  assert.deepEqual(s.select(2, 'Use PC', 400, 'old'), []);
  assert.deepEqual(s.select(1, 'Deny', 400, 'old'), [], '古いコンテナ名は Deny も無視');
  const fx = s.select(undefined, undefined, CONFIG.quietMs + 100);
  assert.equal(fx[0].type, 'intent', '省略 = Allow（intent）。Deny / defer にはならない');
  assert.equal(s.fxOf('defer').length + s.fxOf('decide').length, 0);
  const f = cloud().toRequest();
  const [d] = f.select(2, 'Use PC');
  f.send({ type: 'decide_fail', epoch: d.epoch, status: 0 });
  assert.match(render(f.s, f.t).text, /^Connection problem\.\nResult of Use PC not known yet\.\nChecking\.\.\./);
  assert.equal(f.fxOf('decide').length, 0);
});
test('ローカルモードには Use PC が無い（index 1 は Deny、index 2 は範囲外）', () => {
  const s = new Sim().toRequest();
  assert.deepEqual(s.select(2, 'Use PC'), []);
  assert.deepEqual(s.select(1, 'Allow'), [], '名前が食い違う');
  assert.equal(s.select(0, 'Allow', CONFIG.quietMs + 100)[0].type, 'intent');
  const d = new Sim().toRequest();
  assert.equal(d.select(1, 'Deny')[0].decision, 'deny');
});
// ---- ダブルタップ（ルートページ） ----
test('ダブルタップ: ルートページは終了確認（exit）。確認画面だけは戻る（ナンスを取り消す）', () => {
  const dbl = (s, dt = 400) => s.send({ type: 'input', input: { kind: 'double' } }, dt);
  const unp = cloud();
  unp.send({ type: 'pair_fail', message: '' });
  assert.deepEqual(dbl(unp), [{ type: 'exit' }]);
  const idle = cloud();
  idle.send({ type: 'pair_ok' });
  idle.send({ type: 'poll_ok', view: view(null) });
  assert.deepEqual(dbl(idle), [{ type: 'exit' }]);
  const req = cloud().toRequest();
  assert.deepEqual(dbl(req), [{ type: 'exit' }]);
  assert.equal(req.phase, 'request');
  const res = cloud().toRequest();
  const [d] = res.select(1, 'Deny');
  res.send({ type: 'decide_ok', epoch: d.epoch });
  assert.deepEqual(dbl(res), [], '結果画面では終了確認を出さない（連打の続きで終了しない）');
  assert.equal(res.lastTrace, 'ignored:exit-suppressed-result');
  const note = cloud().toRequest();
  note.send({ type: 'poll_ok', view: view(B) }, 10);
  assert.equal(note.phase, 'notice');
  assert.deepEqual(dbl(note), [], '通知画面でも出さない（数秒で待機画面に戻る）');
  const disc = cloud().toRequest();
  disc.send({ type: 'poll_fail', status: 0 });
  disc.send({ type: 'poll_fail', status: 0 });
  assert.equal(disc.phase, 'disconnected');
  assert.deepEqual(dbl(disc), [{ type: 'exit' }]);
  const conf = cloud().toConfirm();
  assert.deepEqual(dbl(conf), [{ type: 'cancel', id: A.id }]);
  assert.equal(conf.phase, 'request');
});
// ---- ペアリングの流れ ----
test('未接続 → 接続 → 401 で未接続へ（保存済みセッションの破棄を指示）', () => {
  const s = cloud();
  s.send({ type: 'pair_fail', message: '' });
  assert.equal(s.phase, 'unpaired');
  const r = render(s.s, s.t);
  assert.deepEqual(r.list.items, ['Try demo']);
  assert.match(r.text, /^Not connected\.\nOn your PC run:\nnpx agent-control-tower-g2 setup\nThen enter the code on your phone\./);
  s.send({ type: 'pair_ok' });
  assert.equal(s.phase, 'booting');
  s.send({ type: 'poll_ok', view: view(null) });
  assert.equal(s.phase, 'idle');
  const fx = s.send({ type: 'poll_fail', status: 401 });
  assert.deepEqual(fx, [{ type: 'clear_session' }]);
  assert.equal(s.phase, 'unpaired');
  assert.equal(s.s.lock, null);
  assert.match(render(s.s, s.t).text, /^Not connected\./);
  assert.equal(render(s.s, s.t).list.items[0], 'Try demo');
});
test('401 は intent / decide の応答でも未接続へ。承認しない', () => {
  const s = cloud().toRequest();
  const [i] = s.select(0, 'Allow');
  const fx = s.send({ type: 'intent_fail', epoch: i.epoch, status: 401 });
  assert.deepEqual(fx.map((f) => f.type), ['cancel', 'clear_session']);
  assert.equal(s.phase, 'unpaired');
  const t = cloud().toConfirm();
  const [d] = t.select(0, 'Confirm Allow');
  const fx2 = t.send({ type: 'decide_fail', epoch: d.epoch, status: 401 });
  assert.deepEqual(fx2, [{ type: 'clear_session' }]);
  assert.equal(t.phase, 'unpaired');
  assert.equal(t.s.confirm, null);
});
test('未接続画面: 6 行以内・ASCII・Try demo 以外の入力は何も起こさない。ローカルは従来の画面', () => {
  const s = cloud();
  s.send({ type: 'pair_fail', message: 'Could not save. Try again.' });
  const { text } = render(s.s, s.t);
  assert.ok(text.split('\n').length <= 6);
  assert.match(text, /^[\x20-\x7e\n]+$/);
  assert.deepEqual(s.select(1, 'Try demo'), [], '範囲外');
  assert.deepEqual(s.select(0, 'Try demo', 400, 'old'), [], '古いコンテナ');
  assert.deepEqual(s.select(0, 'Try demo', 400, undefined), [], 'コンテナ名なし（Try demo もコンテナ名が必須）');
  assert.deepEqual(s.select(undefined, undefined, 400, undefined), [], 'index 省略 + コンテナ名なし');
  assert.equal(s.fxOf('demo_start').length, 0);
  assert.deepEqual(s.select(0, 'Deny', 400), [], '名前が食い違う');
  const l = new Sim();
  l.send({ type: 'pair_fail', message: 'x' });
  assert.equal(render(l.s, l.t).list, null);
  assert.match(render(l.s, l.t).text, /^Not paired\./);
});
test('起動直後（booting）も何かを表示する。クラウドは Agent Control Tower', () => {
  const s = cloud();
  assert.match(render(s.s, s.t).text, /^Agent Control Tower\nConnecting/);
});
// ---- TEST の要求 ----
test('TEST の要求: タイトルは "TEST - nothing will run"。同じ 2 段階の流れ', () => {
  const T = { ...A, test: true };
  const s = cloud().toRequest(T);
  assert.equal(s.s.lock.test, true);
  assert.match(render(s.s, s.t).text, /^TEST - nothing will run\n/);
  const [i] = s.select(0, 'Allow');
  assert.equal(i.type, 'intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: T.id, nonce: 'n'.repeat(64), expiresInMs: 30000 }, 50);
  s.t += 800;
  assert.match(render(s.s, s.t).text, /^TEST - Confirm ALLOW\?/);
  assert.equal(s.select(0, 'Confirm Allow')[0].type, 'decide');
  const n = cloud().toRequest(A);
  assert.doesNotMatch(render(n.s, n.t).text, /TEST/);
  const multi = cloud().toRequest(T);
  multi.send({ type: 'poll_ok', view: view(T, { pending_count: 3 }) });
  assert.ok(render(multi.s, multi.t).text.split('\n')[0].length <= 36);
});
// ---- 通知 ----
const notice = (state, display, kind = 'shell') => ({ id: `n${display}`, kind, display, age_ms: 1000, state });
test('アイドル画面: Pending と最大 2 件の通知。6 行以内・ASCII のみ', () => {
  const s = cloud();
  s.send({ type: 'pair_ok' });
  const notices = [notice('past', 'mcp', 'mcp'), notice('waiting_on_pc', 'npm test'), notice('past', 'third'), notice('waiting_on_pc', 'x'.repeat(200))];
  s.send({ type: 'poll_ok', view: view(null, { pending_count: 0, notices }) });
  assert.equal(s.phase, 'idle');
  const lines = render(s.s, s.t).text.split('\n');
  assert.ok(lines.length <= 6);
  assert.deepEqual(lines.slice(1, 4), ['Pending: 0', 'PC: npm test (waiting)', lines[3]]);
  assert.match(lines[3], /^PC: x+\.*.*\(waiting\)$|^PC: x/);
  assert.ok(lines.filter((l) => l.startsWith('PC:')).length === 2);
  assert.match(render(s.s, s.t).text, /^[\x20-\x7e\n]+$/);
  assert.deepEqual(noticeLines({ notices: [notice('waiting_on_pc', 'npm test'), notice('past', 'mcp', 'mcp')] }), ['PC: npm test (waiting)', 'PC: earlier: mcp']);
});
test('通知の表示: 非 ASCII・改行・制御文字・巨大な文字列・不正な形式でも 1 行の ASCII に収まる', () => {
  const hostile = [notice('waiting_on_pc', '日本語\nline2\u0007\u001b[31m'), { state: 'past', kind: 'a'.repeat(5000) }, null, 'str', 5, { state: 'waiting_on_pc' }];
  const out = noticeLines({ notices: hostile });
  assert.ok(out.length <= 2);
  for (const l of out) {
    assert.match(l, /^[\x20-\x7e]+$/);
    assert.ok(l.length <= 36);
  }
  assert.deepEqual(noticeLines(null), []);
  assert.deepEqual(noticeLines({ notices: 'x' }), []);
  assert.deepEqual(noticeLines({}), []);
  for (const n of [0, 1, 2, 5]) {
    const s = cloud();
    s.send({ type: 'pair_ok' });
    s.send({ type: 'poll_ok', view: view(null, { notices: Array.from({ length: n }, (_, i) => notice('past', `m${i}`)) }) });
    const t = render(s.s, s.t).text.split('\n');
    assert.ok(t.length <= 6, `notices=${n}`);
    assert.equal(t.filter((l) => l.startsWith('PC:')).length, Math.min(n, 2));
  }
});
test('ローカルモードのアイドル画面は通知を出さない（従来どおり）', () => {
  const s = new Sim();
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(null, { notices: [notice('waiting_on_pc', 'npm test')] }) });
  assert.doesNotMatch(render(s.s, s.t).text, /PC:/);
  assert.match(render(s.s, s.t).text, /^Agent Control Tower\nPending: 0/);
});
// ---- ダブルタップ保留（G2 の Allow 系）----
test('保留: Allow は 350 ms 保留し、その間のダブルタップは取り消して終了確認。確認画面では戻る（ナンスを取り消す）', () => {
  const s = cloud().toRequest();
  s.autoGuard = false;
  const [later] = s.select(0, 'Allow');
  assert.deepEqual(later, { type: 'later', ms: 350, event: { type: 'guard_done', epoch: s.s.epoch } });
  assert.ok(s.s.guard);
  assert.deepEqual(s.send({ type: 'input', input: { kind: 'double' } }, 50), [{ type: 'exit' }]);
  assert.equal(s.s.guard, null);
  assert.deepEqual(s.send(later.event, 300), [], '取り消した保留は、遅れて完了しても何もしない');
  assert.equal(s.fxOf('intent').length, 0);
  assert.equal(s.phase, 'request');
  const c = cloud().toConfirm();
  c.autoGuard = false;
  const [l2] = c.select(0, 'Confirm Allow');
  assert.equal(l2.type, 'later');
  assert.deepEqual(c.send({ type: 'input', input: { kind: 'double' } }, 50), [{ type: 'cancel', id: A.id }]);
  assert.equal(c.phase, 'request');
  assert.deepEqual(c.send(l2.event, 300), []);
  assert.equal(c.fxOf('decide').length, 0);
});
test('保留: 画面の変化・suspend・期限切れで保留は捨てられ、完了しても承認されない', () => {
  for (const drop of [
    (c) => c.send({ type: 'suspend' }),
    (c) => c.send({ type: 'poll_ok', view: view(B) }, 10),
    (c) => c.send({ type: 'tick' }, 16000),
  ]) {
    const c = cloud().toConfirm();
    c.autoGuard = false;
    const [l] = c.select(0, 'Confirm Allow');
    drop(c);
    assert.equal(c.s.guard, null);
    assert.deepEqual(c.send(l.event, 100).filter((f) => f.type === 'decide'), []);
  }
  const r = cloud().toRequest();
  r.autoGuard = false;
  const [l] = r.select(0, 'Allow');
  r.send({ type: 'suspend' });
  assert.deepEqual(r.send(l.event, 100), []);
  assert.equal(r.fxOf('intent').length, 0);
});
// ---- ランダム不変条件（両レイアウト） ----
function rng(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
for (const isCloud of [true, false]) {
  const DENY = 1;
  test(`ランダム（${isCloud ? 'クラウド Allow/Deny/Use PC' : 'ローカル Allow/Deny'}）: Allow は intent → 確認画面 → 確定だけ。正確なコンテナ名・描画済み・待機・保留・期限内`, () => {
    let allows = 0;
    let defers = 0;
    for (let seed = 1; seed <= 3000; seed++) {
      const rand = rng(seed * 104729 + (isCloud ? 1 : 2));
      const pick = (a) => a[Math.floor(rand() * a.length)];
      const s = new Sim(100000, { autoRender: false, cloud: isCloud });
      s.send({ type: 'pair_ok' });
      const names = [];
      let pending = null;
      for (let step = 0; step < 150; step++) {
        const before = s.s;
        names.push(listName(before));
        const dt = pick([0, 10, 100, 350, 800, 800, 800, 800, 800, 2000, 6000]);
        const cur = listName(before);
        const container = pick([cur, cur, cur, cur, undefined, pick(names), 'zz9']);
        const lockId = before.lock ? before.lock.id : A.id;
        const ev = pick([
          () => ({ type: 'poll_ok', view: view(pick([null, A, A, B, { ...A, test: true }])) }),
          () => ({ type: 'poll_ok', view: view(before.lock ? { ...before.lock } : A) }),
          () => ({ type: 'poll_fail', status: rand() < 0.01 ? 401 : 0 }),
          () => (rand() < 0.1 ? { type: 'pair_fail', message: '' } : { type: 'tick' }),
          () => (before.phase === 'unpaired' ? { type: 'pair_ok' } : { type: 'tick' }),
          () => ({ type: 'tick' }),
          () => ({ type: 'suspend' }),
          () => ({ type: 'rendered', name: pick([cur, cur, cur, pick(names), undefined]) }),
          () => ({ type: 'rendered', name: cur }),
          () => ({ type: 'rendered', name: cur }),
          () => ({ type: 'intent_ok', epoch: before.epoch, id: lockId, nonce: `${seed}${step}`.padStart(64, '0'), expiresInMs: 30000 }),
          () => ({ type: 'input', input: { kind: 'select', source: pick(['list', 'list', undefined]), index: pick([undefined, 0, 1, 2, 3, -1, 1.5]), name: pick([undefined, undefined, 'Allow', 'Use PC', 'Confirm Allow', 'Back', 'Deny']), container } }),
          () => ({ type: 'input', input: { kind: 'select', source: 'list', index: undefined, name: undefined, container } }),
          () => ({ type: 'input', input: { kind: 'select', source: 'list', index: undefined, name: undefined, container } }),
          () => ({ type: 'input', input: { kind: 'select', source: 'list', index: pick([1, 2]), name: undefined, container } }),
          () => ({ type: 'input', input: { kind: pick(['double', 'other']) } }),
          () => ({ type: 'input', input: { kind: 'phone', action: pick(isCloud ? ['allow', 'confirm', 'allow', 'confirm', 'deny', 'defer', 'back', 'demo'] : ['allow', 'confirm', 'allow', 'confirm', 'deny', 'back']), seq: pick([before.screenSeq, before.screenSeq, before.screenSeq - 1]) } }),
          () => (pending ? { ...pending } : { type: 'tick' }),
          () => (pending ? { ...pending } : { type: 'tick' }),
          () => ({ type: 'intent_ok', epoch: pick([before.epoch, before.epoch, before.epoch - 1]), id: pick([lockId, lockId, B.id]), nonce: `${seed}${step}`.padStart(64, '0'), expiresInMs: pick([30000, 30000, 15000, 3000]) }),
          () => ({ type: 'decide_ok', epoch: before.epoch }),
          () => ({ type: 'decide_fail', epoch: before.epoch, status: pick([0, 409, 403, 401]) }),
        ])();
        const r = reduce(before, ev, s.t + dt);
        s.t += dt;
        s.s = r.state;
        const input = ev.type === 'input' ? ev.input : null;
        const phone = !!input && input.kind === 'phone';
        const decided = r.effects.filter((f) => f.type === 'decide' || f.type === 'defer');
        assert.ok(decided.length <= 1, `seed ${seed}: 1 回の入力で決定は 1 つだけ`);
        for (const f of r.effects) {
          if (f.type === 'later') {
            pending = f.event;
            assert.ok(input && input.source === 'list', `seed ${seed}: 保留は list のクリックだけ`);
            assert.equal(input.container, listName(before), `seed ${seed}: コンテナ名の一致が必須`);
            assert.ok(input.index === undefined || input.index === 0);
            assert.ok(input.name === undefined || ['Allow', 'Confirm Allow'].includes(input.name));
            assert.equal(before.renderedList, listName(before), `seed ${seed}: 描画成功の後だけ`);
          }
          if (f.type === 'intent') {
            assert.equal(before.phase, 'request');
            assert.equal(f.id, before.lock.id);
            if (phone) assert.ok(input.seq === before.screenSeq && s.t - before.shownAt >= 600 && !before.guard);
            else assert.ok(ev.type === 'guard_done' && before.guard && before.guard.action === 'intent' && s.t < before.lock.expiresAt, `seed ${seed}: G2 の intent は保留の完了だけ`);
          }
          if (f.type === 'defer') {
            defers++;
            assert.equal(before.phase, 'request');
            if (!phone) {
              assert.ok(isCloud, 'Use PC はクラウドだけ');
              assert.equal(input.index, 2);
              assert.ok(input.name === undefined || input.name === 'Use PC');
            } else assert.equal(input.seq, before.screenSeq);
            assert.deepEqual([f.id, f.fp], [before.lock.id, before.lock.fp]);
          }
          if (f.type === 'decide' && f.decision === 'allow') {
            allows++;
            assert.equal(before.phase, 'confirm', `seed ${seed}: Allow は確認画面からだけ`);
            assert.ok(s.t < before.confirm.until, `seed ${seed}: 確認期限内だけ`);
            assert.equal(f.nonce, before.confirm.nonce);
            assert.deepEqual([f.id, f.fp], [before.lock.id, before.lock.fp]);
            assert.ok(s.t < before.lock.expiresAt);
            if (phone) assert.ok(input.seq === before.screenSeq && s.t - before.shownAt >= 700 && !before.guard);
            else assert.ok(ev.type === 'guard_done' && before.guard && before.guard.action === 'confirm', `seed ${seed}: G2 の確定は保留の完了だけ`);
          }
          if (f.type === 'decide' && f.decision === 'deny') assert.ok(phone || input.index === DENY || input.name === 'Deny');
        }
        if (s.s.phase !== 'confirm') assert.equal(s.s.confirm, null);
        if (s.s.phase === 'unpaired' || s.s.phase === 'disconnected') assert.equal(s.s.lock, null);
      }
    }
    assert.ok(allows >= 30, `正しい Allow が十分ある: ${allows}`);
    if (isCloud) assert.ok(defers >= 30, `Use PC も十分ある: ${defers}`);
  });
}
