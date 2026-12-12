'use strict';
// 管理画面。admin トークンは URL fragment から取り込み、メモリにのみ保持する
// （ブラウザの永続ストレージには保存しない）。取り込み後はアドレスバーから削除する。
// 表示は textContent のみを使い、HTML 文字列は組み立てない。
(() => {
  const POLL_MS = 2000;
  const m = /^#t=([0-9a-f]{64})$/.exec(location.hash);
  const token = m ? m[1] : null;
  history.replaceState(null, '', location.pathname);

  const $ = (id) => document.getElementById(id);
  let data = null;
  let fetchedAt = 0;
  let stopped = false;
  const inFlight = new Set();

  function say(text, isErr) {
    const el = $('msg');
    el.textContent = text;
    el.className = isErr ? 'err' : '';
  }

  async function api(path, method, body) {
    const res = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'omit',
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* 本文なし */
    }
    return { status: res.status, json };
  }

  const ERRORS = {
    already_decided: 'すでに処理済みです。',
    expired: '有効期限が切れています。',
    not_found: '要求が見つかりません（削除済み）。',
    unauthorized: '認証に失敗しました。サーバー起動時に表示された URL を開き直してください。',
  };

  async function decide(id, decision) {
    inFlight.add(id);
    render();
    try {
      const r = await api(`/api/requests/${id}/decision`, 'POST', { decision });
      if (r.status === 200) say(`${decision === 'allow' ? 'Allow' : 'Deny'} を登録しました（${id.slice(0, 8)}）。`, false);
      else say(ERRORS[r.json && r.json.error] || `失敗しました（HTTP ${r.status}）。`, true);
    } catch {
      say('サーバーに接続できません。', true);
    }
    inFlight.delete(id);
    await refresh();
  }

  function div(label, value) {
    const d = document.createElement('div');
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = label;
    d.append(k, document.createTextNode(value));
    return d;
  }

  const serverNow = () => data.now + (Date.now() - fetchedAt);
  const secs = (ms) => Math.max(0, Math.floor(ms / 1000));

  function render() {
    if (!data) return;
    $('count').textContent = String(data.pending_count);
    const box = $('pending');
    box.replaceChildren();
    for (const r of data.pending) {
      const card = document.createElement('div');
      card.className = 'card';
      card.append(
        div('操作内容', `${r.tool_name}（${r.capability}）`),
        div('承認対象', r.target),
        div('セッション', r.session),
        div('待機時間', `${secs(serverNow() - r.created_at)} 秒（残り ${secs(r.expires_at - serverNow())} 秒）`),
      );
      const busy = inFlight.has(r.id);
      for (const [label, cls, dec] of [['Allow', 'allow', 'allow'], ['Deny', 'deny', 'deny']]) {
        const b = document.createElement('button');
        b.className = cls;
        b.textContent = label;
        b.disabled = busy;
        b.addEventListener('click', () => decide(r.id, dec));
        card.append(b);
      }
      box.append(card);
    }
    const ul = $('recent');
    ul.replaceChildren();
    for (const r of data.recent) {
      let text;
      if (r.status === 'consumed') text = `${r.decision === 'allow' ? 'Allow' : 'Deny'}（Kiro に返却済み）`;
      else if (r.status === 'expired') text = '期限切れ';
      else text = `${r.decision === 'allow' ? 'Allow' : 'Deny'}（Hook 未取得）`;
      const li = document.createElement('li');
      li.textContent = `${new Date(r.created_at).toLocaleTimeString()} ${r.id.slice(0, 8)} ${r.target}: ${text}`;
      ul.append(li);
    }
  }

  async function refresh() {
    if (stopped) return;
    try {
      const r = await api('/api/requests', 'GET');
      if (r.status === 200) {
        data = r.json;
        fetchedAt = Date.now();
        render();
      } else if (r.status === 401) {
        stopped = true;
        say(ERRORS.unauthorized, true);
      } else {
        say(`取得に失敗しました（HTTP ${r.status}）。`, true);
      }
    } catch {
      say('サーバーに接続できません。', true);
    }
  }

  // G2 ペアリング（G2 が有効なときだけ表示）。URL は 1 回限り・短命。表示は textContent のみ。
  async function g2Status() {
    try {
      const r = await api('/api/g2/status', 'GET');
      if (r.status !== 200) return;
      $('g2').hidden = false;
      $('g2-sessions').textContent = String(r.json.sessions);
      $('g2-codes').textContent = String(r.json.codes);
    } catch {
      /* 次回の更新で再試行 */
    }
  }
  function g2Say(text, isErr) {
    $('g2-msg').textContent = text;
    $('g2-msg').className = isErr ? 'err' : '';
  }
  $('g2-pair').addEventListener('click', async () => {
    const r = await api('/api/g2/pairing', 'POST', {}).catch(() => null);
    if (!r || r.status !== 201) return g2Say('Failed to issue a pairing URL.', true);
    $('g2-url').textContent = `evenhub qr --url '${r.json.url}'`;
    g2Say('Run this command within 2 minutes. The code works once. Do not share or record it.', false);
    g2Status();
    setTimeout(() => {
      $('g2-url').textContent = '';
      g2Say('', false);
    }, 120000);
  });
  $('g2-revoke').addEventListener('click', async () => {
    const r = await api('/api/g2/revoke', 'POST', {}).catch(() => null);
    $('g2-url').textContent = '';
    if (!r || r.status !== 200) return g2Say('Failed to revoke.', true);
    g2Say(`Revoked ${r.json.revoked} session(s).`, false);
    g2Status();
  });
  if (!token) {
    stopped = true;
    say('トークンがありません。サーバー起動時に表示された URL を開いてください。', true);
    return;
  }
  const loop = async () => {
    await refresh();
    g2Status();
    if (!stopped) setTimeout(loop, POLL_MS);
  };
  loop();
  setInterval(render, 1000); // 待機時間の表示更新のみ（通信なし）
})();
