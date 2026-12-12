// index による判定の正式採用に伴う回帰テスト（描画成功の確認、古いイベント、コンテナ名の一意性、診断ログ）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listName, initialState, reduce } from '../src/state.js';
import { classifyEvent } from '../src/input.js';
import { OsEventTypeList as T, evenHubEventFromJson } from '@evenrealities/even_hub_sdk';
import { Sim, A, B, view } from './helpers.js';
import { CONFIG } from '../src/config.js';
const NONCE = 'n'.repeat(64);
// 描画成功を自動で返さない Sim で、要求画面まで進める
function manual(cur = A) {
  const s = new Sim(100000, { autoRender: false });
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(cur) });
  return s;
}
// ---- 描画成功の確認 ----
// 項目の並び: 要求（ローカル）= [Allow, Deny]、確認 = [Confirm Allow, Back]。先頭の index はホストが省略する。
test('描画成功の確認前は、要求画面の Allow を受け付けない。受付は描画成功から 600 ms 後（Deny は受け付ける）', () => {
  const s = manual();
  assert.equal(s.phase, 'request');
  assert.deepEqual(s.select(0, undefined), []);
  assert.equal(s.lastTrace, 'ignored:not-rendered');
  assert.equal(s.phase, 'request');
  s.render();
  assert.deepEqual(s.select(0, undefined, 400), [], '描画成功の直後');
  assert.equal(s.lastTrace, 'ignored:not-armed');
  const [i] = s.select(0, undefined, CONFIG.quietMs + 100);
  assert.equal(i.type, 'intent');
  assert.equal(s.traces.at(-1), 'guard:intent');
  const d = manual();
  const [fx] = d.select(1, undefined);
  assert.equal(fx.decision, 'deny', 'Deny は描画確認前でも可（安全側）');
});
test('描画成功の確認前は、確認画面の Confirm Allow を受け付けない。受付は描画成功から 700 ms 後', () => {
  const s = manual();
  s.render();
  const [i] = s.select(0, undefined, 700);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  assert.equal(s.phase, 'confirm');
  s.t += 5000;
  assert.deepEqual(s.select(0, undefined), [], '確認画面が描画されるまでは確定しない');
  assert.equal(s.lastTrace, 'ignored:not-rendered');
  s.render(undefined, 400);
  assert.deepEqual(s.select(0, undefined, 400), [], '描画成功の直後');
  assert.equal(s.lastTrace, 'ignored:not-armed');
  const [d] = s.select(0, undefined, CONFIG.quietMs + 100);
  assert.equal(d.decision, 'allow');
  assert.equal(d.nonce, NONCE);
});
test('描画の失敗（成功通知なし）が続く限り、Allow 系は受け付けない', () => {
  const s = manual();
  for (let k = 0; k < 5; k++) assert.deepEqual(s.select(0, undefined, 1000), []);
  assert.equal(s.fxOf('intent').length, 0);
  assert.equal(s.fxOf('later').length, 0, '保留も始まらない');
  s.render();
  const [i] = s.select(0, undefined, 700);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  for (let k = 0; k < 5; k++) assert.deepEqual(s.select(0, undefined, 1000), []);
  assert.equal(s.fxOf('decide').length, 0);
});
test('古い画面の描画成功では、現在の画面の Allow 系は解禁されない', () => {
  const s = manual();
  const oldName = s.list();
  s.render();
  const [i] = s.select(0, undefined, 700);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  s.render(oldName, 10); // 遅れて届いた、前の画面の成功通知
  s.t += 2000;
  assert.deepEqual(s.select(0, undefined), []);
  assert.equal(s.lastTrace, 'ignored:not-rendered');
  for (const bad of [undefined, null, 5, {}]) s.send({ type: 'rendered', name: bad });
  assert.deepEqual(s.select(0, undefined, 400), []);
  assert.equal(s.fxOf('decide').length, 0);
});
test('描画成功の後に別の画面へ移ると、新しい画面の描画成功まで再び受け付けない', () => {
  const s = manual();
  s.render();
  const [i] = s.select(0, undefined, 700);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  s.render();
  s.select(1, undefined, 1000); // Back
  assert.equal(s.phase, 'request');
  assert.deepEqual(s.select(0, undefined, 400), [], '戻った後の要求画面は未描画');
  assert.equal(s.lastTrace, 'ignored:not-rendered');
  s.render(undefined, 10);
  assert.deepEqual(s.select(0, undefined, 400), [], '描画直後は待機中');
  assert.equal(s.lastTrace, 'ignored:not-armed');
});
// ---- index の省略 ----
test('要求画面で index を省略した入力は、リストのクリック・完全一致のコンテナ名・描画成功・待機の後だけ Allow。それ以外は何も起きない', () => {
  const cases = {
    'source なし': { kind: 'select', index: undefined, name: undefined, container: 'LIST' },
    'source が list 以外': { kind: 'select', source: 'sys', index: undefined, name: undefined, container: 'LIST' },
    'コンテナ名なし': { kind: 'select', source: 'list', index: undefined, name: undefined, container: undefined },
    'コンテナ名が別': { kind: 'select', source: 'list', index: undefined, name: undefined, container: 'zz9' },
  };
  for (const [label, input] of Object.entries(cases)) {
    const s = new Sim().toRequest();
    const out = s.send({ type: 'input', input: { ...input, container: input.container === 'LIST' ? s.list() : input.container } }, 400);
    assert.deepEqual(out, [], label);
    assert.equal(s.phase, 'request', label);
    assert.equal(s.fx.some((f) => f.type === 'decide' || f.type === 'intent' || f.type === 'later'), false, label);
  }
  // すべて満たす入力だけが Allow（intent）になる。Deny にはならない。
  const ok = new Sim().toRequest();
  const out = ok.send({ type: 'input', input: { kind: 'select', source: 'list', index: undefined, name: undefined, container: ok.list() } }, 400);
  assert.deepEqual(out.map((f) => f.type), ['intent']);
  assert.equal(ok.fxOf('decide').length, 0);
  // 待機前・描画前は、条件を満たす形でも何も起きない
  const m = manual();
  m.render();
  assert.deepEqual(m.tap(0, 100), []);
  assert.deepEqual(manual().tap(0, 800), []);
});
test('確認画面でも index 省略（Confirm Allow）は、source・コンテナ名が揃わない限り何も起きない', () => {
  for (const input of [
    (s) => ({ kind: 'select', index: undefined, container: s.list() }),
    (s) => ({ kind: 'select', source: 'list', index: undefined, container: undefined }),
    (s) => ({ kind: 'select', source: 'list', index: undefined, container: 'zz9' }),
  ]) {
    const s = new Sim().toConfirm();
    assert.deepEqual(s.send({ type: 'input', input: input(s) }, 400), []);
    assert.equal(s.phase, 'confirm');
    assert.equal(s.fxOf('decide').length, 0);
  }
});
// ---- 古いイベント ----
test('古いイベント: 要求画面の Allow が確認画面で処理されても承認されない', () => {
  const s = new Sim().toRequest();
  const reqName = s.list();
  const [i] = s.select(0, undefined);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  s.t += 800;
  assert.deepEqual(s.select(0, undefined, 400, reqName), [], '前の画面のコンテナ名 → 無視');
  assert.equal(s.lastTrace, 'ignored:stale-container');
  assert.deepEqual(s.select(1, undefined, 400, reqName), [], 'Back も前の画面のコンテナ名なら無視');
  assert.equal(s.phase, 'confirm');
  assert.deepEqual(s.select(0, undefined, 400, undefined), [], 'コンテナ名なしの Confirm Allow は無視');
  assert.equal(s.phase, 'confirm');
  const fx = s.select(1, undefined, 400, undefined);
  assert.equal(s.phase, 'request', 'コンテナ名なしの Back は戻る（安全側）');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.fxOf('decide').length, 0);
});
test('古いイベント: 確認画面の Confirm Allow が、要求画面に戻った後に届いても承認されない', () => {
  const s = new Sim().toConfirm();
  const confirmName = s.list();
  s.select(1, undefined); // Back
  assert.equal(s.phase, 'request');
  for (const c of [confirmName, undefined]) {
    assert.deepEqual(s.select(0, undefined, 400, c), []);
    assert.equal(s.phase, 'request');
  }
  assert.equal(s.fxOf('decide').length, 0);
  // 現在の要求画面の正しい Allow は intent を送るだけで、決定は送らない
  assert.deepEqual(s.select(0, undefined, CONFIG.quietMs + 100, s.list()).map((f) => f.type), ['intent']);
  assert.equal(s.fxOf('decide').length, 0);
});
test('古いイベント: 要求 A の確認画面の Confirm Allow が、要求 B の確認画面に届いても承認されない', () => {
  const s = new Sim().toConfirm(A);
  const nameA = s.list();
  s.send({ type: 'poll_ok', view: view(B) }, 500); // A が閉じ、B が先頭に
  assert.equal(s.phase, 'notice');
  s.send({ type: 'tick' }, 3000);
  assert.equal(s.s.lock.id, B.id);
  const [i] = s.select(0, undefined);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: B.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  s.t += 800;
  assert.deepEqual(s.select(0, undefined, 400, nameA), []);
  assert.equal(s.lastTrace, 'ignored:stale-container');
  assert.deepEqual(s.select(0, undefined, 400, undefined), [], 'コンテナ名なしも不可');
  assert.equal(s.fxOf('decide').length, 0);
  const [d] = s.select(0, undefined, CONFIG.quietMs + 100);
  assert.equal(d.id, B.id, '現在の画面からの確定だけが、固定した要求 B に送られる');
});
test('1 回の押下でイベントが 2 回届いても（押下と離す）、2 段階を飛ばさない', () => {
  for (const gap of [0, 50, 299, 350, 699, 900]) {
    const s = new Sim().toRequest();
    const name = s.list();
    const [i] = s.select(0, undefined, 400, name);
    s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 20);
    s.select(0, undefined, Math.max(0, gap - 20), name); // 同じ押下の 2 回目（要求画面のコンテナ名）
    assert.equal(s.fxOf('decide').length, 0, `gap ${gap}`);
    assert.notEqual(s.phase, 'sending', `gap ${gap}`);
  }
});
test('1 回の押下の重複が確認画面のコンテナ名で届いても、描画から 700 ms 以内なら確定しない', () => {
  for (const gap of [0, 50, 299, 350, 600, 699]) {
    const s = new Sim().toRequest();
    const [i] = s.select(0, undefined, 400);
    s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
    assert.deepEqual(s.select(0, undefined, gap), [], `gap ${gap}`);
    assert.equal(s.fxOf('decide').length, 0, `gap ${gap}`);
  }
});
test('連打: 確認画面で Confirm Allow を連続で受けても、決定は 1 回だけ', () => {
  const s = new Sim().toConfirm();
  s.select(0, undefined);
  for (let k = 0; k < 10; k++) s.select(0, undefined, 150);
  assert.equal(s.fxOf('decide').length, 1);
});
test('連打: 保留中（ダブルタップ待ち）の連続入力は、保留を増やさず、決定も 1 回だけ', () => {
  const s = new Sim().toConfirm();
  s.autoGuard = false; // 確認画面まで進めてから、保留を自動で完了させない
  const laters = s.fxOf('later').length;
  const [later] = s.select(0, undefined);
  assert.equal(later.type, 'later');
  for (let k = 0; k < 5; k++) assert.deepEqual(s.select(0, undefined, 400), []);
  assert.equal(s.fxOf('later').length - laters, 1);
  assert.equal(s.fxOf('decide').length, 0);
  const [d] = s.send(later.event, 350);
  assert.equal(d.decision, 'allow');
  assert.equal(s.fxOf('decide').length, 1);
});
// ---- コンテナ名 ----
test('コンテナ名: 画面遷移ごとに一意で、同一アプリセッション内で再利用しない（16 文字以内）', () => {
  const s = new Sim(100000, { tag: 'k4f2a' });
  s.send({ type: 'pair_ok' });
  const seen = new Set();
  let prev = '';
  for (let k = 0; k < 400; k++) {
    s.send({ type: 'poll_ok', view: view(k % 2 ? A : B) }, 100);
    if (s.s.lock) {
      const [i] = s.select(0, undefined, 400) || [];
      if (i && i.type === 'intent') s.send({ type: 'intent_ok', epoch: i.epoch, id: s.s.lock.id, nonce: NONCE, expiresInMs: 15000 }, 10);
    }
    s.send({ type: 'tick' }, 4000);
    const n = listName(s.s);
    if (n !== prev) {
      assert.ok(!seen.has(n), `再利用: ${n}`);
      seen.add(n);
      prev = n;
    }
    assert.ok(n.length <= 16, n);
    assert.match(n, /^k4f2a\d+$/);
  }
  assert.ok(seen.size > 100);
});
test('セッションの接頭辞: 不正な値は既定値になる', () => {
  assert.equal(initialState('k9z').tag, 'k9z');
  for (const bad of ['', 'A', 'toolongtag1', 'a-b', undefined, 5]) assert.equal(initialState(bad).tag, 'ch', String(bad));
});
// ---- 実機ログの形式 ----
test('実機ログの形式（項目名なし、Allow は index 省略）を SDK の変換を通して再現し、Allow の 2 段階まで進む', () => {
  const s = new Sim(100000, { tag: 'ch' }).toRequest();
  const ev = (idx, c) => evenHubEventFromJson({ type: 'listEvent', jsonData: idx === undefined ? { containerName: c } : { containerName: c, currentSelectItemIndex: idx } });
  const press = (idx, dt = 400) => s.send({ type: 'input', input: classifyEvent(ev(idx, s.list()), T) }, dt);
  const [i] = press(undefined);
  assert.equal(i.type, 'intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  const [d] = press(undefined, 900);
  assert.deepEqual([d.type, d.decision, d.nonce], ['decide', 'allow', NONCE]);
  const r = new Sim().toRequest();
  const [n] = r.send({ type: 'input', input: classifyEvent(ev(1, r.list()), T) }, 400);
  assert.equal(n.decision, 'deny', 'Deny は index 1');
});
test('診断ログ: 入力ごとに判定結果を返す（認証情報を含まない）', () => {
  const s = new Sim().toConfirm();
  s.select(0, undefined, 400, 'chOLD');
  s.select(5, undefined, 400);
  s.select(0, undefined, 400);
  s.select(0, undefined, CONFIG.quietMs + 100);
  assert.deepEqual(s.traces.slice(-4), ['ignored:stale-container', 'ignored:ambiguous', 'ignored:not-quiet', 'guard:confirm']);
  const r = new Sim().toRequest();
  r.select(1, undefined);
  r.select(1, undefined, 10);
  r.send({ type: 'input', input: { kind: 'other' } }, 400);
  assert.deepEqual(r.traces, ['deny', 'ignored:too-soon', 'ignored:other']);
  for (const t of s.traces.concat(r.traces)) assert.match(t, /^[a-z:-]+$/);
});
// ---- ランダム入力（描画成功の通知が不規則な場合）----
function rng(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
test('ランダム: 描画成功・コンテナ名・index・保留・スマートフォン入力が不規則でも、Allow は条件をすべて満たしたときだけ', () => {
  let allows = 0;
  let phoneAllows = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const rand = rng(seed * 7919);
    const pick = (a) => a[Math.floor(rand() * a.length)];
    const s = new Sim(100000, { autoRender: false });
    s.send({ type: 'pair_ok' });
    const names = [];
    const nonces = new Set();
    let pending = null; // 直近の 'later' effect の event
    for (let step = 0; step < 150; step++) {
      const before = s.s;
      names.push(listName(before));
      const dt = pick([0, 10, 100, 350, 800, 800, 800, 800, 2000, 6000, 16000]);
      const cur = listName(before);
      const container = pick([cur, cur, cur, cur, undefined, pick(names), 'zz9']);
      const lockId = before.lock ? before.lock.id : A.id;
      const allowIdx = undefined; // Allow 系は先頭。ホストは index 0 を省略する
      const ev = pick([
        () => ({ type: 'poll_ok', view: view(pick([null, A, A, B])) }),
        () => ({ type: 'poll_ok', view: view(before.lock ? { ...before.lock } : A) }),
        () => ({ type: 'poll_fail', status: rand() < 0.03 ? 401 : 0 }),
        () => ({ type: 'tick' }),
        () => ({ type: 'suspend' }),
        () => ({ type: 'rendered', name: pick([cur, cur, cur, pick(names), undefined]) }),
        () => ({ type: 'rendered', name: cur }),
        () => ({ type: 'rendered', name: cur }),
        () => ({ type: 'input', input: { kind: 'select', source: pick(['list', 'list', 'list', undefined, 'sys']), index: pick([undefined, 0, 1, 2, 3, -1]), name: pick([undefined, undefined, 'Allow', 'Confirm Allow', 'Back', 'Deny']), container } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: allowIdx, name: undefined, container } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: allowIdx, name: undefined, container } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: allowIdx, name: undefined, container } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: allowIdx, name: undefined, container } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: allowIdx, name: undefined, container } }),
        () => ({ type: 'input', input: { kind: pick(['double', 'other']) } }),
        () => ({ type: 'input', input: { kind: 'phone', action: pick(['allow', 'confirm', 'allow', 'confirm', 'deny', 'defer', 'back', 'demo']), seq: pick([before.screenSeq, before.screenSeq, before.screenSeq, before.screenSeq - 1]) } }),
        () => (pending ? { ...pending } : { type: 'tick' }),
        () => (pending ? { ...pending } : { type: 'tick' }),
        () => (pending ? { ...pending } : { type: 'tick' }),
        () => ({ type: 'intent_ok', epoch: before.epoch, id: lockId, nonce: `${seed}${step}`.padStart(64, '0'), expiresInMs: 30000 }),
        () => ({ type: 'intent_ok', epoch: pick([before.epoch, before.epoch, before.epoch - 1]), id: pick([lockId, lockId, B.id]), nonce: `${seed}${step}`.padStart(64, '0'), expiresInMs: pick([30000, 30000, 15000, 3000]) }),
        () => ({ type: 'decide_ok', epoch: before.epoch }),
        () => ({ type: 'decide_fail', epoch: before.epoch, status: pick([0, 409]) }),
      ])();
      const r = reduce(before, ev, s.t + dt);
      s.t += dt;
      s.s = r.state;
      const now = s.t;
      const input = ev.type === 'input' ? ev.input : null;
      const phone = input && input.kind === 'phone';
      for (const f of r.effects) {
        if (f.type === 'later') {
          pending = f.event;
          // 保留は G2 のリストのクリックからだけ。条件はここですべて満たされている。
          assert.ok(input && input.kind === 'select' && input.source === 'list', `seed ${seed}: 保留は list のクリックだけ`);
          assert.equal(input.container, listName(before), `seed ${seed}: 保留はコンテナ名の一致が必須`);
          assert.ok(input.index === undefined || input.index === 0, `seed ${seed}: Allow 系は index 0`);
          assert.ok(input.name === undefined || input.name === (before.phase === 'confirm' ? 'Confirm Allow' : 'Allow'));
          assert.equal(before.renderedList, listName(before), `seed ${seed}: 保留は描画成功の後だけ`);
          assert.equal(before.guard, null);
          if (before.phase === 'request') assert.ok(now >= before.requestArmedAt && Number.isFinite(before.requestArmedAt), `seed ${seed}: 要求画面の待機`);
          else {
            assert.equal(before.phase, 'confirm');
            assert.ok(now >= before.confirm.armedAt && Number.isFinite(before.confirm.armedAt), `seed ${seed}: 確認画面の待機`);
            assert.ok(now < before.confirm.until);
          }
        }
        if (f.type === 'intent') {
          assert.equal(before.phase, 'request');
          assert.equal(f.id, before.lock.id);
          assert.ok(now < before.lock.expiresAt, 'intent only before the request expires (G2 and phone)');
          if (phone) {
            assert.equal(input.action, 'allow');
            assert.equal(input.seq, before.screenSeq, `seed ${seed}: phone は現在の画面世代だけ`);
            assert.equal(before.guard, null);
            assert.ok(now - before.shownAt >= 600, `seed ${seed}: phone の待機`);
          } else {
            assert.equal(ev.type, 'guard_done', `seed ${seed}: G2 の intent は保留の完了だけ`);
            assert.ok(before.guard && before.guard.action === 'intent' && before.guard.epoch === ev.epoch && before.guard.seq === before.screenSeq);
          }
        }
        if (f.type === 'decide' && f.decision === 'allow') {
          allows++;
          assert.equal(before.phase, 'confirm', `seed ${seed}`);
          assert.equal(f.nonce, before.confirm.nonce);
          assert.ok(!nonces.has(f.nonce), `seed ${seed}: 同じナンスで 2 回送らない`);
          nonces.add(f.nonce);
          assert.deepEqual([f.id, f.fp], [before.lock.id, before.lock.fp]);
          assert.ok(now < before.confirm.until, `seed ${seed}: 確認期限内だけ`);
          assert.ok(before.confirm.until <= before.intentSentAt + 30000 - 3000, `seed ${seed}: 確認期限はナンス期限（送信時刻基準）− 余裕を超えない`);
          assert.ok(now < before.lock.expiresAt, '期限内だけ');
          if (phone) {
            phoneAllows++;
            assert.equal(input.action, 'confirm');
            assert.equal(input.seq, before.screenSeq);
            assert.equal(before.guard, null);
            assert.ok(now - before.shownAt >= 700, `seed ${seed}: phone の確認待機`);
          } else {
            assert.equal(ev.type, 'guard_done', `seed ${seed}: G2 の確定は保留の完了だけ`);
            assert.ok(before.guard && before.guard.action === 'confirm' && before.guard.epoch === ev.epoch && before.guard.seq === before.screenSeq);
          }
        }
        if (f.type === 'decide' && f.decision === 'deny') assert.ok(!input || input.kind === 'phone' || input.index === 1 || input.name === 'Deny');
      }
      if (s.s.phase !== 'confirm') assert.equal(s.s.confirm, null);
      if (s.s.phase === 'unpaired' || s.s.phase === 'disconnected') assert.equal(s.s.lock, null);
      if (s.s.guard) assert.equal(s.s.guard.seq, s.s.screenSeq, '保留は画面が変わったら持ち越さない');
    }
  }
  assert.ok(allows >= 30, `ランダム列の中に正しい Allow が十分ある（テストが空振りしていない）: ${allows}`);
  assert.ok(phoneAllows >= 5, `phone の確定も観測する: ${phoneAllows}`);
  console.log(`# random allows observed: ${allows} (phone ${phoneAllows})`);
});
