// 中継サーバーの HTTP クライアント。ローカルモードは同一 origin の /g2-api/*、クラウドモードは <origin>/v1/*。
// セッショントークンはこのモジュールのクロージャにだけ保持する（URL・ログ・コンソールには出さない。
// クラウドモードの永続化は storage.js だけが行う）。
import { CONFIG } from './config.js';
export class ApiError extends Error {
  constructor(status, code) {
    super(`api_${status}`);
    this.status = status; // 0 = 通信失敗・タイムアウト
    this.code = code; // サーバーのエラーコード（例: confirmation_expired）。不明なら undefined
  }
}
const PATHS = {
  local: {
    pair: '/g2-api/pair',
    state: '/g2-api/state',
    req: (id, op) => `/g2-api/requests/${id}/${op}`,
    disconnect: null,
  },
  cloud: {
    pair: '/v1/pair',
    state: '/v1/g2/state',
    req: (id, op) => `/v1/g2/requests/${id}/${op}`,
    disconnect: '/v1/g2/disconnect',
  },
};
const sane = (v, re) => typeof v === 'string' && re.test(v);
export function createClient({ mode = 'local', base = '', fetchImpl = (...a) => fetch(...a), timeoutMs = CONFIG.requestTimeoutMs, storage = null } = {}) {
  const cloud = mode === 'cloud';
  const P = PATHS[cloud ? 'cloud' : 'local'];
  let token = null;
  let label = '';
  async function call(method, path, body, auth = true, useToken = null) {
    const headers = {};
    if (auth) {
      const t = useToken ?? token;
      if (!t) throw new ApiError(401);
      headers.Authorization = `Bearer ${t}`;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // 端末がオフラインと分かっている場合は送らない（「送信前の障害」として、結果不明と区別する）。
    if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false) throw new ApiError(0, 'not_sent');
    let res;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ApiError(0);
    }
    if (!res.ok) {
      let code;
      try {
        const b = await res.json();
        if (b && typeof b.error === 'string' && /^[a-z_]{1,40}$/.test(b.error)) code = b.error;
      } catch {
        /* 本文なし */
      }
      if (auth && !useToken && res.status === 401) forget(); // 失効したトークンは保存しない
      throw new ApiError(res.status, code);
    }
    try {
      return await res.json();
    } catch {
      throw new ApiError(0);
    }
  }
  async function clear() {
    token = null;
    label = '';
    if (storage) await storage.clear().catch(() => false);
  }
  function forget() {
    token = null;
    label = '';
    if (storage) void storage.clear().catch(() => {});
  }
  return {
    mode: cloud ? 'cloud' : 'local',
    hasSession: () => token !== null,
    label: () => label,
    // クラウドモード: 保存済みのセットアップを読み込む。接続済みなら true。読み取りの失敗は StorageError。
    async load() {
      if (!storage) return false;
      const saved = await storage.load();
      if (!saved) return false;
      token = saved.token;
      label = saved.label;
      return true;
    },
    async pair(code) {
      if (!cloud) {
        const r = await call('POST', P.pair, { code }, false);
        if (typeof r.token !== 'string') throw new ApiError(0);
        token = r.token;
        return;
      }
      const r = await call('POST', P.pair, { code }, false);
      if (!r || !sane(r.g2_token, /^actg2_[\x21-\x7e]{1,500}$/) || !sane(r.widget_key, /^[\x21-\x7e]{1,500}$/)) throw new ApiError(0);
      const lbl = sane(r.label, /^[A-Za-z0-9 _-]{1,24}$/) ? r.label : '';
      if (storage) {
        try {
          await storage.save({ token: r.g2_token, widgetKey: r.widget_key, label: lbl });
        } catch (e) {
          // 保存できなかったセッションは使わない。サーバー側のトークンも失効させる（ベストエフォート）。
          try {
            await call('POST', P.disconnect, {}, true, r.g2_token);
          } catch {
            /* 無視 */
          }
          throw e;
        }
      }
      token = r.g2_token;
      label = lbl;
    },
    // 利用者の操作での切断。サーバー側の失効に失敗しても、この端末の保存情報は必ず消す。revoked = サーバーで失効できたか。
    async disconnect() {
      let revoked = true;
      if (P.disconnect && token) {
        try {
          await call('POST', P.disconnect, {});
        } catch {
          revoked = false;
        }
      }
      await clear();
      return { revoked };
    },
    clear,
    state: () => call('GET', P.state),
    intent: (id, fp) => call('POST', P.req(id, 'allow-intent'), { fp }),
    cancel: (id) => call('POST', P.req(id, 'allow-cancel'), {}),
    decide: (id, fp, decision, nonce) => call('POST', P.req(id, 'decision'), nonce ? { decision, fp, nonce } : { decision, fp }),
    // "Use PC": Hook を終了し、Kiro の通常の確認に戻す。ローカル中継は未対応。
    defer: (id, fp) => (cloud ? call('POST', P.req(id, 'defer'), { fp }) : Promise.reject(new ApiError(404))),
  };
}
// URL fragment からペアリングコードを取り出し、直ちにアドレスバーから消す（ローカルモード。取得後に削除）。
export function takePairingCode(win = window) {
  const m = /^#pair=([0-9a-f]{64})$/.exec(win.location.hash);
  if (win.location.hash) win.history.replaceState(null, '', win.location.pathname + win.location.search);
  return m ? m[1] : null;
}
