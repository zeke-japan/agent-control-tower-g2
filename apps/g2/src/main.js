// 起動、SDK の入出力、通信の組み立て。状態遷移は state.js、表示内容は screens.js に分離している。
import {
  waitForEvenAppBridge,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  ListContainerProperty,
  ListItemContainerProperty,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk';
import { CONFIG } from './config.js';
import { initialState, reduce, listName, requestItems, ITEMS } from './state.js';
import { render, paintPlan } from './screens.js';
import { classifyEvent, describeEvent } from './input.js';
import { createClient, takePairingCode } from './client.js';
import { API_ORIGIN, CLOUD } from './mode.js';
import { createStorage, createMemoryStorage } from './storage.js';
import { createDemoClient } from './demo.js';
import { runEffect, selectClient } from './effects.js';
import { normalizeCode, pairErrorMessage, BAD_FORMAT_MSG } from './pairing.js';
import { phoneView } from './phone-view.js';
const $ = (id) => document.getElementById(id);
const preview = new URLSearchParams(location.search).has('preview'); // ブラウザ単体の確認用（Even アプリ・G2 なし）
// クラウドモードは <origin>/v1/*（トークンは Even Hub のストレージに保存）、ローカルモードは同一 origin の /g2-api/*（トークンはメモリのみ）。
let storage = null; // クラウドモードで bridge 取得後に設定する
let client = createClient();
let demoClient = null;
// 状態機械の時計は単調増加の performance.now()（端末の時計の変更・NTP 補正の影響を受けない）。
// サーバーとは絶対時刻をやり取りせず、相対時間（残り ms）だけを使う。
const clock = () => performance.now();
// アプリセッションごとの接頭辞（コンテナ名を別セッションとも重複させない）。秘密ではない。'k' + 英数字 4 文字。
const sessionTag = 'k' + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => (b % 36).toString(36)).join('');
let state = initialState(sessionTag, { cloud: CLOUD });
let bridge = null;
let stopped = false;
let pollTimer = null;
const logs = [];
function log(line) {
  logs.push(`${new Date().toLocaleTimeString()} ${line}`);
  if (logs.length > 20) logs.shift();
  $('log').textContent = logs.join('\n');
  console.info('[g2]', line); // 認証情報は含まれない
}
function setStatus(t) {
  $('status').textContent = t;
}
const activeClient = () => selectClient(state, client, demoClient);
function run(fx) {
  runEffect(fx, {
    client: activeClient(),
    dispatch,
    exit: () => {
      if (bridge) bridge.shutDownPageContainer(1); // 終了確認ダイアログ（ルートページでは必須）
    },
    startDemo: () => {
      demoClient = createDemoClient({ now: clock }); // 通信なし
      setStatus('Demo (nothing is sent)');
      renderPhone();
      void pollOnce();
    },
    clearSession: () => {
      void client.clear().then(renderPhone);
      setStatus('Not connected');
      renderPhone();
    },
  });
}
function dispatch(ev) {
  if (stopped) return '';
  const r = reduce(state, ev, clock());
  state = r.state;
  for (const fx of r.effects) run(fx);
  renderApproval();
  void paint();
  return r.trace;
}
// ---- スマートフォン画面の承認操作（G2 と同じ状態機械に phone 入力として渡す。G2 の接続には依存しない）----
let approvalKey = '';
let rearmTimer = null;
function renderApproval() {
  if (!CLOUD) return;
  const v = phoneView(state, clock());
  $('approval').hidden = !v.visible;
  $('approval-text').textContent = v.text;
  $('approval-hint').textContent = v.hint;
  const key = JSON.stringify(v.buttons);
  if (key !== approvalKey) {
    approvalKey = key;
    const box = $('approval-buttons');
    box.replaceChildren(
      ...v.buttons.map((b) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = b.label;
        el.dataset.action = b.action;
        el.disabled = !b.enabled;
        el.addEventListener('click', () => {
          const phase = state.phase;
          const trace = dispatch({ type: 'input', input: { kind: 'phone', action: b.action, seq: b.seq } });
          log(`phone -> ${b.action} [${phase}] => ${trace || 'none'}`);
        });
        return el;
      }),
    );
  }
  clearTimeout(rearmTimer);
  if (v.rearmInMs !== null) rearmTimer = setTimeout(renderApproval, v.rearmInMs + 20);
}
// ---- 描画（直列化。構造が変わるときだけ再構築し、それ以外は本文のみ更新する）----
let painting = false;
let dirty = false;
let created = false;
// グラスの画面（起動ページ）を作れなかった場合（グラス未接続など）: 毎回は再試行せず、接続の通知か一定間隔で再試行する。
// その間もスマートフォン画面では承認できる（状態機械は G2 の描画に依存しない）。
const PHONE_MODE_MSG = 'Glasses not connected. You can approve on this phone.';
const REOPEN_MSG = 'Glasses connected, but the app could not open there. Close and reopen Agent Control Tower on the glasses. You can approve on this phone.';
let createRetryAt = 0;
let failuresSinceConnect = 0;
let glassesConnected = null; // true / false / null（不明）
let lastKey = '';
let lastText = '';
function pageOf(spec) {
  const text = new TextContainerProperty({
    xPosition: 0,
    yPosition: 0,
    width: 576,
    height: spec.list ? 170 : 288,
    borderWidth: 0,
    paddingLength: 4,
    containerID: 1,
    containerName: 'info',
    content: spec.text,
    isEventCapture: spec.list ? 0 : 1,
    zOrderIndex: 1,
  });
  if (!spec.list) return { containerTotalNum: 1, textObject: [text] };
  const list = new ListContainerProperty({
    xPosition: 0,
    yPosition: 172,
    width: 576,
    height: 116,
    borderWidth: 1,
    borderColor: 5,
    borderRadius: 4,
    paddingLength: 2,
    containerID: spec.list.id,
    containerName: spec.list.name,
    itemContainer: new ListItemContainerProperty({ itemCount: spec.list.items.length, itemWidth: 566, isItemSelectBorderEn: 1, itemName: spec.list.items }),
    isEventCapture: 1,
    zOrderIndex: 2,
  });
  return { containerTotalNum: 2, textObject: [text], listObject: [list] };
}
async function paint() {
  dirty = true;
  if (painting || stopped) return;
  painting = true;
  try {
    while (dirty && !stopped) {
      dirty = false;
      const spec = render(state, clock());
      $('preview').textContent = spec.text + (spec.list ? `\n[${spec.list.items.join(' | ')}]` : '');
      let structural = false;
      if (bridge) {
        const plan = paintPlan({ created, lastKey, lastText }, spec);
        if (plan === 'create') {
          if (clock() < createRetryAt) continue; // 再試行の待ち（接続の通知があれば即時に再試行する）
          const code = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(pageOf(spec)));
          if (code !== 0) {
            createRetryAt = clock() + CREATE_RETRY_MS;
            if (glassesConnected === true) failuresSinceConnect++;
            setStatus(glassesConnected === true && failuresSinceConnect >= 2 ? REOPEN_MSG : PHONE_MODE_MSG);
            log(`glasses page not created (code ${code}); phone mode`);
            continue;
          }
          created = true;
          failuresSinceConnect = 0;
          setStatus(client.hasSession() ? 'Connected' : 'Not connected');
          structural = true;
        } else if (plan === 'rebuild') {
          if (!(await bridge.rebuildPageContainer(new RebuildPageContainer(pageOf(spec))))) throw new Error('G2 page rebuild failed');
          structural = true;
        } else if (plan === 'text') {
          // 本文だけの更新（確認画面の 1 秒ごとの残り時間など）。失敗してもリストは再構築せず、本文の更新を再試行する。
          if (!(await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'info', content: spec.text })))) {
            lastText = null;
            throw new Error('G2 text update failed');
          }
        }
      } else if (spec.key !== lastKey) structural = true; // ブラウザ確認モード（描画先はこのページのみ）
      lastKey = spec.key;
      lastText = spec.text;
      // ホストが作成・再構築の成功を返したリスト画面だけを「描画済み」として通知する。
      // 失敗時はここに来ないため、その画面では Allow 系の入力を受け付けない（Deny / Back は受け付ける）。
      if (structural && spec.list) dispatch({ type: 'rendered', name: spec.list.name });
    }
  } catch (e) {
    setStatus(e.message); // 次の dispatch（1 秒ごとの tick を含む）で再試行する
    if (e.message !== 'G2 text update failed') lastKey = ''; // 構造の失敗だけ再構築をやり直す
  } finally {
    painting = false;
  }
}
// ---- 通信 ----
async function pollOnce() {
  const sentAt = clock(); // 要求の期限は送信時刻を起点に計算する（保守的）
  const c = activeClient();
  try {
    const view = await c.state();
    if (c !== activeClient()) return; // 応答の間にデモへ入った・出た場合は破棄する
    dispatch({ type: 'poll_ok', view, sentAt });
  } catch (e) {
    if (c !== activeClient()) return;
    dispatch({ type: 'poll_fail', status: (e && e.status) || 0 });
  }
}
function schedulePoll() {
  clearTimeout(pollTimer);
  if (stopped) return;
  pollTimer = setTimeout(async () => {
    if (state.phase !== 'unpaired') await pollOnce();
    schedulePoll();
  }, CONFIG.pollMs);
}
async function pairFromUrl() {
  const code = takePairingCode(); // 取得と同時にアドレスバーから削除する
  if (!code) return dispatch({ type: 'pair_fail', message: 'Open the pairing link from your PC.' });
  try {
    await client.pair(code);
    dispatch({ type: 'pair_ok' });
    await pollOnce();
    setStatus('Connected');
  } catch (e) {
    const status = (e && e.status) || 0;
    const message = status === 401 ? 'Pairing code is invalid or expired.\nIssue a new one.' : status === 429 ? 'Too many attempts.\nWait a minute.' : 'Cannot reach the relay.';
    dispatch({ type: 'pair_fail', message });
    setStatus(message.split('\n')[0]);
  }
}
// ---- クラウドモード: 保存済みセットアップの復元と、電話ページでのペアリング ----
const phoneMsg = (t, kind = '') => {
  $('pair-msg').textContent = t;
  $('pair-msg').dataset.kind = kind;
};
function renderPhone() {
  if (!CLOUD) return;
  const connected = client.hasSession();
  const inDemo = state.demo;
  $('pair-box').hidden = connected;
  $('connected-box').hidden = !connected;
  if (connected) $('connected-msg').textContent = `Connected to ${client.label() || 'your PC'} \u2014 check your PC shows the same name.`;
  $('demo-note').hidden = !inDemo;
}
async function restoreSession() {
  try {
    if (await client.load()) {
      dispatch({ type: 'pair_ok' });
      renderPhone();
      await pollOnce();
      setStatus('Connected');
      return;
    }
    dispatch({ type: 'pair_fail', message: '' });
  } catch {
    dispatch({ type: 'pair_fail', message: 'Could not read saved setup.' });
    phoneMsg('Could not read the saved connection on this phone. Enter a new code.', 'error');
  }
  setStatus('Not connected');
  renderPhone();
}
async function connectFromPhone() {
  const code = normalizeCode($('code').value);
  if (!code) return phoneMsg(BAD_FORMAT_MSG, 'error');
  $('connect').disabled = true;
  phoneMsg('Connecting...');
  try {
    await client.pair(code);
    $('code').value = '';
    phoneMsg('');
    dispatch({ type: 'pair_ok' });
    renderPhone();
    setStatus('Connected');
    await pollOnce();
  } catch (e) {
    phoneMsg(pairErrorMessage(e), 'error');
    if (e && e.name === 'StorageError') dispatch({ type: 'pair_fail', message: 'Could not save. Try again.' });
  } finally {
    $('connect').disabled = false;
  }
}
async function disconnectFromPhone() {
  $('disconnect').disabled = true;
  const { revoked } = await client.disconnect(); // 失効に失敗しても、この端末の保存情報は消す
  $('disconnect').disabled = false;
  dispatch({ type: 'pair_fail', message: '' });
  renderPhone();
  setStatus('Not connected');
  phoneMsg(revoked ? 'Disconnected.' : 'Disconnected on this phone. The relay could not be reached, so run `npx agent-control-tower-g2 pair` on your PC to be sure.');
}
function wirePhone() {
  $('cloud-ui').hidden = false;
  $('connect').addEventListener('click', () => void connectFromPhone());
  $('code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void connectFromPhone();
  });
  $('disconnect').addEventListener('click', () => void disconnectFromPhone());
}
function onEvenEvent(event) {
  const input = classifyEvent(event, OsEventTypeList);
  const phase = state.phase;
  const trace = dispatch({ type: 'input', input });
  log(`${describeEvent(event, input)} [${phase}] => ${trace || 'none'}`);
}
function wireSim() {
  $('sim').hidden = false;
  for (const b of $('sim').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      const [kind, idx] = b.dataset.in.split(':');
      const input = kind === 'select' ? { kind, index: Number(idx), name: (state.phase === 'confirm' ? ITEMS.confirm : state.phase === 'unpaired' ? ITEMS.unpaired : requestItems(state))[Number(idx)], container: listName(state) } : { kind };
      const phase = state.phase;
      const trace = dispatch({ type: 'input', input });
      log(`sim -> ${kind}${idx !== undefined ? ` idx=${idx}` : ''} [${phase}] => ${trace || 'none'}`);
    });
  }
}
const CREATE_RETRY_MS = 5000;
function onDeviceStatus(status) {
  const t = status && status.connectType;
  if (t === 'connected') {
    glassesConnected = true;
    if (!created) {
      createRetryAt = 0; // 再接続: 起動ページの作成をすぐに再試行する
      lastKey = '';
      void paint();
    }
  } else if (t === 'disconnected' || t === 'connectionFailed') {
    glassesConnected = false;
    if (!created) setStatus(PHONE_MODE_MSG);
  }
}
async function start() {
  if (preview) {
    setStatus('Browser preview (no glasses)');
    wireSim();
  } else {
    setStatus('Waiting for the Even app bridge');
    bridge = await waitForEvenAppBridge();
    if (stopped) return;
    bridge.onEvenHubEvent(onEvenEvent);
    if (typeof bridge.onDeviceStatusChanged === 'function') bridge.onDeviceStatusChanged(onDeviceStatus);
    setStatus('Starting...');
  }
  if (CLOUD) {
    storage = bridge ? createStorage(bridge) : createMemoryStorage(); // 永続化は storage.js だけが行う
    client = createClient({ mode: 'cloud', base: API_ORIGIN, storage });
    wirePhone();
  }
  if (CONFIG.feedbackUrl) {
    $('feedback-url').textContent = CONFIG.feedbackUrl; // 文字として表示する（外部リンクの扱いは Even アプリに依存するため、リンクにしない）
    $('feedback').hidden = false;
  }
  setInterval(() => dispatch({ type: 'tick' }), 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') dispatch({ type: 'suspend' });
    else void pollOnce();
  });
  window.addEventListener('pagehide', () => {
    stopped = true;
    clearTimeout(pollTimer);
  });
  void paint(); // 起動直後に必ず何かを表示する（黒画面にしない）
  if (CLOUD) await restoreSession();
  else await pairFromUrl();
  schedulePoll();
}
start().catch((e) => setStatus(e.message));
