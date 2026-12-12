// 確認期限（保守的なアプリ側期限）、期限切れ時の再確認、1 秒刻みの残り時間、描画計画の回帰テスト。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import { CONFIRM_EXPIRED_MSG } from '../src/state.js';
import { render, paintPlan } from '../src/screens.js';
import { createClient, ApiError } from '../src/client.js';
import { Sim, A, B, view } from './helpers.js';
const N1 = '1'.repeat(64);
const N2 = '2'.repeat(64);
const M = CONFIG.confirmMarginMs;
// 要求画面で Allow を押し、responseDelay 後に intent_ok（ttl）を受け取る。intent の送信時刻を返す。
function intentAfter(s, responseDelay, ttl = 30000, nonce = N1) {
  const [i] = s.select(0, undefined);
  const sentAt = s.t;
  s.send({ type: 'intent_ok', epoch: i.epoch, id: s.s.lock.id, nonce, expiresInMs: ttl }, responseDelay);
  return sentAt;
}
// ---- 期限の計算 ----
test('確認期限は intent の送信時刻 + ナンス期限 − 安全余裕（応答の受信時刻を起点にしない）', () => {
  for (const delay of [0, 50, 800, 2500, 4900]) {
    const s = new Sim().toRequest();
    const sentAt = intentAfter(s, delay);
    assert.equal(s.phase, 'confirm', `delay ${delay}`);
    assert.equal(s.s.confirm.until, sentAt + 30000 - M, `delay ${delay}`);
  }
});
test('通信遅延のモデル: アプリが受け付けた確定は、サーバーのナンス期限より前に中継へ届く', () => {
  // 実時間で、アプリが送信 → d1 後にサーバーが発行（期限 = 発行 + ttl）→ d2 後にアプリが受信。
  // アプリが確定を押した時刻 x（x < until）から d3 後にサーバーへ届く。d3 < 安全余裕 なら必ず期限内。
  // 端末の時計の進み方の差（±1%。実際の端末は ppm 単位で、これより十分小さい）も考慮する。
  // 保証できる上り遅延 d3 の上限は「安全余裕 − ナンス期限 × 時計の進み方の差」（1% なら 3000 − 300 = 2700 ms）。
  for (const d1 of [0, 30, 500, 2000, 4000]) {
    for (const d2 of [0, 30, 500, 2000, 4000]) {
      if (d1 + d2 > CONFIG.intentTimeoutMs) continue; // 応答待ちの上限を超える組み合わせは確認画面に入らない
      for (const rate of [0.99, 1, 1.01]) {
        const s = new Sim().toRequest();
        const sentAt = intentAfter(s, d2 * rate + d1 * rate);
        if (s.phase !== 'confirm') continue;
        const serverExpiryReal = d1 + 30000; // 送信を実時間 0 とする
        const lastAcceptedClient = s.s.confirm.until - 1;
        const lastAcceptedReal = (lastAcceptedClient - sentAt) / rate;
        const d3Max = M - 30000 * 0.01 - 1;
        for (const d3 of [0, 100, 1000, d3Max]) {
          assert.ok(lastAcceptedReal + d3 < serverExpiryReal, `d1=${d1} d2=${d2} rate=${rate} d3=${d3}`);
        }
      }
    }
  }
});
test('端末間の時計差: サーバーの絶対時刻（view.now）は期限に影響しない', () => {
  const a = new Sim(100000);
  a.send({ type: 'pair_ok' });
  a.send({ type: 'poll_ok', view: view(A, { now: 0 }) });
  const b = new Sim(100000);
  b.send({ type: 'pair_ok' });
  b.send({ type: 'poll_ok', view: view(A, { now: 9e15 }) });
  assert.equal(a.s.lock.expiresAt, b.s.lock.expiresAt);
  const sa = intentAfter(a, 300);
  const sb = intentAfter(b, 300);
  assert.equal(a.s.confirm.until - sa, b.s.confirm.until - sb);
  // アプリの時計の原点が大きくずれていても（performance.now の原点は任意）同じ
  const c = new Sim(5e12).toRequest();
  const sc = intentAfter(c, 300);
  assert.equal(c.s.confirm.until - sc, 30000 - M);
});
test('要求の期限は状態取得の送信時刻を起点にする（応答の遅延で期限が延びない）', () => {
  const s = new Sim(100000);
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(A), sentAt: 100000 - 3000 }); // 3 秒かかった応答
  assert.equal(s.s.lock.expiresAt, 97000 + 117000);
  const t = new Sim(100000);
  t.send({ type: 'pair_ok' });
  for (const bad of [100000 + 5, NaN, 'x', undefined]) {
    const at = t.t; // 要求画面への入場で autoArm が時間を進めるため、送信時点の時刻を控える
    t.send({ type: 'poll_ok', view: view(A), sentAt: bad }); // 未来・不正な値は受信時刻を使う
    assert.equal(t.s.lock.expiresAt, at + 117000, String(bad));
  }
});
test('確認期限は要求の期限 − 安全余裕も超えない', () => {
  const s = new Sim();
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(A, { current: { ...view(A).current, remaining_ms: 20000 } }) });
  const sentAt = intentAfter(s, 100, 20000);
  assert.equal(s.s.confirm.until, Math.min(sentAt + 20000 - M, s.s.lock.expiresAt - M));
  assert.ok(s.s.confirm.until <= s.s.lock.expiresAt - M);
});
test('確認に使える時間が足りない・ナンス期限が不正なら、確認画面に入らずナンスを取り消す', () => {
  const s = new Sim().toRequest();
  intentAfter(s, 100, 5000); // 5000 − 3000 − 100 < 3000
  assert.equal(s.phase, 'request');
  assert.match(render(s.s, s.t).text, /Not enough time to confirm/);
  assert.deepEqual(s.fxOf('cancel').map((f) => f.id), [A.id]);
  for (const ttl of [0, -1, NaN, 'x', null, Infinity]) {
    const r = new Sim().toRequest();
    intentAfter(r, 100, ttl);
    assert.equal(r.phase, 'request', String(ttl));
    assert.equal(r.fxOf('decide').length, 0);
  }
});
// ---- 期限の境界 ----
test('期限の境界: 保留（doubleGuardMs）明け until − 1 ms までは送信、until ちょうど・以降は送信せず理由を表示', () => {
  const G = CONFIG.doubleGuardMs;
  // offset は押下時刻の until からの差。確定は押下の G ms 後（guard_done）に行い、そこで期限を再確認する。
  for (const [offset, sent] of [[-G - 1, true], [-G, false], [-1, false], [0, false], [1, false], [5000, false]]) {
    const s = new Sim().toRequest();
    intentAfter(s, 100);
    const until = s.s.confirm.until;
    s.t = until + offset;
    const fx = s.select(0, undefined, 0);
    const d = fx.find((f) => f.type === 'decide');
    assert.equal(!!d, sent, `offset ${offset}`);
    if (!sent) {
      assert.equal(s.phase, 'request');
      assert.equal(s.lastTrace, 'ignored:confirm-expired');
      assert.deepEqual(fx, [{ type: 'cancel', id: A.id }]);
      assert.match(render(s.s, s.t).text, /Confirm expired\. Nothing approved\./);
    }
  }
});
test('tick: 確認期限に達したら要求画面へ（理由を表示）。期限の 1 ms 前は確認画面のまま', () => {
  const s = new Sim().toRequest();
  intentAfter(s, 100);
  s.t = s.s.confirm.until - 1;
  s.send({ type: 'tick' });
  assert.equal(s.phase, 'confirm');
  s.send({ type: 'tick' }, 1);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.message, CONFIRM_EXPIRED_MSG);
});
// ---- サーバーでの期限切れ（403 confirmation_expired）と再確認 ----
test('サーバーがナンス期限切れと判定: 理由を示して要求画面に戻り、Allow から再確認できる（古いナンスは再送しない）', () => {
  const s = new Sim().toRequest();
  intentAfter(s, 100, 30000, N1);
  s.t += 800;
  const [d1] = s.select(0, undefined);
  assert.equal(d1.nonce, N1);
  s.send({ type: 'decide_fail', epoch: d1.epoch, status: 403, code: 'confirmation_expired' }, 200);
  assert.equal(s.phase, 'request');
  assert.equal(s.s.lock.id, A.id, '同じ要求に固定したまま');
  assert.equal(s.s.sent, null);
  const text = render(s.s, s.t).text;
  assert.match(text, /Confirm expired\. Nothing approved\./);
  assert.doesNotMatch(text, /unknown|No response/);
  assert.deepEqual(render(s.s, s.t).list.items, ['Allow', 'Deny']);
  // 再確認
  intentAfter(s, 100, 30000, N2);
  assert.equal(s.phase, 'confirm');
  s.t += 800;
  const [d2] = s.select(0, undefined);
  assert.equal(d2.nonce, N2);
  assert.equal(s.fxOf('decide').filter((f) => f.nonce === N1).length, 1, 'N1 は 1 回しか送っていない');
});
test('期限切れ後の再確認は、新しい画面（コンテナ名）と描画成功の確認を経る', () => {
  const s = new Sim(100000, { autoRender: false });
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(A) });
  s.render();
  const [i] = s.select(0, undefined, CONFIG.requestArmMs);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: N1, expiresInMs: 30000 }, 100);
  s.render(undefined, 10);
  const confirmName = s.list();
  const [d] = s.select(0, undefined, 900);
  s.send({ type: 'decide_fail', epoch: d.epoch, status: 403, code: 'confirmation_expired' }, 100);
  assert.notEqual(s.list(), confirmName);
  assert.deepEqual(s.select(0, undefined, 400), [], '戻った要求画面の描画成功前は Allow 不可');
  assert.equal(s.lastTrace, 'ignored:not-rendered');
  s.render();
  assert.deepEqual(s.select(0, undefined, 400), [], '描画成功から requestArmMs 未満は Allow 不可');
  assert.equal(s.lastTrace, 'ignored:not-armed');
  assert.equal(s.select(0, undefined, CONFIG.requestArmMs)[0].type, 'intent');
});
test('サーバーで期限切れでも、要求自体がアプリ側で期限切れなら結果画面（理由を表示）', () => {
  const s = new Sim().toRequest();
  intentAfter(s, 100);
  s.t += 800;
  const [d] = s.select(0, undefined);
  s.t = s.s.lock.expiresAt;
  s.send({ type: 'decide_fail', epoch: d.epoch, status: 403, code: 'confirmation_expired' });
  assert.equal(s.phase, 'result');
  assert.match(render(s.s, s.t).text, /^Confirmation expired\.\nNothing was approved by this device\.$/);
});
test('結果の区別: 期限切れ / 確認不成立 / 通信失敗（結果不明）/ 要求の期限切れ は別の表示', () => {
  const texts = {};
  for (const [label, status, code] of [['notAccepted', 403, 'confirmation_required'], ['unknown', 0, undefined], ['requestExpired', 410, 'expired'], ['noCode403', 403, undefined]]) {
    const s = new Sim().toRequest();
    intentAfter(s, 100);
    s.t += 800;
    const [d] = s.select(0, undefined);
    s.send({ type: 'decide_fail', epoch: d.epoch, status, code }, 100);
    assert.equal(s.phase, 'result', label);
    texts[label] = render(s.s, s.t).text;
  }
  assert.match(texts.notAccepted, /Confirmation was not accepted/);
  assert.match(texts.noCode403, /Confirmation was not accepted/, 'コードが無い 403 は期限切れとして扱わない');
  assert.match(texts.unknown, /Connection problem\.\nResult of Allow not known yet/);
  assert.match(texts.requestExpired, /Request closed or expired/);
  assert.equal(new Set(Object.values(texts).filter((t, i, a) => a.indexOf(t) === i)).size, 3);
  for (const t of Object.values(texts)) assert.doesNotMatch(t, /Confirm expired/);
  assert.doesNotMatch(texts.unknown, /expired|Nothing was approved/, '結果不明を「承認されなかった」と言わない');
});
test('Deny の 403（期限切れコード）は再確認の対象にしない', () => {
  const s = new Sim().toRequest();
  const [d] = s.select(1, undefined);
  assert.equal(d.decision, 'deny');
  s.send({ type: 'decide_fail', epoch: d.epoch, status: 403, code: 'confirmation_expired' }, 100);
  assert.equal(s.phase, 'result');
});
test('古い decide_fail（期限切れ）は反映しない', () => {
  const s = new Sim().toRequest();
  intentAfter(s, 100);
  s.t += 800;
  const [d] = s.select(0, undefined);
  s.send({ type: 'decide_fail', epoch: d.epoch - 1, status: 403, code: 'confirmation_expired' });
  assert.equal(s.phase, 'sending');
});
// ---- 1 秒刻みの残り時間（リストは再構築しない）----
test('確認画面の残り時間は 1 秒刻み。本文だけが変わり、画面構造（key・リスト）は変わらない', () => {
  const s = new Sim().toRequest();
  const sentAt = intentAfter(s, 100);
  const base = render(s.s, s.t);
  const seen = [];
  for (let t = s.t; t < s.s.confirm.until; t += 1000) {
    const spec = render(s.s, t);
    assert.equal(spec.key, base.key, '同じ key → 本文の更新のみ');
    assert.deepEqual(spec.list, base.list);
    const m = /confirm within (\d+)s/.exec(spec.text);
    const shown = Number(m[1]);
    assert.ok(shown * 1000 <= s.s.confirm.until - t, '表示は保守的な期限を超えない（切り捨て）');
    seen.push(shown);
  }
  for (let k = 1; k < seen.length; k++) assert.equal(seen[k], seen[k - 1] - 1, '1 秒ごとに 1 減る');
  assert.equal(seen[0], Math.floor((sentAt + 30000 - M - s.t) / 1000));
  assert.ok(seen[0] <= 27);
});
test('要求画面の時間表示は従来どおり 5 秒刻み（更新回数を増やさない）', () => {
  const s = new Sim().toRequest();
  const a = render(s.s, s.t + 100).text;
  const b = render(s.s, s.t + 900).text;
  assert.equal(a, b);
  assert.match(render(s.s, s.t).text, /left \d*[05]s/);
});
test('paintPlan: 構造が同じなら本文の更新のみ。本文の更新に失敗しても再構築しない', () => {
  const spec = { key: 'list:7', text: 'x', list: { name: 'k7' } };
  assert.equal(paintPlan({ created: false, lastKey: '', lastText: '' }, spec), 'create');
  assert.equal(paintPlan({ created: true, lastKey: 'list:6', lastText: 'x' }, spec), 'rebuild');
  assert.equal(paintPlan({ created: true, lastKey: 'list:7', lastText: 'y' }, spec), 'text');
  assert.equal(paintPlan({ created: true, lastKey: 'list:7', lastText: 'x' }, spec), 'none');
  assert.equal(paintPlan({ created: true, lastKey: 'list:7', lastText: null }, spec), 'text', '本文の更新失敗後は本文だけ再試行');
});
test('確認画面の 1 秒ごとの更新は「本文の更新」だけで、描画成功（rendered）を再発行しない', () => {
  const s = new Sim(100000, { autoRender: false });
  s.send({ type: 'pair_ok' });
  s.send({ type: 'poll_ok', view: view(A) });
  s.render();
  const [i] = s.select(0, undefined, CONFIG.requestArmMs);
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: N1, expiresInMs: 30000 }, 100);
  s.render(undefined, 10);
  const armedAt = s.s.confirm.armedAt;
  let prev = { created: true, lastKey: render(s.s, s.t).key, lastText: render(s.s, s.t).text };
  for (let k = 0; k < 10; k++) {
    s.send({ type: 'tick' }, 1000);
    const spec = render(s.s, s.t);
    const plan = paintPlan(prev, spec);
    assert.ok(plan === 'text' || plan === 'none', plan);
    prev = { ...prev, lastText: spec.text };
  }
  assert.equal(s.s.confirm.armedAt, armedAt, '受付開始時刻は変わらない');
});
// ---- 通信クライアント: エラーコード ----
test('client: エラー応答のコードを保持する（不正な形式は捨てる）', async () => {
  const mk = (status, body) => {
    const c = createClient({
      fetchImpl: async (url) => (url === '/g2-api/pair' ? { ok: true, status: 200, json: async () => ({ token: 'c'.repeat(64) }) } : { ok: false, status, json: async () => body }),
    });
    return c;
  };
  for (const [body, want] of [[{ error: 'confirmation_expired' }, 'confirmation_expired'], [{ error: 'Bad Code!' }, undefined], [{ error: 5 }, undefined], [null, undefined], [{ error: 'x'.repeat(41) }, undefined]]) {
    const c = mk(403, body);
    await c.pair('d'.repeat(64));
    await assert.rejects(() => c.decide('a'.repeat(32), 'aaaa1111', 'allow', 'n'.repeat(64)), (e) => e instanceof ApiError && e.status === 403 && e.code === want);
  }
});
// ---- 再試行の安全性 ----
test('再試行: 期限切れの後に別の要求が先頭になったら、古い要求には送らない', () => {
  const s = new Sim().toRequest(A);
  intentAfter(s, 100);
  s.t += 800;
  const [d] = s.select(0, undefined);
  s.send({ type: 'decide_fail', epoch: d.epoch, status: 403, code: 'confirmation_expired' }, 100);
  s.send({ type: 'poll_ok', view: view(B) }, 500);
  assert.equal(s.phase, 'notice');
  assert.deepEqual(s.select(0, undefined, 400), []);
  assert.deepEqual(s.select(1, undefined, 400), []);
  assert.equal(s.fxOf('intent').length, 1);
});
