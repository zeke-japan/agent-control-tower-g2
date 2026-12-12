// 状態から G2 の表示内容を作る（純粋関数）。UI は英語。
// 保証: リストの先頭項目は常に Deny / Back。成功は「確認できたこと」だけを表示する。
import { CONFIG } from './config.js';
import { ITEMS, listName, listId, hasList, requestItems } from './state.js';
const width = (ch) => (ch.codePointAt(0) > 255 ? 2 : 1);
// 1 行 textCols 幅で折り返す（全角を 2 として数える）。
export function wrap(text, cols = CONFIG.textCols) {
  const lines = [];
  let line = '';
  let w = 0;
  for (const ch of String(text).replace(/\r/g, '')) {
    if (ch === '\n') {
      lines.push(line);
      line = '';
      w = 0;
      continue;
    }
    const size = width(ch);
    if (w + size > cols) {
      lines.push(line);
      line = '';
      w = 0;
    }
    line += ch;
    w += size;
  }
  lines.push(line);
  return lines;
}
// パスは '/' の直後で折り返す（途中で切れて読めなくならないように）。長すぎる区間だけは幅で折る。
export function wrapPath(path, cols = CONFIG.textCols) {
  const parts = String(path).split(/(?<=\/)/);
  const lines = [];
  let line = '';
  for (const part of parts) {
    if (line && wrap(line + part, cols).length > 1) {
      lines.push(line);
      line = '';
    }
    line += part;
  }
  if (line) lines.push(line);
  return lines.flatMap((l) => wrap(l, cols));
}
export const LIST_TEXT_LINES = 6;
const step = (ms) => Math.max(0, Math.floor(ms / 1000 / CONFIG.timeStepSec) * CONFIG.timeStepSec);
const shortId = (id) => String(id).slice(0, 4);
const requestTitle = (s, base, more = '') => (s.demo ? `DEMO - nothing is sent${more}` : s.lock.test ? `TEST - nothing will run${more}` : `${base}${more}`);
function requestLines(s, now, title) {
  const l = s.lock;
  const [first, ...rest] = wrapPath(l.target, CONFIG.textCols - 6);
  return [title, `Op: ${l.tool_name}`, `File: ${first}`, ...rest];
}
const DECISION_LABEL = { allow: 'Allow', deny: 'Deny', defer: 'Use PC' };
// 画面に出す前に、サーバー由来の文字列を ASCII の 1 行にする（制御文字・非 ASCII は ? に置換）。
const oneLine = (v, max = CONFIG.textCols) => {
  const t = String(v ?? '').replace(/[^\x20-\x7e]/g, '?').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};
// アイドル画面の通知行（最大 2 件。PC で待機中のものを先に）。
export function noticeLines(view) {
  const list = view && Array.isArray(view.notices) ? view.notices.filter((n) => n && typeof n === 'object') : [];
  const waiting = list.filter((n) => n.state === 'waiting_on_pc');
  const rest = list.filter((n) => n.state !== 'waiting_on_pc');
  return [...waiting, ...rest].slice(0, 2).map((n) => {
    const what = oneLine(n.display || n.kind || 'request', 24) || 'request';
    return oneLine(n.state === 'waiting_on_pc' ? `PC: ${what} (waiting)` : `PC: earlier: ${what}`);
  });
}
// 結果の表示。区別するもの: 送信前の障害（not_sent）、送信後の結果不明（応答が失われた。状態を再取得して確定する）、
// 中継が記録した、PC（Hook）が受け取った、期限切れ・PC 側で終了、他で決定済み。
// Kiro がツールを実行できたかどうかはここでは分からない（Kiro の画面で確認する）。
export function resultText(s) {
  const d = DECISION_LABEL[s.sent.decision] || 'Deny';
  if (s.demo && s.sent.ok === true) return `Demo: ${d} chosen.\nDemo: nothing was sent.`;
  const last = s.view && s.view.last && s.view.last.id === s.sent.id ? s.view.last : null;
  if (s.sent.ok === false) {
    if (s.sent.status === 0) {
      if (s.sent.code === 'not_sent') return `Not sent: no connection.\nNothing was sent from this device.\nDecide on your PC.`;
      if (last) return statusText(d, last, 'Connection problem, now checked:');
      if (s.sent.notRecorded) return `${d} was not recorded.\nNothing was approved by this device.`;
      if (s.sent.checked) return `Connection problem.\nResult of ${d} unknown.\nCheck Kiro on your PC.`;
      return `Connection problem.\nResult of ${d} not known yet.\nChecking...`;
    }
    if (s.sent.status === 403 && s.sent.code === 'confirmation_expired') return 'Confirmation expired.\nNothing was approved by this device.';
    const msg = {
      403: 'Confirmation was not accepted.\nNothing was approved by this device.',
      404: 'Request not found.\nNothing was approved by this device.',
      409: 'Already decided elsewhere.\nThis choice was not used.',
      410: 'Request closed or expired.\nNothing was approved by this device.\nKiro shows its normal prompt.',
      422: 'Request changed.\nNothing was sent.',
    }[s.sent.status];
    return msg || `Error ${s.sent.status}.\nNothing was approved by this device.`;
  }
  if (s.sent.decision === 'defer') return 'Use PC sent.\nDecide in Kiro on your PC.\nNothing was approved by this device.';
  return last ? statusText(d, last, '') : `${d} recorded by the relay.\nWaiting for your PC.`;
}
function statusText(d, last, prefix) {
  const p = prefix ? `${prefix}\n` : '';
  const st = last.status;
  if (st === 'consumed') return `${p}${d} received by your PC.\nCheck Kiro for the result.`;
  if (st === 'deferred') return `${p}Use PC recorded.\nDecide in Kiro on your PC.`;
  if (st === 'allowed' || st === 'denied') {
    if (last.expired) return `${p}${d} was not picked up in time.\nKiro shows its normal prompt.`;
    return `${p}${d} recorded by the relay.\nWaiting for your PC.`;
  }
  if (st === 'expired' || st === 'withdrawn') return `${p}Closed on your PC first.\nKiro shows its normal prompt.`;
  return `${p}${d} sent. Status unknown.\nCheck Kiro on your PC.`;
}
// 描画の方法を決める（純粋関数）。構造（key）が同じなら本文だけを更新し、リストを再構築しない。
//   prev: { created, lastKey, lastText }。本文の更新に失敗したときは lastText だけを捨て、次回も本文の更新で再試行する。
export function paintPlan(prev, spec) {
  if (!prev.created) return 'create';
  if (spec.key !== prev.lastKey) return 'rebuild';
  if (spec.text !== prev.lastText) return 'text';
  return 'none';
}
export function render(s, now) {
  const pending = s.view ? s.view.pending_count : 0;
  let text;
  let list = null;
  switch (s.phase) {
    case 'unpaired':
      if (s.cloud) {
        const lines = ['Not connected.', 'On your PC run:', 'npx agent-control-tower-g2 setup', 'Then enter the code on your phone.'];
        if (s.message) lines.push(...wrap(s.message).slice(0, 2));
        text = lines.join('\n');
        list = { id: listId(s), name: listName(s), items: ITEMS.unpaired };
        break;
      }
      text = `Not paired.\n${s.message || 'Open the pairing link from your PC.'}\n\nDouble-tap: exit`;
      break;
    case 'booting':
      text = 'Agent Control Tower\nConnecting...';
      break;
    case 'idle':
      if (s.cloud) {
        const notes = noticeLines(s.view);
        text = ['Agent Control Tower', `Pending: ${pending}`, ...(notes.length ? notes : ['No request.']), '', 'Double-tap: exit'].join('\n');
        break;
      }
      text = `Agent Control Tower\nPending: ${pending}\nNo request.\n\nDouble-tap: exit`;
      break;
    case 'request': {
      const more = pending > 1 ? ` (1 of ${pending})` : '';
      const lines = requestLines(s, now, requestTitle(s, 'Approval request', more));
      lines.push(`Waited ${step(now - s.lock.startedAt)}s / left ${step(s.lock.expiresAt - now)}s / ID ${shortId(s.lock.id)}`);
      if (s.message) lines.push(s.message);
      text = lines.join('\n');
      list = { id: listId(s), name: listName(s), items: requestItems(s) };
      break;
    }
    case 'intent':
      text = `Requesting confirmation...\nID ${shortId(s.lock.id)}\nNothing approved yet.`;
      break;
    case 'confirm': {
      const lines = requestLines(s, now, s.demo ? 'DEMO - Confirm ALLOW?' : s.lock.test ? 'TEST - Confirm ALLOW?' : 'Confirm ALLOW?');
      // 確認の残り時間は 1 秒刻み（切り捨て）。保守的な確認期限（confirm.until）から計算する。
      // 本文だけの更新（textContainerUpgrade）で、リストは再構築しない（フォーカスを保つ）。
      const left = Math.max(0, Math.floor((s.confirm.until - now) / 1000));
      lines.push(`ID ${shortId(s.lock.id)} / confirm within ${left}s`);
      text = lines.join('\n');
      list = { id: listId(s), name: listName(s), items: ITEMS.confirm };
      break;
    }
    case 'sending':
      text = `Sending ${DECISION_LABEL[s.sent.decision] || 'Deny'}...\nID ${shortId(s.sent.id)}`;
      break;
    case 'result':
      text = resultText(s);
      break;
    case 'notice':
      text = s.notice.text;
      break;
    case 'disconnected':
      text = 'Connection lost.\nNo automatic approval.\nReconnecting...\nUse the Kiro prompt on your PC.';
      if (s.cloud) text = 'Connection lost.\nNo automatic approval.\nReconnecting...\nUse the Kiro prompt on your PC.\n\nDouble-tap: exit';
      break;
    default:
      text = '';
  }
  // リスト画面の本文は 6 行まで（テキスト容器 170 px。実測で 7 行目は隠れる）。
  if (list) text = text.split('\n').slice(0, LIST_TEXT_LINES).join('\n');
  // 画面構造のキー。同じキーの間は textContainerUpgrade、変わったら rebuildPageContainer。
  const key = hasList(s) ? `list:${s.screenSeq}` : `text:${s.phase}`;
  return { key, text: text.slice(0, 900), list };
}
