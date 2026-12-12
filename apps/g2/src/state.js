// 画面遷移の状態機械（純粋関数。SDK・DOM・通信には依存しない）。
//
// 設計上の保証:
//  - 操作対象は、画面に表示した時点の request ID と fp（lock）に固定する。決定の送信は常に lock から作る。
//    最新の一覧を読み直して別の要求に適用することはない。
//  - lock の要求が一覧から消えた・期限が来た・別の要求が先頭になった場合は、確認状態（ナンス）を破棄して通知画面へ移る。
//  - 非同期の応答（intent / decide）は epoch が一致するときだけ反映する。古い応答でナンスが復活・確定されることはない。
//  - 選択は index で判定する（実機・シミュレータとも項目名を返さないため）。Allow 系（Allow / Confirm Allow）は先頭
//    （初期選択）にある。先頭の index はホストが省略するため、index の省略だけでは Allow と判定しない。Allow 系は
//    次をすべて満たす場合だけ受け付ける: リストのクリック（listEvent）であること、コンテナ名が現在の画面
//    （セッション接頭辞 + 画面世代）と完全一致すること、その画面の描画成功を確認済みであること、描画から一定時間
//    （要求画面 requestArmMs、確認画面 confirmArmMs）が経過していること。さらに doubleGuardMs の間保留し、その間に
//    ダブルタップが届いたら取り消す（ダブルタップの直前に単押しが届く端末でも、承認・確認に進まない）。
//    項目名が返った場合は、index の項目との一致も検証する。曖昧な入力は Allow として扱わない。
//  - スマートフォン画面の操作（kind: 'phone'）は同じ状態機械を通る。表示時点の画面世代（seq）が現在と一致する場合だけ
//    受け付け、Allow 系は画面の表示から同じ待機時間を課す。G2 の描画状態には依存しない（G2 未接続でも使える）。
//  - 通信切断・期限切れ・サーバー拒否のいずれでも、自動で Allow を送らない。
import { CONFIG } from './config.js';
export const ITEMS = {
  request: ['Allow', 'Deny'], // ローカルモード
  // クラウドモード: 先頭（初期選択）が Allow（確認画面へ進むだけで、承認ではない）、Deny、Hook を終了して PC に任せる Use PC。
  requestCloud: ['Allow', 'Deny', 'Use PC'],
  unpaired: ['Try demo'], // クラウドモードの未接続画面（デモ）
  // 先頭（初期選択）が確定。画面世代ごとのコンテナ名・描画確認・待機時間・ダブルタップ保留で、直前の Allow の押下や
  // 重複イベントが確定にならないようにする。Back は確認を取り消して要求画面へ戻る。
  confirm: ['Confirm Allow', 'Back'],
};
export const ALLOW_ITEMS = new Set(['Allow', 'Confirm Allow']);
export const CONFIRM_EXPIRED_MSG = 'Confirm expired. Nothing approved.'; // 要求画面の 6 行目（36 幅以内）
const CLOSED_TEXT = 'This request is closed.\nExpired or handled elsewhere.\nNothing was approved by this device.';
// tag: アプリセッションごとの接頭辞（コンテナ名を別セッションとも重複させないため）。英数字 1〜8 文字。
// opts.cloud: クラウドモード（項目の構成と文言が変わる）。demo は reducer だけが切り替える。
export function initialState(tag = 'ch', opts = {}) {
  return {
    cloud: opts.cloud === true,
    demo: false, // デモ中（通信なし。結果の後は未接続画面へ戻る）
    tag: typeof tag === 'string' && /^[a-z0-9]{1,8}$/.test(tag) ? tag : 'ch',
    renderedList: null, // 描画成功を確認できた最新のリスト画面のコンテナ名
    requestArmedAt: Infinity, // 要求画面で Allow（G2）を受け付け始める時刻（描画成功 + requestArmMs）
    shownAt: 0, // 現在の画面（screenSeq）に入った時刻（スマートフォン操作の待機時間の起点）
    guard: null, // { action: 'intent' | 'confirm', epoch, seq } ダブルタップ保留中の Allow 系（G2）
    lastDecisionAt: -Infinity, // 直近に決定（Allow の確認開始を含む）を送った時刻（終了操作の抑止に使う）
    phase: 'booting', // booting | unpaired | idle | request | intent | confirm | sending | result | notice | disconnected
    epoch: 0,
    screenSeq: 0,
    lock: null, // { id, fp, tool_name, target, startedAt, expiresAt }
    view: null, // 直近のサーバー状態 + receivedAt
    confirm: null, // { nonce, until, armedAt }
    sent: null, // { id, decision, ok?, status?, unknown? }
    notice: null, // { text, until }
    message: '', // request 画面に添える短い案内（エラーなど）
    failures: 0,
    lastInputAt: -Infinity,
    resultUntil: 0,
    intentUntil: 0,
    intentSentAt: 0, // allow-intent を送った時刻（確認期限の起点。応答の受信時刻ではない）
  };
}
// コンテナ名は画面遷移ごとに一意（screenSeq は単調増加で、同一アプリセッション内で再利用しない）。最大 16 文字。
export const listName = (s) => `${s.tag}${s.screenSeq}`;
// リスト容器の ID も画面ごとに変える（フォーカスの持ち越しを避けるため。2〜9 を循環）。
export const listId = (s) => 2 + (s.screenSeq % 8);
export const hasList = (s) => s.phase === 'request' || s.phase === 'confirm' || (s.phase === 'unpaired' && s.cloud);
export const requestItems = (s) => (s.cloud ? ITEMS.requestCloud : ITEMS.request);
// 要求の期限は、状態取得の「送信時刻」（basis）+ 残り時間 で計算する（受信時刻より前なので、サーバーより遅くならない）。
// 待機時間の表示だけは受信時刻を使う。絶対時刻（サーバーの now）は使わない（端末間の時計差の影響を受けない）。
function currentFromView(view, now) {
  const c = view && view.current;
  if (!c) return null;
  const expiresAt = (view.basis ?? view.receivedAt) + c.remaining_ms;
  if (now >= expiresAt) return null;
  return { id: c.id, fp: c.fp, tool_name: c.tool_name, target: c.target, test: c.test === true, startedAt: view.receivedAt - c.waited_ms, expiresAt };
}
function enterRequest(s, cur) {
  return { ...s, phase: 'request', lock: cur, confirm: null, notice: null, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
// 次に扱う要求を選ぶ（待機・結果・通知が終わった後）。
function settle(s, now) {
  const cur = currentFromView(s.view, now);
  if (cur && !(s.demo && s.sent)) return enterRequest({ ...s, sent: null }, cur); // デモは 1 件だけ: 決定後は古い一覧で再表示しない
  if (s.demo) {
    // デモの要求が終わった: 通信せずに未接続画面へ戻る。
    return { ...s, demo: false, phase: 'unpaired', view: null, lock: null, confirm: null, notice: null, sent: null, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
  }
  if (s.phase === 'idle') return s;
  return { ...s, phase: 'idle', lock: null, confirm: null, notice: null, sent: null, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
function toNotice(s, now, text, fx, cancelId) {
  if (cancelId) fx.push({ type: 'cancel', id: cancelId });
  return { ...s, phase: 'notice', lock: null, confirm: null, notice: { text, until: now + CONFIG.noticeMs }, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
function backToRequest(s, fx, message = '') {
  if (s.phase === 'intent' || s.phase === 'confirm') fx.push({ type: 'cancel', id: s.lock.id });
  return { ...s, phase: 'request', confirm: null, message, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
// 選択イベントを、画面の項目に対応づける（index による判定）。戻り値: 項目の index、null = 曖昧（無視）。
//  - index の欠落は 0（ホストはゼロ値を省略する。実機で確認済み）。整数でない・範囲外は null。
//  - 項目名が返った場合は、index の項目と完全一致しなければ null。
//  - Allow 系の項目（ALLOW_ITEMS）は、リストのクリック（source: 'list'）で、コンテナ名が現在の画面の名前と完全一致する
//    場合だけ返す（欠落・不一致・sysEvent は null）。描画確認と待機時間は呼び出し側で判定する。
export function resolveIndex(items, input, currentName) {
  const { index, name, container } = input;
  if (index !== undefined && !Number.isInteger(index)) return null;
  if (name !== undefined && typeof name !== 'string') return null;
  const idx = index === undefined ? 0 : index;
  if (idx < 0 || idx >= items.length) return null;
  if (name !== undefined && name !== items[idx]) return null;
  if (ALLOW_ITEMS.has(items[idx])) {
    if (input.source !== 'list') return null;
    if (!(typeof currentName === 'string' && currentName.length > 0 && container === currentName)) return null;
  }
  return idx;
}
// 401: 保存済みのセッションを破棄して「未接続」へ（自動で承認しない）。
function unauthorized(s, fx) {
  if (s.phase === 'intent' || s.phase === 'confirm') fx.push({ type: 'cancel', id: s.lock.id });
  fx.push({ type: 'clear_session' });
  const message = s.cloud ? 'Session ended.' : 'Session expired.\nPair again from the admin page.';
  return { ...s, phase: 'unpaired', demo: false, message, lock: null, confirm: null, notice: null, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
// ---- 決定の送信（G2・スマートフォン共通。常に lock から作る）----
function sendDeny(s, fx) {
  fx.push({ type: 'decide', epoch: s.epoch + 1, id: s.lock.id, fp: s.lock.fp, decision: 'deny' });
  return { ...s, phase: 'sending', epoch: s.epoch + 1, sent: { id: s.lock.id, decision: 'deny' }, message: '', screenSeq: s.screenSeq + 1, lastDecisionAt: s.nowHint };
}
function sendDefer(s, fx) {
  fx.push({ type: 'defer', epoch: s.epoch + 1, id: s.lock.id, fp: s.lock.fp });
  return { ...s, phase: 'sending', epoch: s.epoch + 1, sent: { id: s.lock.id, decision: 'defer' }, message: '', screenSeq: s.screenSeq + 1, lastDecisionAt: s.nowHint };
}
function sendIntent(s, now, fx) {
  fx.push({ type: 'intent', epoch: s.epoch + 1, id: s.lock.id, fp: s.lock.fp });
  return { ...s, phase: 'intent', epoch: s.epoch + 1, intentUntil: now + CONFIG.intentTimeoutMs, intentSentAt: now, message: '', screenSeq: s.screenSeq + 1 };
}
function sendAllow(s, fx) {
  fx.push({ type: 'decide', epoch: s.epoch + 1, id: s.lock.id, fp: s.lock.fp, decision: 'allow', nonce: s.confirm.nonce });
  return { ...s, phase: 'sending', epoch: s.epoch + 1, confirm: null, sent: { id: s.lock.id, decision: 'allow' }, screenSeq: s.screenSeq + 1, lastDecisionAt: s.nowHint };
}
function startGuard(s, action, fx) {
  fx.push({ type: 'later', ms: CONFIG.doubleGuardMs, event: { type: 'guard_done', epoch: s.epoch } });
  return { ...s, guard: { action, epoch: s.epoch, seq: s.screenSeq } };
}
function startDemoState(s, fx) {
  fx.push({ type: 'demo_start' });
  return { ...s, demo: true, phase: 'booting', view: null, failures: 0, lock: null, confirm: null, notice: null, sent: null, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
}
// スマートフォン画面の操作。表示時点の画面世代（seq）と一致し、画面の表示から待機時間が経過した場合だけ受け付ける。
//   action: 'allow' | 'deny' | 'defer' | 'confirm' | 'back' | 'demo'
export function phoneArmed(s, now) {
  if (s.phase === 'request') return now - s.shownAt >= CONFIG.requestArmMs;
  if (s.phase === 'confirm') return now - s.shownAt >= CONFIG.confirmArmMs && !!s.confirm && now < s.confirm.until;
  return false;
}
function phoneInput(s, inp, now, fx) {
  if (inp.seq !== s.screenSeq) return { s, trace: 'phone:stale' };
  if (s.guard) return { s, trace: 'phone:guard-pending' };
  const a = inp.action;
  if (s.phase === 'request') {
    if (a === 'allow') {
      if (now >= s.lock.expiresAt) return { s, trace: 'phone:expired' }; // tick が期限切れの画面へ移す（G2 の guard_done と同じ条件）
      if (!phoneArmed(s, now)) return { s, trace: 'phone:not-armed' };
      return { s: sendIntent(s, now, fx), trace: 'phone:intent' };
    }
    if (a === 'deny') return { s: sendDeny(s, fx), trace: 'phone:deny' };
    if (a === 'defer' && s.cloud) return { s: sendDefer(s, fx), trace: 'phone:defer' }; // ローカルモードには Use PC が無い
    return { s, trace: 'phone:ignored' };
  }
  if (s.phase === 'confirm') {
    if (a === 'back') return { s: backToRequest(s, fx), trace: 'phone:back' };
    if (a === 'confirm') {
      if (now >= s.confirm.until) return { s: backToRequest(s, fx, CONFIRM_EXPIRED_MSG), trace: 'phone:confirm-expired' };
      if (!phoneArmed(s, now)) return { s, trace: 'phone:not-armed' };
      return { s: sendAllow(s, fx), trace: 'phone:confirm' };
    }
    return { s, trace: 'phone:ignored' };
  }
  if (s.phase === 'unpaired' && s.cloud && a === 'demo') return { s: startDemoState(s, fx), trace: 'phone:demo' };
  return { s, trace: `phone:ignored-${s.phase}` };
}
export function reduce(state, ev, now) {
  const fx = [];
  let s = { ...state, nowHint: now }; // 補助関数が時刻を参照するため（戻り値には残さない）
  let trace = ''; // 入力の判定結果（診断ログ用。認証情報を含めない）
  switch (ev.type) {
    case 'pair_ok':
      s = { ...s, demo: false, view: null, phase: 'booting', failures: 0, lock: null, confirm: null, message: '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
      break;
    case 'pair_fail':
      s = { ...s, demo: false, view: null, notice: null, sent: null, phase: 'unpaired', message: ev.message || '', epoch: s.epoch + 1, screenSeq: s.screenSeq + 1, lock: null, confirm: null };
      break;
    case 'poll_ok': {
      const basis = Number.isFinite(ev.sentAt) && ev.sentAt <= now ? ev.sentAt : now;
      s = { ...s, failures: 0, view: { ...ev.view, receivedAt: now, basis } };
      if (s.phase === 'disconnected') {
        // 復帰。確認状態は復元しない。
        const last = ev.view.last;
        if (s.sent && last && last.id === s.sent.id) s = { ...s, phase: 'result', resultUntil: now + 4000, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
        else s = settle(s, now);
        break;
      }
      if (s.phase === 'booting' || s.phase === 'idle') {
        s = settle(s, now);
        break;
      }
      if (s.phase === 'request' || s.phase === 'intent' || s.phase === 'confirm') {
        const cur = currentFromView(s.view, now);
        if (cur && cur.id === s.lock.id && cur.fp === s.lock.fp) s = { ...s, lock: { ...s.lock, expiresAt: cur.expiresAt, startedAt: cur.startedAt } };
        else s = toNotice(s, now, CLOSED_TEXT, fx, s.phase === 'request' ? null : s.lock.id);
        break;
      }
      if (s.phase === 'result' && s.sent && s.sent.ok === false && s.sent.status === 0 && s.sent.code !== 'not_sent' && !s.sent.resolved) {
        // 送信後に応答が失われた: 状態を再取得して確定する（承認されていないと断定しない）。
        const last = ev.view.last;
        const cur = currentFromView(s.view, now);
        if (last && last.id === s.sent.id) s = { ...s, sent: { ...s.sent, resolved: true }, resultUntil: Math.max(s.resultUntil, now + CONFIG.resultHoldMs) };
        else if (cur && cur.id === s.sent.id) s = { ...s, sent: { ...s.sent, notRecorded: true, resolved: true }, resultUntil: now + CONFIG.resultFinalHoldMs };
        else s = { ...s, sent: { ...s.sent, checked: true } };
        break;
      }
      if (s.phase === 'result' && s.sent) {
        const last = ev.view.last;
        if (last && last.id === s.sent.id && last.status !== 'allowed' && last.status !== 'denied') {
          s = { ...s, resultUntil: Math.min(s.resultUntil, now + CONFIG.resultFinalHoldMs) };
        }
      }
      break;
    }
    case 'poll_fail': {
      if (ev.status === 401) {
        s = unauthorized(s, fx);
        break;
      }
      const failures = s.failures + 1;
      s = { ...s, failures };
      if (failures >= CONFIG.failuresToDisconnect && s.phase !== 'disconnected' && s.phase !== 'unpaired') {
        if (s.phase === 'intent' || s.phase === 'confirm') fx.push({ type: 'cancel', id: s.lock.id });
        s = { ...s, phase: 'disconnected', lock: null, confirm: null, notice: null, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
      }
      break;
    }
    case 'rendered': {
      // ホストが描画（作成・再構築）の成功を返した画面。Allow 系の入力はこの確認の後でだけ受け付ける。
      if (typeof ev.name !== 'string') break;
      if (ev.name === listName(s) && s.renderedList === ev.name) break; // 同じ画面の重複通知では待機を延長しない
      s = { ...s, renderedList: ev.name };
      if (s.phase === 'confirm' && ev.name === listName(s)) {
        s = { ...s, confirm: { ...s.confirm, armedAt: now + CONFIG.confirmArmMs } };
      }
      if (s.phase === 'request' && ev.name === listName(s)) s = { ...s, requestArmedAt: now + CONFIG.requestArmMs };
      break;
    }
    case 'suspend': // 画面が非表示になった。確認状態と保留中の Allow 系は持ち越さない。
      s = { ...s, guard: null };
      if (s.phase === 'intent' || s.phase === 'confirm') s = backToRequest(s, fx);
      break;
    case 'tick': {
      if (s.phase === 'request' || s.phase === 'intent' || s.phase === 'confirm') {
        if (now >= s.lock.expiresAt) {
          s = toNotice(s, now, 'Request expired.\nNo automatic approval.\nKiro shows its normal prompt.', fx, s.phase === 'request' ? null : s.lock.id);
        } else if (s.phase === 'confirm' && now >= s.confirm.until) {
          s = backToRequest(s, fx, CONFIRM_EXPIRED_MSG); // 要求が有効なら、Allow から再確認できる
        } else if (s.phase === 'intent' && now >= s.intentUntil) {
          s = backToRequest(s, fx, 'No response. Try again.'); // 遅れて届く intent_ok は epoch 不一致で破棄され、取消される
        }
      } else if (s.phase === 'notice' && now >= s.notice.until) s = settle(s, now);
      else if (s.phase === 'result' && now >= s.resultUntil) s = settle(s, now);
      break;
    }
    case 'input': {
      const inp = ev.input;
      if (!inp || inp.kind === 'other') {
        trace = 'ignored:other';
        break;
      }
      // 短時間の連続入力・重複イベントを無視する（無視した入力も時刻を更新し、連打を吸収する）。
      // quiet: 直前の入力から quietMs 以上空いた「単独のタップ」か（G2 の Allow 系だけが要求する。連打の途中では確定しない）。
      const quiet = now - s.lastInputAt >= CONFIG.quietMs;
      const tooSoon = now - s.lastInputAt < CONFIG.inputDedupeMs;
      // ダブルタップは、保留中の Allow 系を取り消すために、間隔にかかわらず受け付ける。
      if (tooSoon && !(inp.kind === 'double' && s.guard)) {
        s = { ...s, lastInputAt: now };
        trace = 'ignored:too-soon';
        break;
      }
      s = { ...s, lastInputAt: now };
      if (inp.kind === 'stop') {
        trace = 'ignored:stop';
        break;
      }
      if (inp.kind === 'phone') {
        ({ s, trace } = phoneInput(s, inp, now, fx));
        break;
      }
      if (s.guard) {
        // Allow 系の保留中: ダブルタップなら取り消す（要求画面 = 終了確認、確認画面 = 戻る）。それ以外は無視。
        if (inp.kind === 'double') {
          const g = s.guard;
          s = { ...s, guard: null };
          if (g.action === 'confirm' && s.phase === 'confirm') {
            s = backToRequest(s, fx);
            trace = 'guard:double-back';
          } else {
            fx.push({ type: 'exit' });
            trace = 'guard:double-exit';
          }
        } else trace = 'ignored:guard-pending';
        break;
      }
      if (hasList(s)) {
        // 古い画面のリストからの入力は受け付けない。
        if (inp.container !== undefined && inp.container !== listName(s)) {
          trace = 'ignored:stale-container';
          break;
        }
      }
      const rendered = s.renderedList === listName(s);
      if (s.phase === 'request') {
        if (inp.kind === 'double') {
          if (now - s.lastDecisionAt < CONFIG.exitSuppressMs) {
            trace = 'ignored:exit-suppressed'; // 決定の直後（連打の続き）は終了確認を出さない
            break;
          }
          fx.push({ type: 'exit' }); // ルートページ: システムの終了確認を出す（承認は送らない）
          trace = 'exit';
          break;
        }
        if (inp.kind !== 'select') {
          trace = 'ignored:not-select';
          break;
        }
        const items = requestItems(s);
        const idx = resolveIndex(items, inp, listName(s));
        const item = idx === null ? null : items[idx];
        if (item === 'Allow') {
          if (!rendered) {
            trace = 'ignored:not-rendered';
            break;
          }
          if (now < s.requestArmedAt) {
            trace = 'ignored:not-armed';
            break;
          }
          if (!quiet) {
            trace = 'ignored:not-quiet';
            break;
          }
          s = startGuard(s, 'intent', fx);
          trace = 'guard:intent';
        } else if (item === 'Deny') {
          s = sendDeny(s, fx);
          trace = 'deny';
        } else if (item === 'Use PC') {
          s = sendDefer(s, fx);
          trace = 'defer';
        } else trace = 'ignored:ambiguous';
        break;
      }
      if (s.phase === 'confirm') {
        if (inp.kind === 'double') {
          s = backToRequest(s, fx);
          trace = 'back';
          break;
        }
        if (inp.kind !== 'select') {
          trace = 'ignored:not-select';
          break;
        }
        if (now >= s.confirm.until) {
          // tick より先に押下が届いた場合も、期限を過ぎた確定は送らない。
          s = backToRequest(s, fx, CONFIRM_EXPIRED_MSG);
          trace = 'ignored:confirm-expired';
          break;
        }
        const idx = resolveIndex(ITEMS.confirm, inp, listName(s));
        const item = idx === null ? null : ITEMS.confirm[idx];
        if (item === 'Back') {
          s = backToRequest(s, fx);
          trace = 'back';
        } else if (item === 'Confirm Allow') {
          if (!rendered || now < s.confirm.armedAt) {
            trace = rendered ? 'ignored:not-armed' : 'ignored:not-rendered';
            break;
          }
          if (!quiet) {
            trace = 'ignored:not-quiet';
            break;
          }
          s = startGuard(s, 'confirm', fx);
          trace = 'guard:confirm';
        } else trace = 'ignored:ambiguous';
        break;
      }
      if (s.phase === 'unpaired' && s.cloud && inp.kind === 'select') {
        // 未接続画面の "Try demo"（単一項目。コンテナ名の一致が必須）。通信はしない。
        if (inp.container === listName(s) && resolveIndex(ITEMS.unpaired, inp, listName(s)) === 0) {
          s = startDemoState(s, fx);
          trace = 'demo';
        } else trace = 'ignored:ambiguous';
        break;
      }
      // 終了確認（ダブルタップ）: 待機・未接続・起動中・通信切断の画面と要求画面（上）で出す。
      // 送信中・確認開始中・結果・通知の画面と、決定の直後 exitSuppressMs の間は出さない（連打の続きで終了しない）。
      // 結果・通知の画面は数秒で待機画面に戻る。
      if (inp.kind === 'double' && (s.phase === 'idle' || s.phase === 'booting' || s.phase === 'unpaired' || s.phase === 'disconnected')) {
        if (now - s.lastDecisionAt < CONFIG.exitSuppressMs) trace = 'ignored:exit-suppressed';
        else {
          fx.push({ type: 'exit' });
          trace = 'exit';
        }
      } else if (inp.kind === 'double') trace = `ignored:exit-suppressed-${s.phase}`;
      else trace = `ignored:phase-${s.phase}`;
      break;
    }
    case 'guard_done': {
      // ダブルタップ保留の終了。保留した画面（epoch・画面世代）のままで、条件が今も満たされる場合だけ実行する。
      const g = s.guard;
      if (!g || g.epoch !== ev.epoch || g.seq !== s.screenSeq) {
        trace = 'guard:stale';
        break;
      }
      s = { ...s, guard: null };
      if (g.action === 'intent' && s.phase === 'request' && s.lock && now < s.lock.expiresAt) {
        s = sendIntent(s, now, fx);
        trace = 'intent';
      } else if (g.action === 'confirm' && s.phase === 'confirm' && s.lock && s.confirm) {
        if (now >= s.confirm.until) {
          s = backToRequest(s, fx, CONFIRM_EXPIRED_MSG);
          trace = 'ignored:confirm-expired';
        } else {
          s = sendAllow(s, fx);
          trace = 'confirm';
        }
      } else trace = 'guard:dropped';
      break;
    }
    case 'intent_ok': {
      if (ev.epoch !== s.epoch || s.phase !== 'intent' || !s.lock || s.lock.id !== ev.id) {
        fx.push({ type: 'cancel', id: ev.id }); // 古い応答。ナンスは使わず、取り消す。
        break;
      }
      const ttl = Number(ev.expiresInMs);
      if (!Number.isFinite(ttl) || ttl <= 0) {
        s = backToRequest(s, fx, 'Confirmation unavailable.');
        break;
      }
      // 保守的な確認期限: intent の送信時刻を起点にし（サーバーの発行はそれより後）、安全余裕を引く。
      // 要求の期限（これも送信時刻基準）からも同じ余裕を引く。受信時刻・サーバーの絶対時刻は使わない。
      const until = Math.min(
        s.intentSentAt + Math.min(ttl, CONFIG.confirmWindowMs) - CONFIG.confirmMarginMs,
        s.lock.expiresAt - CONFIG.confirmMarginMs,
      );
      if (until - now < CONFIG.confirmMinUsableMs) {
        s = backToRequest(s, fx, 'Not enough time to confirm.');
        break;
      }
      // armedAt は描画成功（rendered）の確認から confirmArmMs 後に設定する。それまでは確定を受け付けない。
      s = { ...s, phase: 'confirm', confirm: { nonce: ev.nonce, until, armedAt: Infinity }, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
      break;
    }
    case 'intent_fail': {
      if (ev.epoch !== s.epoch || s.phase !== 'intent') break;
      if ([404, 409, 410, 422].includes(ev.status)) s = toNotice(s, now, CLOSED_TEXT, fx, null);
      else if (ev.status === 401) s = unauthorized(s, fx);
      else s = backToRequest(s, fx, 'Could not start confirmation.');
      break;
    }
    case 'decide_ok': {
      if (ev.epoch !== s.epoch || s.phase !== 'sending') break;
      s = { ...s, phase: 'result', sent: { ...s.sent, ok: true }, lock: null, resultUntil: now + CONFIG.resultHoldMs, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
      break;
    }
    case 'decide_fail': {
      if (ev.epoch !== s.epoch || s.phase !== 'sending') break;
      if (ev.status === 401) {
        s = unauthorized(s, fx);
        break;
      }
      const code = typeof ev.code === 'string' ? ev.code : undefined;
      // サーバーでナンスの期限切れと判定された場合: 理由を示し、要求がまだ有効なら要求画面に戻して再確認できるようにする。
      if (ev.status === 403 && code === 'confirmation_expired' && s.sent.decision === 'allow' && s.lock && now < s.lock.expiresAt) {
        s = { ...s, phase: 'request', confirm: null, sent: null, message: CONFIRM_EXPIRED_MSG, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
        break;
      }
      s = { ...s, phase: 'result', sent: { ...s.sent, ok: false, status: ev.status, code, unknown: ev.status === 0 }, lock: null, resultUntil: now + CONFIG.resultHoldMs, epoch: s.epoch + 1, screenSeq: s.screenSeq + 1 };
      break;
    }
    default:
      break;
  }
  // 画面が変わったら: 表示時刻を記録し（スマートフォン操作の待機の起点）、保留中の Allow 系と要求画面の待機を無効にする。
  if (s.screenSeq !== state.screenSeq) s = { ...s, shownAt: now, requestArmedAt: Infinity, guard: s.guard && s.guard.seq === s.screenSeq ? s.guard : null };
  const { nowHint, ...out } = s;
  return { state: out, effects: fx, trace };
}
