// スマートフォン画面の承認表示（純粋関数。DOM・SDK・通信には依存しない）。
// 本文は G2 と同じ render() の文言を使い、ボタンは状態機械の phone 入力（action + 表示時点の画面世代 seq）に対応する。
// Allow / Confirm Allow は、状態機械の待機時間（phoneArmed）が過ぎるまで無効にする。押下は状態機械が改めて検証する。
import { render } from './screens.js';
import { phoneArmed } from './state.js';
import { CONFIG } from './config.js';

const LABEL = { allow: 'Allow', deny: 'Deny', defer: 'Use PC', confirm: 'Confirm Allow', back: 'Back', demo: 'Try demo' };

// 戻り値: { visible, text, buttons: [{ action, label, enabled, seq }], hint, rearmInMs }
//   rearmInMs: 無効なボタンが有効になるまでの時間（再描画の予約用）。不要なら null。
export function phoneView(s, now) {
  if (!s.cloud) return { visible: false, text: '', buttons: [], hint: '', rearmInMs: null };
  const spec = render(s, now);
  const seq = s.screenSeq;
  const btn = (action, enabled = true) => ({ action, label: LABEL[action], enabled, seq });
  let buttons = [];
  let hint = '';
  let rearmInMs = null;
  if (s.phase === 'request') {
    const armed = phoneArmed(s, now) && now < s.lock.expiresAt;
    buttons = [btn('allow', armed), btn('deny'), btn('defer')];
    hint = 'Allow opens a confirmation step. Nothing is approved until you confirm.';
    if (!armed && now < s.lock.expiresAt) rearmInMs = Math.max(0, s.shownAt + CONFIG.requestArmMs - now);
  } else if (s.phase === 'confirm') {
    const armed = phoneArmed(s, now);
    buttons = [btn('confirm', armed), btn('back')];
    hint = 'Confirm Allow sends Allow for this request to your PC.';
    if (!armed && s.confirm && now < s.confirm.until) rearmInMs = Math.max(0, s.shownAt + CONFIG.confirmArmMs - now);
  } else if (s.phase === 'unpaired') {
    buttons = [btn('demo')];
    hint = 'Try demo shows the screens with sample data. Nothing is sent.';
  }
  return { visible: true, text: spec.text, buttons, hint, rearmInMs };
}
