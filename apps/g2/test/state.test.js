import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ITEMS, resolveIndex } from '../src/state.js';
import { CONFIG } from '../src/config.js';
import { render } from '../src/screens.js';
import { Sim, A, B, view } from './helpers.js';
const NONCE = 'n'.repeat(64);
test('要求が出ると画面に固定される。リストの先頭（初期選択）は Allow / Confirm Allow', () => {
  const s = new Sim().toRequest();
  assert.equal(s.phase, 'request');
  assert.deepEqual(s.s.lock.id, A.id);
  const spec = render(s.s, s.t);
  assert.deepEqual(spec.list.items, ['Allow', 'Deny']);
  assert.deepEqual(ITEMS.request, ['Allow', 'Deny']);
  assert.deepEqual(ITEMS.requestCloud, ['Allow', 'Deny', 'Use PC']);
  assert.deepEqual(ITEMS.confirm, ['Confirm Allow', 'Back']);
  assert.match(spec.text, /read_file/);
  assert.match(spec.text, /probe-target\.txt/);
  assert.match(spec.text, /ID aaaa/);
  assert.match(spec.text, /Waited \d+s \/ left \d+s \/ ID aaaa/);
});
test('要求なしなら待機画面。件数を表示する', () => {
  const s = new Sim();
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(null) });
  assert.equal(s.phase, 'idle');
  assert.match(render(s.s, s.t).text, /Pending: 0/);
});
test('Deny: 選択 1 回で lock の ID・fp を送る。結果は「受付済み」から「Hook 取得済み」へ。Kiro の成功は表示しない', () => {
  const s = new Sim().toRequest();
  const [fx] = s.select(1, 'Deny');
  assert.deepEqual({ type: fx.type, id: fx.id, fp: fx.fp, decision: fx.decision }, { type: 'decide', id: A.id, fp: A.fp, decision: 'deny' });
  assert.equal(s.phase, 'sending');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  assert.equal(s.phase, 'result');
  assert.match(render(s.s, s.t).text, /Deny recorded by the relay/);
  assert.match(render(s.s, s.t).text, /Waiting for your PC/);
  s.send({ type: 'poll_ok', view: view(null, { last: { id: A.id, decision: 'deny', status: 'consumed' } }) }, 1000);
  const text = render(s.s, s.t).text;
  assert.match(text, /Deny received by your PC/);
  assert.match(text, /Check Kiro for the result/);
  assert.doesNotMatch(text, /success|approved by Kiro|completed/i);
});
test('結果の表示: 期限切れ・状態不明でも成功を主張しない', () => {
  const s = new Sim().toRequest();
  const [fx] = s.select(1, 'Deny');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  s.send({ type: 'poll_ok', view: view(null, { last: { id: A.id, decision: 'deny', status: 'expired' } }) }, 500);
  assert.match(render(s.s, s.t).text, /Closed on your PC first/);
  s.send({ type: 'poll_ok', view: view(null, { last: { id: A.id, decision: 'deny', status: 'unknown' } }) }, 500);
  assert.match(render(s.s, s.t).text, /Status unknown/);
});
test('Allow は 2 段階: 選択 → intent → 確認画面 → 確定', () => {
  const s = new Sim().toRequest();
  const [i] = s.select(0, 'Allow');
  assert.equal(i.type, 'intent');
  assert.deepEqual([i.id, i.fp], [A.id, A.fp]);
  assert.equal(s.phase, 'intent');
  assert.equal(s.fxOf('decide').length, 0, 'intent だけでは決定を送らない');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 100);
  assert.equal(s.phase, 'confirm');
  const spec = render(s.s, s.t);
  assert.deepEqual(spec.list.items, ['Confirm Allow', 'Back']);
  assert.match(spec.text, /Confirm ALLOW\?/);
  s.t += 800;
  const [d] = s.select(0, 'Confirm Allow');
  assert.deepEqual({ type: d.type, id: d.id, fp: d.fp, decision: d.decision, nonce: d.nonce }, { type: 'decide', id: A.id, fp: A.fp, decision: 'allow', nonce: NONCE });
  assert.equal(s.phase, 'sending');
  s.send({ type: 'decide_ok', epoch: d.epoch });
  assert.match(render(s.s, s.t).text, /Allow recorded by the relay/);
});
test('確認画面: 入場直後の入力・重複イベントでは確定されない', () => {
  const s = new Sim().toRequest();
  const [i] = s.select(0, 'Allow'); // t = 100400
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 100); // 100500, armedAt = 101200
  s.select(0, 'Confirm Allow', 100); // armed 前
  s.select(0, 'Confirm Allow', 400); // armed 前（描画から 500 ms < confirmArmMs）
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.phase, 'confirm');
  s.select(0, 'Confirm Allow', 800);
  assert.equal(s.fxOf('decide').length, 1);
});
test('確認画面: 戻る・ダブルタップで確認状態を破棄し、ナンスを取り消す', () => {
  const s = new Sim().toConfirm();
  const fx = s.select(1, 'Back');
  assert.equal(s.phase, 'request');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.s.confirm, null);
  const s2 = new Sim().toConfirm();
  const fx2 = s2.send({ type: 'input', input: { kind: 'double' } }, 400);
  assert.equal(s2.phase, 'request');
  assert.deepEqual(fx2, [{ type: 'cancel', id: A.id }]);
  assert.equal(s2.fxOf('decide').length, 0);
});
test('index 欠落（先頭 = Allow）は、リストのクリック + コンテナ名の完全一致 + 描画確認 + 待機明けの場合だけ Allow。それ以外は何も起こさない', () => {
  const s = new Sim().toRequest();
  const [fx] = s.select(undefined, undefined);
  assert.equal(fx.type, 'intent', '条件がそろえば先頭 = Allow（intent まで）');
  assert.equal(s.fxOf('decide').length, 0);
  const c = new Sim().toConfirm();
  const [d] = c.select(undefined, undefined);
  assert.equal(d.decision, 'allow', '確認画面でも条件がそろえば先頭 = Confirm Allow');
  // 条件を欠く場合: コンテナ名なし・不一致、source が list でない
  for (const mk of [() => new Sim().toRequest(), () => new Sim().toConfirm()]) {
    const x = mk();
    const name = x.list();
    const base = x.fxOf('intent').length + x.fxOf('decide').length; // toConfirm が送った intent を除く
    for (const input of [
      { kind: 'select', source: 'list', index: undefined, container: undefined },
      { kind: 'select', source: 'list', index: undefined, container: `${name}x` },
      { kind: 'select', index: undefined, container: name },
      { kind: 'select', source: 'sys', index: undefined, container: name },
      { kind: 'select', source: 'list', index: 0, container: undefined },
      { kind: 'select', index: 0, container: name },
    ]) {
      assert.deepEqual(x.send({ type: 'input', input }, 400), [], JSON.stringify(input));
    }
    assert.equal(x.fxOf('intent').length + x.fxOf('decide').length, base, '条件を欠く入力では intent / decide を送らない');
    assert.ok(x.phase === 'request' || x.phase === 'confirm');
  }
});
test('index による判定（実機の形式: 項目名なし、Allow は index 省略、コンテナ名あり）', () => {
  const s = new Sim().toRequest();
  const [i] = s.tap(0);
  assert.equal(i.type, 'intent', '要求画面の index 0（省略）= Allow（確認画面へ）');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 50);
  s.t += 800;
  const [d] = s.tap(0);
  assert.deepEqual([d.type, d.decision, d.id, d.fp, d.nonce], ['decide', 'allow', A.id, A.fp, NONCE], '確認画面の index 0（省略）= Confirm Allow');
  const r = new Sim().toRequest();
  const [n] = r.tap(1);
  assert.equal(n.decision, 'deny', '要求画面の index 1 = Deny');
  const b = new Sim().toConfirm();
  b.tap(1);
  assert.equal(b.phase, 'request', '確認画面の index 1 = Back');
  assert.equal(b.fxOf('decide').length, 0);
});
test('resolveIndex: index の範囲・型、項目名の検証、Allow 系は source: list + コンテナ名の完全一致が必須', () => {
  const R = ITEMS.request;
  const RC = ITEMS.requestCloud;
  const C = ITEMS.confirm;
  const cur = 'k1ab5';
  const t = (items, input) => resolveIndex(items, { source: 'list', container: cur, ...input }, cur);
  assert.equal(t(R, {}), 0, '省略 = 先頭 = Allow');
  assert.equal(t(R, { index: 0 }), 0);
  assert.equal(t(R, { index: 1 }), 1);
  assert.equal(t(R, { index: 2 }), null, '範囲外');
  assert.equal(t(R, { index: -1 }), null);
  for (const bad of [null, '1', 1.5, NaN, Infinity, {}, [1], true]) assert.equal(t(R, { index: bad }), null, String(bad));
  assert.equal(t(RC, {}), 0);
  assert.equal(t(RC, { index: 1 }), 1);
  assert.equal(t(RC, { index: 2 }), 2, 'クラウド: index 2 = Use PC');
  assert.equal(t(RC, { index: 3 }), null);
  assert.equal(t(C, {}), 0);
  assert.equal(t(C, { index: 1 }), 1, '確認画面の index 1 = Back');
  assert.equal(t(C, { index: 2 }), null, 'Cancel は Back に統合済み');
  // 項目名が返る場合は一致が必須（index が正しくても）
  assert.equal(t(R, { index: 0, name: 'Allow' }), 0);
  assert.equal(t(R, { index: 0, name: 'Deny' }), null);
  assert.equal(t(R, { index: 1, name: 'Deny' }), 1);
  assert.equal(t(R, { index: 1, name: 'Allow' }), null);
  assert.equal(t(RC, { index: 2, name: 'Use PC' }), 2);
  assert.equal(t(RC, { index: 2, name: 'Allow' }), null);
  assert.equal(t(C, { index: 0, name: 'Confirm Allow' }), 0);
  assert.equal(t(C, { index: 0, name: 'Back' }), null);
  assert.equal(t(C, { index: 0, name: 'Cancel' }), null);
  assert.equal(t(C, { index: 1, name: 'Back' }), 1);
  assert.equal(t(C, { index: 1, name: 'Confirm Allow' }), null);
  for (const bad of ['', 'allow', 'Allow ', 5, null]) assert.equal(t(R, { index: 0, name: bad }), null, String(bad));
  // Allow 系はコンテナ名の完全一致が必須
  for (const container of [undefined, '', 'k1ab', 'k1ab55', 'K1AB5', ' k1ab5', null]) {
    for (const index of [undefined, 0]) {
      assert.equal(resolveIndex(R, { source: 'list', index, container }, cur), null, `request container=${container}`);
      assert.equal(resolveIndex(RC, { source: 'list', index, container }, cur), null, `cloud container=${container}`);
      assert.equal(resolveIndex(C, { source: 'list', index, container }, cur), null, `confirm container=${container}`);
    }
  }
  // Allow 系は source が 'list' であることが必須
  for (const source of [undefined, 'sys', 'LIST', 'phone', null]) {
    assert.equal(resolveIndex(R, { source, index: undefined, container: cur }, cur), null, `request source=${source}`);
    assert.equal(resolveIndex(C, { source, index: undefined, container: cur }, cur), null, `confirm source=${source}`);
  }
  assert.equal(resolveIndex(R, { source: 'list', index: 0, container: cur }, undefined), null, '現在の名前が無ければ不可');
  assert.equal(resolveIndex(R, { source: 'list', index: 0, container: '' }, ''), null, '空の名前は不可');
  // Deny / Use PC / Back はコンテナ名・source なしでも解決する（ただし古い画面のコンテナ名は reducer 側で拒否する）
  assert.equal(resolveIndex(R, { index: 1 }, cur), 1);
  assert.equal(resolveIndex(RC, { index: 1 }, cur), 1);
  assert.equal(resolveIndex(RC, { index: 2 }, cur), 2);
  assert.equal(resolveIndex(C, { index: 1 }, cur), 1);
});
test('Allow 系: コンテナ名の欠落は無視、Deny / Back はコンテナ名なしでも受け付ける', () => {
  const s = new Sim().toRequest();
  assert.deepEqual(s.select(0, undefined, 400, undefined), []);
  assert.equal(s.lastTrace, 'ignored:ambiguous');
  assert.deepEqual(s.select(undefined, undefined, 400, undefined), [], 'index 省略 + コンテナ名なしも Allow にならない');
  assert.equal(s.phase, 'request');
  const [d] = s.select(1, undefined, 400, undefined);
  assert.equal(d.decision, 'deny');
  const c = new Sim().toConfirm();
  assert.deepEqual(c.select(0, undefined, 400, undefined), []);
  assert.deepEqual(c.select(undefined, undefined, 400, undefined), []);
  assert.equal(c.phase, 'confirm');
  c.select(1, undefined, 400, undefined);
  assert.equal(c.phase, 'request', 'Back はコンテナ名なしでも可');
  assert.equal(c.fxOf('decide').length, 0);
});
test('曖昧な入力は Allow にならない（index × 項目名 × コンテナ名の全組み合わせ）', () => {
  const indexes = [undefined, null, -1, 0, 1, 2, 3, '1', '2', 1.5, NaN, Infinity, {}, [1]];
  const names = [undefined, null, '', 'allow', 'ALLOW', 'Allow ', ' Allow', 'Allow\n', 'Deny', 'Back', 'Cancel', 'Confirm Allow', 'confirm allow', 'Allow...', 5, {}];
  for (const index of indexes) {
    for (const name of names) {
      for (const cmode of ['current', 'missing', 'other']) {
        const r = new Sim().toRequest();
        const rc = cmode === 'current' ? r.list() : cmode === 'other' ? r.list() + 'x' : undefined;
        const fx = r.select(index, name, 400, rc);
        const wantsIntent = (index === 0 || index === undefined) && (name === undefined || name === 'Allow') && cmode === 'current';
        const label = `idx=${String(index)} name=${String(name)} c=${cmode}`;
        assert.equal(fx.some((f) => f.type === 'intent'), wantsIntent, `request ${label}`);
        assert.ok(!fx.some((f) => f.type === 'decide' && f.decision === 'allow'), 'request 画面から直接 Allow は送らない');
        const c = new Sim().toConfirm();
        const cc = cmode === 'current' ? c.list() : cmode === 'other' ? c.list() + 'x' : undefined;
        const fc = c.select(index, name, 800, cc);
        const wantsAllow = (index === 0 || index === undefined) && (name === undefined || name === 'Confirm Allow') && cmode === 'current';
        assert.equal(fc.some((f) => f.type === 'decide' && f.decision === 'allow'), wantsAllow, `confirm ${label}`);
      }
    }
  }
});
test('Allow 以外の入力種別（クリック以外・other）では request 画面から進まない（ダブルタップは終了確認だけ）', () => {
  const s = new Sim().toRequest();
  for (const kind of ['other', 'stop', 'bogus']) assert.deepEqual(s.send({ type: 'input', input: { kind } }, 400), []);
  assert.deepEqual(s.send({ type: 'input', input: undefined }, 400), []);
  assert.equal(s.phase, 'request');
});
test('古い画面（別のリスト）からの入力は無視する', () => {
  const s = new Sim().toRequest();
  assert.deepEqual(s.select(1, 'Deny', 400, 'ch999'), []);
  assert.equal(s.phase, 'request');
  const c = new Sim().toConfirm();
  assert.deepEqual(c.select(0, 'Confirm Allow', 400, 'ch1'), [], '前の画面（request）のリストからの入力');
  assert.equal(c.phase, 'confirm');
});
test('連続入力: 300 ms 以内は無視。送信中・結果表示中の入力は無視', () => {
  const s = new Sim().toRequest();
  s.select(1, 'Deny');
  const dup = s.select(1, 'Deny', 50);
  assert.deepEqual(dup, []);
  assert.equal(s.fxOf('decide').length, 1);
  assert.equal(s.phase, 'sending');
  assert.deepEqual(s.select(0, 'Allow', 1000), []);
  const t = new Sim().toRequest();
  t.select(0, 'Allow');
  assert.deepEqual(t.select(0, 'Allow', 1000), [], 'intent 待ちの間は何も送らない');
  assert.equal(t.fxOf('intent').length, 1);
});
test('競合: 確認中に対象の要求が入れ替わると、確認状態を破棄して通知へ。新しい要求は初期状態から', () => {
  const s = new Sim().toConfirm(A, NONCE);
  const fx = s.send({ type: 'poll_ok', view: view(B) }, 500);
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.phase, 'notice');
  assert.equal(s.s.confirm, null);
  assert.equal(s.s.lock, null);
  assert.deepEqual(s.select(0, 'Confirm Allow', 1000), [], '通知中の入力は何も起こさない');
  s.send({ type: 'tick' }, 3000);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.lock.id, B.id);
  assert.equal(s.s.confirm, null);
  assert.equal(s.fxOf('decide').length, 0);
});
test('競合: 入力が先に処理された場合、決定は表示時に固定した要求（A）に対してだけ送られる', () => {
  const s = new Sim().toRequest(A);
  const fx = s.select(1, 'Deny');
  s.send({ type: 'poll_ok', view: view(B) }, 10);
  assert.equal(fx[0].id, A.id);
  assert.equal(s.fxOf('decide').every((f) => f.id === A.id), true);
  assert.equal(s.phase, 'sending');
});
test('競合: 一覧の更新が先に処理された場合、古い画面の入力は別の要求を処理しない', () => {
  const s = new Sim().toRequest(A);
  s.send({ type: 'poll_ok', view: view(B) }, 100);
  assert.equal(s.phase, 'notice');
  assert.deepEqual(s.select(1, 'Deny', 400), []);
  assert.deepEqual(s.select(0, 'Allow', 400), []);
  assert.equal(s.fxOf('decide').length + s.fxOf('intent').length, 0);
});
test('一覧の更新で残り時間は更新されるが、固定した ID は変わらない', () => {
  const s = new Sim().toRequest(A);
  s.send({ type: 'poll_ok', view: view(A, { current: { id: A.id, fp: A.fp, tool_name: 'read_file', target: A.target, waited_ms: 9000, remaining_ms: 111000 } }) }, 2000);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.lock.id, A.id);
});
test('古い intent 応答は反映されず、取り消される（ナンスが復活しない）', () => {
  const s = new Sim().toRequest();
  const [i] = s.select(0, 'Allow');
  s.send({ type: 'tick' }, 5000); // intent の応答待ち超過 → request へ戻る
  assert.equal(s.phase, 'request');
  const fx = s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 10);
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.confirm, null);
});
test('別の要求に向けた intent 応答は取り消す', () => {
  const s = new Sim().toRequest(A);
  const [i] = s.select(0, 'Allow');
  const fx = s.send({ type: 'intent_ok', epoch: i.epoch, id: B.id, nonce: NONCE, expiresInMs: 15000 }, 10);
  assert.deepEqual(fx, [{ type: 'cancel', id: B.id }]);
  assert.equal(s.phase, 'intent');
});
test('古い decide 応答は無視する', () => {
  const s = new Sim().toRequest();
  const [fx] = s.select(1, 'Deny');
  s.send({ type: 'decide_ok', epoch: fx.epoch - 1 });
  assert.equal(s.phase, 'sending');
  s.send({ type: 'decide_fail', epoch: fx.epoch + 5, status: 409 });
  assert.equal(s.phase, 'sending');
});
test('intent の失敗: 状態が変わった系は通知へ、通信系は request へ戻る。Allow にはならない', () => {
  for (const status of [404, 409, 410, 422]) {
    const s = new Sim().toRequest();
    const [i] = s.select(0, 'Allow');
    s.send({ type: 'intent_fail', epoch: i.epoch, status }, 10);
    assert.equal(s.phase, 'notice', String(status));
  }
  for (const status of [0, 500, 403]) {
    const s = new Sim().toRequest();
    const [i] = s.select(0, 'Allow');
    s.send({ type: 'intent_fail', epoch: i.epoch, status }, 10);
    assert.equal(s.phase, 'request', String(status));
    assert.equal(s.fxOf('decide').length, 0);
  }
});
test('期限切れ: request / confirm のどちらでも通知へ。自動承認しない。ナンスは取り消す', () => {
  const s = new Sim().toRequest(A);
  s.send({ type: 'tick' }, 116000);
  assert.equal(s.phase, 'request');
  s.send({ type: 'tick' }, 2000);
  assert.equal(s.phase, 'notice');
  assert.match(render(s.s, s.t).text, /No automatic approval/);
  assert.equal(s.fx.filter((f) => f.type === 'decide').length, 0);
  const c = new Sim();
  c.send({ type: 'pair_ok' });
  c.send({ type: 'poll_ok', view: view(A, { current: { id: A.id, fp: A.fp, tool_name: 'read_file', target: A.target, waited_ms: 100000, remaining_ms: 8000 } }) });
  const [i] = c.select(0, 'Allow');
  c.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 8000 }, 50);
  assert.equal(c.phase, 'confirm');
  const fx = c.send({ type: 'tick' }, 8000);
  assert.equal(c.phase, 'notice');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(c.fxOf('decide').length, 0);
});
test('確認期限（ナンス期限 − 安全余裕）を過ぎると request へ戻る（理由を表示）', () => {
  const s = new Sim().toConfirm();
  const fx = s.send({ type: 'tick' }, 15000);
  assert.equal(s.phase, 'request');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.match(render(s.s, s.t).text, /Confirm expired\. Nothing approved\./);
  assert.deepEqual(s.select(0, 'Confirm Allow', 400), [], 'request 画面で確認用の項目は効かない');
});
test('画面の非表示（suspend）で確認状態を持ち越さない', () => {
  const s = new Sim().toConfirm();
  const fx = s.send({ type: 'suspend' });
  assert.equal(s.phase, 'request');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
});
test('通信切断: 連続失敗で切断画面へ。確認状態は破棄。復帰しても確認は復元されない', () => {
  const s = new Sim().toConfirm();
  s.send({ type: 'poll_fail', status: 0 });
  assert.equal(s.phase, 'confirm', '1 回の失敗では切断としない');
  const fx = s.send({ type: 'poll_fail', status: 0 }, 2000);
  assert.equal(s.phase, 'disconnected');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.s.confirm, null);
  assert.match(render(s.s, s.t).text, /No automatic approval/);
  assert.equal(render(s.s, s.t).list, null, '切断中は選択肢を出さない');
  assert.deepEqual(s.select(0, 'Confirm Allow', 400), []);
  s.send({ type: 'poll_ok', view: view(A) }, 2000);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.confirm, null);
  assert.equal(s.fxOf('decide').length, 0);
});
test('通信切断中に届いた決定応答は反映しない。復帰後は結果を状態から表示する', () => {
  const s = new Sim().toRequest();
  const [fx] = s.select(1, 'Deny');
  s.send({ type: 'poll_fail', status: 0 }, 1000);
  s.send({ type: 'poll_fail', status: 0 }, 1000);
  assert.equal(s.phase, 'disconnected');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  assert.equal(s.phase, 'disconnected');
  s.send({ type: 'poll_ok', view: view(null, { last: { id: A.id, decision: 'deny', status: 'denied' } }) }, 1000);
  assert.equal(s.phase, 'result');
  assert.match(render(s.s, s.t).text, /recorded by the relay/);
});
test('401（セッション失効）は未ペアリング画面へ。通信失敗とは区別する', () => {
  const s = new Sim().toConfirm();
  const fx = s.send({ type: 'poll_fail', status: 401 });
  assert.equal(s.phase, 'unpaired');
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }, { type: 'clear_session' }]); // 保存済みセッションも破棄する
  assert.match(render(s.s, s.t).text, /Session expired/);
});
test('決定の失敗: 成功を表示しない', () => {
  const cases = { 409: /Already decided elsewhere/, 410: /expired/, 403: /not accepted/, 422: /Request changed/, 0: /not known yet/, 500: /Error 500/ };
  for (const [status, re] of Object.entries(cases)) {
    const s = new Sim().toRequest();
    const [fx] = s.select(1, 'Deny');
    s.send({ type: 'decide_fail', epoch: fx.epoch, status: Number(status) }, 100);
    assert.equal(s.phase, 'result');
    const text = render(s.s, s.t).text;
    assert.match(text, re, status);
    assert.doesNotMatch(text, /recorded by the relay|received by your PC/, status);
  }
});
test('ダブルタップ: 待機・要求・結果・通知・切断では終了確認へ（ルートページの規則）', () => {
  const idle = new Sim();
  idle.send({ type: 'pair_ok' });
  idle.send({ type: 'poll_ok', view: view(null) });
  assert.deepEqual(idle.send({ type: 'input', input: { kind: 'double' } }, 400), [{ type: 'exit' }]);
  // request もルートページ: システムの終了確認を出す（承認・決定は送らない）。確認画面だけは「戻る」のまま。
  const req = new Sim().toRequest();
  assert.deepEqual(req.send({ type: 'input', input: { kind: 'double' } }, 400), [{ type: 'exit' }]);
  assert.equal(req.phase, 'request');
});
test('結果表示後は次の要求へ。最終状態を確認したら表示を短縮する', () => {
  const s = new Sim().toRequest(A);
  const [fx] = s.select(1, 'Deny');
  s.send({ type: 'decide_ok', epoch: fx.epoch });
  s.send({ type: 'poll_ok', view: view(B, { pending_count: 1, last: { id: A.id, decision: 'deny', status: 'consumed' } }) }, 500);
  assert.equal(s.phase, 'result');
  s.send({ type: 'tick' }, 2600);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.lock.id, B.id);
  assert.equal(s.s.sent, null);
});
// ---- ランダム入力による不変条件の確認 ----
function rng(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
test('ランダムな入力列でも不変条件が守られる（Allow はナンス確認を経た 1 回だけ、固定した要求に対してだけ）', () => {
  const used = new Set();
  for (let seed = 1; seed <= 400; seed++) {
    const rand = rng(seed);
    const pick = (a) => a[Math.floor(rand() * a.length)];
    const s = new Sim();
    s.send({ type: 'pair_ok' });
    let intentSeq = 0;
    for (let step = 0; step < 60; step++) {
      const before = s.s;
      const dt = pick([0, 10, 100, 350, 900, 2000, 6000, 16000, 60000]);
      const container = rand() < 0.1 ? 'chX' : `ch${s.s.screenSeq}`;
      const ev = pick([
        () => ({ type: 'poll_ok', view: view(pick([null, A, B])) }),
        () => ({ type: 'poll_fail', status: pick([0, 0, 500, 401]) }),
        () => ({ type: 'tick' }),
        () => ({ type: 'suspend' }),
        () => ({ type: 'input', input: { kind: 'select', index: pick([undefined, 0, 1, 2, 3]), name: pick([undefined, 'Deny', 'Allow', 'Back', 'Cancel', 'Confirm Allow', 'x']), container } }),
        () => ({ type: 'input', input: { kind: pick(['double', 'other', 'stop']) } }),
        () => ({ type: 'intent_ok', epoch: pick([before.epoch, before.epoch - 1, before.epoch + 1]), id: pick([A.id, B.id]), nonce: `${++intentSeq}`.padStart(64, '0'), expiresInMs: pick([15000, 0, 4000]) }),
        () => ({ type: 'intent_fail', epoch: before.epoch, status: pick([0, 409, 500]) }),
        () => ({ type: 'decide_ok', epoch: pick([before.epoch, before.epoch - 1]) }),
        () => ({ type: 'decide_fail', epoch: before.epoch, status: pick([0, 409, 403]) }),
      ])();
      const fx = s.send(ev, dt);
      for (const f of fx) {
        if (f.type === 'decide' && f.decision === 'allow') {
          assert.equal(before.phase, 'confirm', `seed ${seed}: allow は確認画面からのみ`);
          assert.equal(ev.type, 'input');
          assert.equal(f.nonce, before.confirm.nonce);
          assert.equal(f.id, before.lock.id);
          assert.equal(f.fp, before.lock.fp);
          assert.ok(!used.has(f.nonce + seed), 'ナンスの再利用なし');
          used.add(f.nonce + seed);
          assert.equal(s.s.phase, 'sending');
          assert.ok(s.t >= before.confirm.armedAt, '確認画面の受付開始前には確定しない');
        }
        if (f.type === 'decide' || f.type === 'intent') {
          assert.ok([A.id, B.id].includes(f.id));
          assert.equal(f.id, before.lock.id, `seed ${seed}: 送信は固定した要求に対してだけ`);
        }
      }
      if (s.s.phase !== 'confirm') assert.equal(s.s.confirm, null, `seed ${seed}: confirm 以外で確認状態を持たない`);
      if (s.s.phase === 'disconnected' || s.s.phase === 'unpaired') assert.equal(s.s.lock, null);
    }
  }
});
// ---- Allow 系の追加保護: source / ダブルタップ保留 / 待機時間 ----
const dbl = { type: 'input', input: { kind: 'double' } };
test('source が list でない選択（index 省略・コンテナ名一致でも）は intent / decide を生まない', () => {
  const r = new Sim().toRequest();
  const name = r.list();
  for (const source of [undefined, 'sys', 'phone', null, 'LIST']) {
    for (const index of [undefined, 0]) {
      assert.deepEqual(r.send({ type: 'input', input: { kind: 'select', source, index, container: name } }, 400), [], `request source=${source} index=${index}`);
      assert.equal(r.lastTrace, 'ignored:ambiguous');
    }
  }
  assert.equal(r.fxOf('intent').length, 0);
  const c = new Sim().toConfirm();
  for (const source of [undefined, 'sys', 'phone', null]) {
    assert.deepEqual(c.send({ type: 'input', input: { kind: 'select', source, index: undefined, container: c.list() } }, 800), [], `confirm source=${source}`);
  }
  assert.equal(c.fxOf('decide').length, 0);
  assert.equal(c.phase, 'confirm');
});
test('ダブルタップ保留: Allow の選択は保留（later）だけを出す。保留中のダブルタップは終了確認で、後の guard_done は何もしない', () => {
  const s = new Sim(100000, { autoGuard: false }).toRequest();
  const fx = s.select(0, 'Allow');
  assert.deepEqual(fx, [{ type: 'later', ms: CONFIG.doubleGuardMs, event: { type: 'guard_done', epoch: s.s.epoch } }]);
  assert.equal(s.lastTrace, 'guard:intent');
  assert.equal(s.phase, 'request');
  assert.equal(s.fxOf('intent').length, 0);
  assert.deepEqual(s.select(1, 'Deny', 400), [], '保留中の他の入力は無視');
  assert.equal(s.lastTrace, 'ignored:guard-pending');
  assert.equal(s.fxOf('decide').length, 0);
  assert.deepEqual(s.send(dbl, 50), [{ type: 'exit' }], '保留中のダブルタップ（dedupe 内でも）は終了確認');
  assert.equal(s.s.guard, null);
  assert.deepEqual(s.send(fx[0].event, CONFIG.doubleGuardMs), []);
  assert.equal(s.lastTrace, 'guard:stale');
  assert.equal(s.fxOf('intent').length, 0);
  assert.equal(s.phase, 'request');
});
test('ダブルタップ保留（確認画面）: Confirm Allow の後のダブルタップは戻る（ナンス取消）。確定は送らない', () => {
  const s = new Sim().toConfirm();
  s.autoGuard = false;
  const fx = s.select(0, 'Confirm Allow');
  assert.deepEqual(fx.map((f) => f.type), ['later']);
  assert.equal(fx[0].ms, CONFIG.doubleGuardMs);
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.phase, 'confirm');
  const back = s.send(dbl, 100);
  assert.deepEqual(back, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.confirm, null);
  assert.deepEqual(s.send(fx[0].event, CONFIG.doubleGuardMs), []);
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.phase, 'request');
});
test('古い guard_done（epoch 不一致・画面遷移後・suspend 後）は何もしない', () => {
  // epoch 不一致: 保留は残るが実行しない。正しい epoch でだけ実行する
  const a = new Sim(100000, { autoGuard: false }).toRequest();
  const [later] = a.select(0, 'Allow');
  assert.deepEqual(a.send({ type: 'guard_done', epoch: later.event.epoch + 1 }, CONFIG.doubleGuardMs), []);
  assert.equal(a.lastTrace, 'guard:stale');
  assert.equal(a.fxOf('intent').length, 0);
  assert.equal(a.send(later.event, 0)[0].type, 'intent');
  // 保留なしの guard_done
  const n = new Sim().toRequest();
  assert.deepEqual(n.send({ type: 'guard_done', epoch: n.s.epoch }), []);
  assert.equal(n.fxOf('intent').length, 0);
  // 画面遷移（別の要求に入れ替わった）後
  const b = new Sim(100000, { autoGuard: false }).toRequest(A);
  const [l2] = b.select(0, 'Allow');
  b.send({ type: 'poll_ok', view: view(B) }, 100);
  assert.equal(b.phase, 'notice');
  assert.equal(b.s.guard, null);
  assert.deepEqual(b.send(l2.event, CONFIG.doubleGuardMs), []);
  assert.equal(b.fxOf('intent').length, 0);
  // suspend 後（要求画面）
  const c = new Sim(100000, { autoGuard: false }).toRequest();
  const [l3] = c.select(0, 'Allow');
  c.send({ type: 'suspend' }, 100);
  assert.equal(c.s.guard, null);
  assert.deepEqual(c.send(l3.event, CONFIG.doubleGuardMs), []);
  assert.equal(c.fxOf('intent').length, 0);
  // 確認画面: 保留中に確認画面から戻された後・suspend 後
  const d = new Sim().toConfirm();
  d.autoGuard = false;
  const [l4] = d.select(0, 'Confirm Allow');
  d.send({ type: 'suspend' }, 100);
  assert.equal(d.phase, 'request');
  assert.deepEqual(d.send(l4.event, CONFIG.doubleGuardMs), []);
  assert.equal(d.fxOf('decide').length, 0);
});
test('要求画面の Allow は描画成功から requestArmMs 経過するまで受け付けない（境界を含む）', () => {
  const A_MS = CONFIG.requestArmMs;
  for (const [off, ok] of [[-1, false], [0, true], [1, true]]) {
    const s = new Sim(100000, { autoRender: false });
    s.send({ type: 'pair_ok' });
    s.send({ type: 'poll_ok', view: view(A) });
    assert.deepEqual(s.select(0, 'Allow', 400), [], '描画成功前');
    assert.equal(s.lastTrace, 'ignored:not-rendered');
    s.render(undefined, 400);
    const fx = s.select(0, 'Allow', A_MS + off);
    assert.equal(fx.some((f) => f.type === 'intent'), ok, `off=${off}`);
    if (!ok) {
      assert.deepEqual(fx, []);
      assert.equal(s.lastTrace, 'ignored:not-armed');
      assert.equal(s.phase, 'request');
      assert.equal(s.select(0, 'Allow', CONFIG.quietMs + 100)[0].type, 'intent', '待機明け（直前の入力から quietMs 後）は受け付ける');
    }
  }
});
test('3 連打のあと、確認画面の描画から confirmArmMs 未満の入力は、どれも確定にならない', () => {
  const s = new Sim(100000, { autoGuard: false }).toRequest();
  const [later] = s.select(0, 'Allow', 400);
  s.select(0, 'Allow', 100);
  assert.equal(s.lastTrace, 'ignored:too-soon');
  s.select(0, 'Allow', 100);
  assert.equal(s.lastTrace, 'ignored:too-soon');
  assert.equal(s.fxOf('intent').length, 0, '保留中に intent は出ない');
  const [i] = s.send(later.event, 150);
  assert.equal(i.type, 'intent');
  assert.equal(s.fxOf('intent').length, 1);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 100);
  assert.equal(s.phase, 'confirm');
  const renderedAt = s.s.confirm.armedAt - CONFIG.confirmArmMs;
  assert.equal(renderedAt, s.t, '確認画面は intent_ok と同時に描画済み');
  for (const off of [0, 100, 200, 350, 500, 650, CONFIG.confirmArmMs - 1]) {
    const dt = Math.max(0, renderedAt + off - s.t);
    const fx = s.select(0, 'Confirm Allow', dt);
    assert.deepEqual(fx, [], `off=${off} ${s.lastTrace}`);
    assert.ok(['ignored:too-soon', 'ignored:not-armed'].includes(s.lastTrace), s.lastTrace);
  }
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.phase, 'confirm');
  // 連打の直後（直前の入力から quietMs 未満）は、待機明けでも確定に進まない
  assert.deepEqual(s.select(0, 'Confirm Allow', 400), []);
  assert.equal(s.lastTrace, 'ignored:not-quiet');
  // 入力を止めて quietMs 以上空けた単独のタップは、保留を経て確定できる
  const [g] = s.select(0, 'Confirm Allow', CONFIG.quietMs);
  assert.equal(g.type, 'later');
});
test('C18-x: continuous mashing (every 400 ms, longer than all waits) never approves; after it stops, a normal two-tap approval works', () => {
  // On the request screen the first tap of a mash is a single tap: at most one confirmation step, never an approval.
  const r = new Sim().toRequest();
  for (let k = 0; k < 20; k++) r.select(0, undefined, 400);
  assert.ok(r.fxOf('intent').length <= 1, 'at most the first tap opens the confirmation step');
  assert.equal(r.fxOf('decide').length, 0);
  // One continuous mash (a tap every 400 ms) that opens the confirmation step and goes on for 8 s on the confirm
  // screen (every tap after the 700 ms arm): never confirms.
  const s = new Sim().toRequest();
  const [i] = s.select(0, undefined, 1000);
  s.select(0, undefined, 400);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 30000 }, 100);
  assert.equal(s.phase, 'confirm');
  for (let k = 0; k < 20; k++) s.select(0, undefined, 400);
  assert.equal(s.fxOf('decide').length, 0, 'mashing on the confirm screen never confirms');
  assert.equal(s.phase, 'confirm');
  // the person stops, then taps deliberately once
  const [d] = s.select(0, undefined, CONFIG.quietMs);
  assert.equal(d.decision, 'allow');
});
test('C18-x: the normal two-tap approval is unchanged (one tap, wait for the confirm screen, one tap)', () => {
  const s = new Sim().toRequest();
  const [i] = s.select(0, undefined, 1000); // first deliberate tap
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 300); // relay round trip
  // the confirm screen is rendered on intent_ok; a person taps again about 1 s later
  const [d] = s.select(0, undefined, CONFIG.confirmArmMs + 300);
  assert.equal(d.decision, 'allow');
  assert.equal(s.fxOf('decide').length, 1);
});
test('UX-04: no exit dialog while sending, on results/notices, or within exitSuppressMs of a decision; exit works again afterwards', () => {
  const dbl = (s, dt = 400) => s.send({ type: 'input', input: { kind: 'double' } }, dt);
  const s = new Sim().toRequest();
  const [d] = s.select(1, 'Deny');
  assert.equal(s.phase, 'sending');
  assert.deepEqual(dbl(s), []);
  assert.equal(s.lastTrace, 'ignored:exit-suppressed-sending');
  s.send({ type: 'decide_ok', epoch: d.epoch }, 100);
  assert.deepEqual(dbl(s), []);
  assert.equal(s.lastTrace, 'ignored:exit-suppressed-result');
  s.send({ type: 'poll_ok', view: view(null) }, 100); // the request is gone
  s.send({ type: 'tick' }, CONFIG.resultHoldMs);
  assert.equal(s.phase, 'idle');
  assert.deepEqual(dbl(s), [{ type: 'exit' }], 'idle: exit dialog (Even review requirement)');
  // a new request right after a decision: double-tap within exitSuppressMs is ignored, later it opens the dialog
  const r = new Sim().toRequest();
  const [x] = r.select(1, 'Deny');
  r.send({ type: 'decide_ok', epoch: x.epoch }, 50);
  r.send({ type: 'poll_ok', view: view(B) }, 50);
  r.send({ type: 'tick' }, CONFIG.resultHoldMs);
  assert.equal(r.phase, 'request');
  r.s = { ...r.s, lastDecisionAt: r.t - 500 };
  assert.deepEqual(dbl(r, 0), []);
  assert.equal(r.lastTrace, 'ignored:exit-suppressed');
  assert.deepEqual(dbl(r, CONFIG.exitSuppressMs), [{ type: 'exit' }], 'request screen: intentional exit stays possible');
});
