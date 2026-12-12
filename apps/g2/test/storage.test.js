import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorage, createMemoryStorage, StorageError, KEYS } from '../src/storage.js';
const TOKEN = 'actg2_TESTTOKEN_not_real';
function fakeBridge({ failKey = null, throwOn = null, ret = true } = {}) {
  const m = new Map();
  const writes = [];
  return {
    m,
    writes,
    async setLocalStorage(k, v) {
      writes.push(k);
      if (throwOn === k) throw new Error('bridge down');
      if (failKey === k) return false;
      if (ret !== true) return ret;
      m.set(k, v);
      return true;
    },
    async getLocalStorage(k) {
      return m.get(k) ?? '';
    },
  };
}
test('キー名: Widget のマニフェストが読む act_widget_key を使う', () => {
  assert.deepEqual(KEYS, { token: 'act_g2_token', widgetKey: 'act_widget_key', label: 'act_label' });
});
test('保存と復元。トークンは最後に書く', async () => {
  const b = fakeBridge();
  const st = createStorage(b);
  assert.equal(await st.load(), null, '未保存');
  await st.save({ token: TOKEN, widgetKey: 'actwk_x1', label: 'blue-otter' });
  assert.deepEqual(b.writes, ['act_widget_key', 'act_label', 'act_g2_token']);
  assert.deepEqual(await st.load(), { token: TOKEN, widgetKey: 'actwk_x1', label: 'blue-otter' });
});
test('書き込みが false を返したら StorageError。全項目を消し、トークンが残らない', async () => {
  for (const failKey of ['act_widget_key', 'act_label', 'act_g2_token']) {
    const b = fakeBridge({ failKey });
    const st = createStorage(b);
    await assert.rejects(() => st.save({ token: TOKEN, widgetKey: 'actwk_x1', label: 'blue-otter' }), (e) => e instanceof StorageError && e.kind === 'write');
    assert.equal(await st.load(), null, failKey);
    assert.equal(b.m.get('act_g2_token') || '', '');
  }
});
test('書き込みが例外・false 以外の値（truthy を含む）でも失敗扱い', async () => {
  for (const opts of [{ throwOn: 'act_label' }, { ret: null }, { ret: 'ok' }, { ret: 1 }]) {
    const st = createStorage(fakeBridge(opts));
    await assert.rejects(() => st.save({ token: TOKEN, widgetKey: 'actwk_x1', label: 'l' }), StorageError, JSON.stringify(opts));
  }
});
test('読み取りの例外は StorageError(read)。形式が不正なトークンは「未保存」', async () => {
  const bad = { setLocalStorage: async () => true, getLocalStorage: async () => Promise.reject(new Error('x')) };
  await assert.rejects(() => createStorage(bad).load(), (e) => e instanceof StorageError && e.kind === 'read');
  for (const v of ['', 'x', 'actpc_abc', 'actg2_', 'actg2_a b', 5, null]) {
    const st = createStorage({ setLocalStorage: async () => true, getLocalStorage: async (k) => (k === KEYS.token ? v : 'z') });
    assert.equal(await st.load(), null, String(v));
  }
});
test('clear: 全項目を空にする。結果を返す', async () => {
  const b = fakeBridge();
  const st = createStorage(b);
  await st.save({ token: TOKEN, widgetKey: 'actwk_x1', label: 'l' });
  assert.equal(await st.clear(), true);
  assert.equal(await st.load(), null);
  assert.equal(b.m.get('act_widget_key'), '');
  assert.equal(await createStorage(fakeBridge({ ret: false })).clear(), false);
});
test('メモリ版（ブリッジなし）も同じインターフェース', async () => {
  const st = createMemoryStorage();
  await st.save({ token: TOKEN, widgetKey: 'actwk_x1', label: 'l' });
  assert.equal((await st.load()).token, TOKEN);
});
