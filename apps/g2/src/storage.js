// セットアップ情報の永続化（クラウドモードのみ）。Even Hub ブリッジのストレージを使う唯一のモジュール。
// トークンは URL・ログ・コンソールに出さない。書き込みの結果（boolean）を必ず確認する。
export const KEYS = { token: 'act_g2_token', widgetKey: 'act_widget_key', label: 'act_label' }; // act_widget_key は Widget のマニフェストが読む
export class StorageError extends Error {
  constructor(kind) {
    super(`storage_${kind}`);
    this.name = 'StorageError';
    this.kind = kind; // 'write' | 'read'
  }
}
const TOKEN_RE = /^actg2_[\x21-\x7e]{1,500}$/;
const KEY_RE = /^[\x21-\x7e]{1,500}$/;
const LABEL_RE = /^[A-Za-z0-9 _-]{1,24}$/;
// bridge: { setLocalStorage(k, v): Promise<boolean>, getLocalStorage(k): Promise<string> }
export function createStorage(bridge) {
  const set = async (k, v) => {
    try {
      return (await bridge.setLocalStorage(k, v)) === true;
    } catch {
      return false;
    }
  };
  const clearAll = async () => {
    const results = await Promise.all(Object.values(KEYS).map((k) => set(k, '')));
    return results.every(Boolean);
  };
  return {
    // 保存済みのセットアップ。無い・形式が不正なら null。読み取りの失敗は StorageError('read')。
    async load() {
      let token;
      let widgetKey;
      let label;
      try {
        token = await bridge.getLocalStorage(KEYS.token);
        widgetKey = await bridge.getLocalStorage(KEYS.widgetKey);
        label = await bridge.getLocalStorage(KEYS.label);
      } catch {
        throw new StorageError('read');
      }
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
      return { token, widgetKey: typeof widgetKey === 'string' && KEY_RE.test(widgetKey) ? widgetKey : '', label: typeof label === 'string' && LABEL_RE.test(label) ? label : '' };
    },
    // 3 項目を保存する。トークンは最後に書く（途中で失敗したときに、トークンだけが残る状態を作らない）。失敗したら全項目を消して StorageError('write')。
    async save({ token, widgetKey, label }) {
      const ok = (await set(KEYS.widgetKey, widgetKey)) && (await set(KEYS.label, label)) && (await set(KEYS.token, token));
      if (!ok) {
        await clearAll();
        throw new StorageError('write');
      }
    },
    // 全項目を空にする（ブリッジに削除 API は無い）。全部成功したかどうかを返す。
    clear: clearAll,
  };
}
// ブラウザ単体の確認用（ブリッジなし）。永続化しない。
export function createMemoryStorage() {
  const m = new Map();
  return createStorage({
    setLocalStorage: async (k, v) => {
      m.set(k, v);
      return true;
    },
    getLocalStorage: async (k) => m.get(k) ?? '',
  });
}
