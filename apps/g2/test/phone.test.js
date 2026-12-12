// スマートフォン画面の操作（kind: 'phone'）の回帰テスト。G2 と同じ状態機械を通り、画面世代（seq）・待機時間・
// 保留との排他を守る。G2 の描画状態（rendered）には依存しない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduce, listName, phoneArmed, CONFIRM_EXPIRED_MSG } from '../src/state.js';
import { CONFIG } from '../src/config.js';
import { render } from '../src/screens.js';
import { Sim, A, view } from './helpers.js';
const NONCE = 'n'.repeat(64);
const text = (s) => render(s.s, s.t).text;
const dbl = (s, dt = 400) => s.send({ type: 'input', input: { kind: 'double' } }, dt);
// 要求画面 → phone allow → intent_ok まで進め、確認画面にする（待機はまだ経過していない）。
function phoneConfirm(s, { cur = A } = {}) {
  const [i] = s.phone('allow');
  assert.equal(i.type, 'intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: cur.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  assert.equal(s.phase, 'confirm');
  return s;
}
// ---- 基本の流れ ----
test('phone allow → intent（確定ではない）。phone confirm → ナンス付きの decide allow（固定した ID・fp）', () => {
  const s = new Sim().toRequest();
  const fx = s.phone('allow');
  assert.deepEqual(fx.map((f) => ({ ...f, epoch: undefined })), [{ type: 'intent', epoch: undefined, id: A.id, fp: A.fp }]);
  assert.equal(s.fxOf('decide').length, 0);
  s.send({ type: 'intent_ok', epoch: fx[0].epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  assert.equal(s.phase, 'confirm');
  const out = s.phone('confirm');
  assert.equal(out.length, 1);
  assert.deepEqual({ ...out[0], epoch: undefined }, { type: 'decide', epoch: undefined, id: A.id, fp: A.fp, decision: 'allow', nonce: NONCE });
  assert.equal(s.phase, 'sending');
  assert.equal(s.s.confirm, null, 'ナンスは 1 回で使い切る');
});
test('phone deny / defer は 1 回で決定を送る（待機不要）。defer はクラウドの要求画面から', () => {
  const d = new Sim(100000, { autoArm: false }).toRequest();
  const [fx] = d.phone('deny', 0);
  assert.deepEqual([fx.type, fx.decision, fx.id, fx.fp], ['decide', 'deny', A.id, A.fp]);
  const f = new Sim(100000, { cloud: true }).toRequest();
  const [df] = f.phone('defer');
  assert.deepEqual([df.type, df.id, df.fp], ['defer', A.id, A.fp]);
  assert.equal(f.fxOf('decide').length, 0);
  assert.equal(f.fxOf('intent').length, 0);
  // 確認画面では deny / defer / allow は何も起こさない
  const c = phoneConfirm(new Sim().toRequest());
  for (const a of ['deny', 'defer', 'allow']) assert.deepEqual(c.phone(a, 400), [], a);
  assert.equal(c.phase, 'confirm');
});
test('phone back は確認を取り消し、ナンスを使えなくして要求画面へ戻る', () => {
  const s = phoneConfirm(new Sim().toRequest());
  const seq = s.s.screenSeq;
  assert.deepEqual(s.phone('back'), [{ type: 'cancel', id: A.id }]);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.confirm, null);
  assert.deepEqual(s.phone('confirm', 800, seq), [], '古い確認画面の confirm は stale');
  assert.deepEqual(s.phone('confirm', 800), [], '要求画面での confirm は無視');
  assert.equal(s.fxOf('decide').length, 0);
  // 取り消した確認の intent_ok が遅れて届いても使わない（取消す）
  assert.deepEqual(s.send({ type: 'intent_ok', epoch: 0, id: A.id, nonce: NONCE, expiresInMs: 15000 }), [{ type: 'cancel', id: A.id }]);
});
// ---- seq ----
test('seq が現在の画面世代と一致しない phone 入力は、効果も状態変化もない', () => {
  for (const delta of [-1, 1, -100]) {
    const s = new Sim().toRequest();
    const before = s.s;
    assert.deepEqual(s.phone('allow', 800, s.s.screenSeq + delta), [], `delta ${delta}`);
    assert.equal(s.traces.at(-1), 'phone:stale');
    assert.equal(s.s.phase, 'request');
    assert.equal(s.s.screenSeq, before.screenSeq);
    for (const a of ['deny', 'defer']) assert.deepEqual(s.phone(a, 400, s.s.screenSeq + delta), [], a);
    assert.equal(s.fx.length, 0);
  }
  for (const bad of [null, '1', NaN]) {
    const s = new Sim().toRequest();
    assert.deepEqual(s.phone('deny', 800, bad), [], String(bad));
  }
  // 画面が変わった後の古い seq（例: 要求 A の画面で作った入力が、確認画面に届く）
  const s = new Sim().toRequest();
  const oldSeq = s.s.screenSeq;
  phoneConfirm(s);
  assert.deepEqual(s.phone('confirm', 800, oldSeq), []);
  assert.deepEqual(s.phone('back', 400, oldSeq), []);
  assert.equal(s.phase, 'confirm');
  assert.equal(s.fxOf('decide').length, 0);
});
test('不明な action・不明な phase の phone 入力は無視する', () => {
  const s = new Sim().toRequest();
  for (const a of ['foo', undefined, 'confirm', 'back', 'demo']) assert.deepEqual(s.phone(a, 400), [], String(a));
  assert.equal(s.phase, 'request');
  const idle = new Sim();
  idle.send({ type: 'pair_ok' });
  idle.send({ type: 'poll_ok', view: view(null) });
  for (const a of ['allow', 'deny', 'defer', 'confirm', 'back', 'demo']) assert.deepEqual(idle.phone(a, 400), [], a);
  assert.equal(idle.phase, 'idle');
});
// ---- 待機時間 ----
test('phone allow は要求画面の表示から requestArmMs（600 ms）経つまで受け付けない（deny は可）', () => {
  const s = new Sim(100000, { autoArm: false }).toRequest();
  assert.equal(phoneArmed(s.s, s.t), false);
  assert.deepEqual(s.phone('allow', 100), []);
  assert.equal(s.traces.at(-1), 'phone:not-armed');
  assert.deepEqual(s.phone('allow', 400), [], '表示から 500 ms');
  assert.equal(s.fxOf('intent').length, 0);
  assert.equal(phoneArmed(s.s, s.t + 99), false);
  assert.equal(phoneArmed(s.s, s.t + 100), true);
  const [i] = s.phone('allow', 300);
  assert.equal(i.type, 'intent');
  const d = new Sim(100000, { autoArm: false }).toRequest();
  assert.equal(d.phone('deny', 10)[0].decision, 'deny');
});
test('待機の起点は画面の表示時刻。画面が変わるたびに最初から（戻った要求画面）', () => {
  const s = new Sim(100000, { autoArm: false }).toRequest();
  phoneConfirm(s);
  s.phone('back', 800);
  assert.equal(s.phase, 'request');
  assert.deepEqual(s.phone('allow', 300), [], '戻った直後の要求画面は待機中');
  assert.equal(s.traces.at(-1), 'phone:not-armed');
  assert.equal(s.phone('allow', 400)[0].type, 'intent');
});
test('phone confirm は確認画面の表示から confirmArmMs（700 ms）経つまで受け付けない', () => {
  const s = new Sim().toRequest();
  const [i] = s.phone('allow');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  assert.equal(phoneArmed(s.s, s.t + 699), false);
  assert.equal(phoneArmed(s.s, s.t + 700), true);
  assert.deepEqual(s.phone('confirm', 300), []);
  assert.equal(s.traces.at(-1), 'phone:not-armed');
  assert.equal(s.phase, 'confirm');
  assert.deepEqual(s.phone('confirm', 350), [], '表示から 650 ms');
  const [d] = s.phone('confirm', 400);
  assert.equal(d.decision, 'allow');
  assert.equal(d.nonce, NONCE);
});
test('phone confirm が確認期限（confirm.until）を過ぎて届いたら、decide を送らず期限切れの案内つきで要求画面へ戻る', () => {
  const s = new Sim().toRequest();
  const [i] = s.phone('allow');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  const until = s.s.confirm.until;
  s.t = until - 100;
  assert.equal(phoneArmed(s.s, s.t + 100), false, '期限以降は armed ではない');
  const fx = s.phone('confirm', 100);
  assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
  assert.equal(s.fxOf('decide').length, 0);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.message, CONFIRM_EXPIRED_MSG);
  assert.match(text(s), /Confirm expired\. Nothing approved\./);
  assert.equal(s.s.confirm, null);
  assert.equal(s.traces.at(-1), 'phone:confirm-expired');
  // 要求が有効なら、最初からやり直せる（自動で承認しない）
  s.t += 700;
  assert.equal(s.phone('allow', 0)[0].type, 'intent');
});
// ---- G2 に依存しない ----
test('phone は G2 の描画成功（rendered）が一度もなくても使える（G2 未接続）。G2 の入力は同じ状態では受け付けない', () => {
  const s = new Sim(100000, { autoRender: false }).toRequest();
  assert.equal(s.s.renderedList, null);
  assert.deepEqual(s.tap(0, 800), [], 'G2 の Allow は未描画のため無効');
  const [i] = s.phone('allow', 800);
  assert.equal(i.type, 'intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  assert.equal(s.s.renderedList, null);
  assert.deepEqual(s.tap(0, 800), [], 'G2 の Confirm Allow は未描画のため無効');
  const [d] = s.phone('confirm', 800);
  assert.deepEqual([d.type, d.decision, d.nonce], ['decide', 'allow', NONCE]);
  assert.equal(s.fxOf('later').length, 0, 'phone は保留を経由しない');
});
// ---- 保留との排他 ----
test('G2 の保留中は phone 入力を受け付けない（request / confirm とも）。保留が完了すると決定は 1 つだけ', () => {
  const s = new Sim().toRequest();
  s.autoGuard = false;
  const [later] = s.tap(0, 400);
  assert.equal(later.type, 'later');
  for (const a of ['allow', 'deny', 'defer']) assert.deepEqual(s.phone(a, 400), [], a);
  assert.equal(s.traces.at(-1), 'phone:guard-pending');
  assert.equal(s.fxOf('decide').length + s.fxOf('defer').length, 0);
  const [i] = s.send(later.event, 350);
  assert.equal(i.type, 'intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  s.t += 800;
  const [l2] = s.tap(0, 400);
  assert.equal(l2.type, 'later');
  for (const a of ['confirm', 'back']) assert.deepEqual(s.phone(a, 400), [], a);
  assert.equal(s.phase, 'confirm');
  assert.equal(s.fxOf('decide').length, 0);
  const [d] = s.send(l2.event, 350);
  assert.equal(d.decision, 'allow');
  assert.equal(s.fxOf('decide').length, 1);
});
test('G2 の保留をダブルタップで取り消した直後の phone confirm は、古い画面の seq なので無視される。決定は 0 件', () => {
  const s = new Sim().toRequest();
  phoneConfirm(s);
  s.t += 800;
  const confirmSeq = s.s.screenSeq;
  s.autoGuard = false;
  const [later] = s.tap(0, 400);
  assert.equal(later.type, 'later');
  assert.deepEqual(s.phone('confirm', 400), [], '保留中');
  assert.deepEqual(dbl(s, 100), [{ type: 'cancel', id: A.id }]);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.guard, null);
  assert.deepEqual(s.phone('confirm', 400, confirmSeq), [], '取り消した確認画面の seq');
  assert.deepEqual(s.phone('confirm', 400), [], '要求画面に confirm は無い');
  assert.deepEqual(s.send(later.event, 400), [], '遅れて届いた保留の完了も無効');
  assert.equal(s.fxOf('decide').length, 0);
});
test('phone で確定を送った後は、G2 の保留の完了・G2 の入力・phone の再送のいずれも 2 つ目の決定を出さない', () => {
  const s = new Sim().toRequest();
  s.autoGuard = false;
  const [later] = s.tap(0, 400);
  dbl(s, 100); // 要求画面の保留を取り消す（exit 効果）
  assert.deepEqual(s.send(later.event, 400), [], '取り消した保留の完了は無効');
  s.t += 700;
  const [i] = s.phone('allow', 0);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: NONCE, expiresInMs: 15000 }, 0);
  const seq = s.s.screenSeq;
  const [d] = s.phone('confirm', 800);
  assert.equal(d.decision, 'allow');
  // 確定後（sending）: すべて無視
  assert.deepEqual(s.phone('confirm', 400, seq), []);
  assert.deepEqual(s.phone('confirm', 400), []);
  assert.deepEqual(s.tap(0, 400), []);
  assert.deepEqual(s.tap(1, 400), []);
  assert.deepEqual(s.send(later.event, 400), []);
  assert.equal(s.fxOf('decide').length, 1);
});
test('1 回の phone 入力の重複（300 ms 以内）は 1 回だけ処理する', () => {
  const s = new Sim().toRequest();
  assert.equal(s.phone('allow', 800).length, 1);
  assert.deepEqual(s.phone('allow', 10), []);
  assert.equal(s.fxOf('intent').length, 1);
});
test('ランダムな G2 / phone の交互入力: 1 つのナンスから決定は最大 1 回。sending 中に新しい決定は出ない', () => {
  function rng(seed) {
    let x = seed >>> 0;
    return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  }
  let allows = 0;
  for (let seed = 1; seed <= 2000; seed++) {
    const rand = rng(seed * 6007);
    const pick = (a) => a[Math.floor(rand() * a.length)];
    const s = new Sim(100000, { autoGuard: false, cloud: rand() < 0.5 });
    s.toRequest();
    const used = new Set();
    let pending = [];
    for (let step = 0; step < 120; step++) {
      const before = s.s;
      const dt = pick([0, 50, 100, 350, 400, 800, 800, 800, 2000]);
      const seq = pick([before.screenSeq, before.screenSeq, before.screenSeq, before.screenSeq - 1]);
      const ev = pick([
        () => ({ type: 'input', input: { kind: 'phone', action: pick(['allow', 'allow', 'confirm', 'confirm', 'back', 'deny', 'defer']), seq } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: undefined, container: listName(before) } }),
        () => ({ type: 'input', input: { kind: 'select', source: 'list', index: pick([1, 2]), container: listName(before) } }),
        () => ({ type: 'input', input: { kind: 'double' } }),
        () => (pending.length ? pending.splice(Math.floor(rand() * pending.length), 1)[0] : { type: 'tick' }),
        () => (pending.length ? pending.splice(Math.floor(rand() * pending.length), 1)[0] : { type: 'tick' }),
        () => ({ type: 'intent_ok', epoch: before.epoch, id: before.lock ? before.lock.id : A.id, nonce: `${seed}-${step}`.padStart(64, '0'), expiresInMs: 15000 }),
        () => ({ type: 'decide_ok', epoch: before.epoch }),
        () => ({ type: 'decide_fail', epoch: before.epoch, status: 409 }),
        () => ({ type: 'poll_ok', view: view(A) }),
        () => ({ type: 'tick' }),
        () => ({ type: 'suspend' }),
      ])();
      const r = reduce(before, ev, s.t + dt);
      s.t += dt;
      s.s = r.state;
      // Sim の自動処理を使わないため、rendered は手動で返す（G2 接続あり）
      if (s.s.phase === 'request' || s.s.phase === 'confirm') s.s = reduce(s.s, { type: 'rendered', name: listName(s.s) }, s.t).state;
      for (const f of r.effects) if (f.type === 'later') pending.push(f.event);
      const sends = r.effects.filter((f) => f.type === 'decide' || f.type === 'defer');
      assert.ok(sends.length <= 1, `seed ${seed}`);
      if (sends.length) assert.ok(before.phase === 'request' || before.phase === 'confirm', `seed ${seed}: sending 中などから決定を出さない`);
      for (const f of r.effects) {
        if (f.type === 'decide' && f.decision === 'allow') {
          allows++;
          assert.ok(!used.has(f.nonce), `seed ${seed}: ナンスの再利用`);
          used.add(f.nonce);
          assert.equal(before.phase, 'confirm');
        }
      }
    }
  }
  assert.ok(allows >= 20, `観測した確定: ${allows}`);
});
// ---- 未接続画面の demo ----
test('phone demo: クラウドの未接続画面でだけデモを始める（通信なし）。seq が古ければ無視', () => {
  const s = new Sim(100000, { cloud: true });
  s.send({ type: 'pair_fail', message: '' });
  assert.deepEqual(s.phone('demo', 400, s.s.screenSeq - 1), []);
  assert.equal(s.s.demo, false);
  assert.deepEqual(s.phone('demo', 400), [{ type: 'demo_start' }]);
  assert.equal(s.s.demo, true);
  assert.equal(s.phase, 'booting');
  assert.equal(s.fx.some((f) => f.type === 'clear_session'), false);
  const local = new Sim();
  local.send({ type: 'pair_fail', message: 'x' });
  assert.deepEqual(local.phone('demo', 400), [], 'ローカルモードには demo は無い');
  assert.equal(local.s.demo, false);
  const req = new Sim(100000, { cloud: true }).toRequest();
  assert.deepEqual(req.phone('demo', 400), [], '要求画面では demo は無効');
});
// ---- 結果の確定（応答が失われた場合）----
test('phone deny の応答が失われた（status 0）: 同じ ID が last に出たら確定（"now checked"）', () => {
  const s = new Sim().toRequest();
  const [fx] = s.phone('deny');
  s.send({ type: 'decide_fail', epoch: fx.epoch, status: 0 });
  assert.equal(s.phase, 'result');
  assert.equal(text(s), 'Connection problem.\nResult of Deny not known yet.\nChecking...');
  s.send({ type: 'poll_ok', view: view(null, { last: { id: 'f'.repeat(32), status: 'denied' } }) }, 10);
  assert.equal(text(s), 'Connection problem.\nResult of Deny unknown.\nCheck Kiro on your PC.', '別の要求の last では確定しない');
  const t = new Sim().toRequest();
  const [fx2] = t.phone('deny');
  t.send({ type: 'decide_fail', epoch: fx2.epoch, status: 0 });
  t.send({ type: 'poll_ok', view: view(null, { last: { id: A.id, status: 'denied' } }) }, 10);
  assert.equal(text(t), 'Connection problem, now checked:\nDeny recorded by the relay.\nWaiting for your PC.');
  assert.equal(t.s.sent.resolved, true);
});
test('phone confirm の応答が失われ、要求がまだ待機中: "was not recorded"。結果の後に要求画面へ戻り、新しい確認が必要', () => {
  const s = new Sim().toRequest();
  phoneConfirm(s);
  const [fx] = s.phone('confirm', 800);
  s.send({ type: 'decide_fail', epoch: fx.epoch, status: 0 });
  assert.match(text(s), /^Connection problem\.\nResult of Allow not known yet\./);
  s.send({ type: 'poll_ok', view: view(A) }, 10);
  assert.equal(s.phase, 'result');
  assert.equal(text(s), 'Allow was not recorded.\nNothing was approved by this device.');
  assert.equal(s.s.sent.notRecorded, true);
  s.send({ type: 'tick' }, CONFIG.resultFinalHoldMs + 10);
  assert.equal(s.phase, 'request', '要求が残っているので要求画面へ戻る');
  assert.equal(s.s.lock.id, A.id);
  assert.equal(s.s.sent, null);
  assert.equal(s.s.confirm, null, '古いナンスは復活しない');
  assert.equal(s.fxOf('decide').length, 1, '自動の再送はない');
});
test('code not_sent（送信前の障害）は "Not sent: no connection."。poll の結果では上書きしない', () => {
  const s = new Sim().toRequest();
  const [fx] = s.phone('deny');
  s.send({ type: 'decide_fail', epoch: fx.epoch, status: 0, code: 'not_sent' });
  assert.equal(text(s), 'Not sent: no connection.\nNothing was sent from this device.\nDecide on your PC.');
  s.send({ type: 'poll_ok', view: view(A) }, 10);
  assert.match(text(s), /^Not sent: no connection\./);
  assert.equal(s.s.sent.notRecorded, undefined);
  assert.equal(s.fxOf('decide').length, 1);
});

test('phone allow after the request expired (before the tick) does nothing; phone defer is ignored in local mode', async () => {
  const { Sim, A } = await import('./helpers.js');
  const s = new Sim(100000, { cloud: true }).toRequest(A);
  s.t = s.s.lock.expiresAt; // expired, no tick yet
  assert.deepEqual(s.phone('allow', 0), []);
  assert.equal(s.lastTrace, 'phone:expired');
  const l = new Sim(100000).toRequest(A);
  assert.deepEqual(l.phone('defer'), []);
  assert.equal(l.phase, 'request');
});
