import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, ApiError } from '../src/client.js';
import { createStorage, StorageError } from '../src/storage.js';
const ORIGIN = 'https://abc.execute-api.ap-northeast-1.amazonaws.com';
const TOKEN = 'actg2_TESTTOKEN_not_real';
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status, error) => ({ ok: false, status, json: async () => ({ error }) });
const ID = 'a'.repeat(32);
function bridge(over = {}) {
  const m = new Map();
  return { m, setLocalStorage: async (k, v) => (over.failAll ? false : (m.set(k, v), true)), getLocalStorage: async (k) => m.get(k) ?? '' };
}
function mk(handler, { storage = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  return { client: createClient({ mode: 'cloud', base: ORIGIN, fetchImpl, timeoutMs: 50, storage }), calls };
}
const pairBody = { g2_token: TOKEN, widget_key: 'actwk_KEY', label: 'blue-otter' };
test('クラウドのパス対応（pair / state / intent / cancel / decision / defer / disconnect）', async () => {
  const { client, calls } = mk((url) => (url.endsWith('/v1/pair') ? ok(pairBody) : ok({ ok: true })));
  await client.pair('K7Q4-9MZD');
  await client.state();
  await client.intent(ID, 'aaaa1111');
  await client.cancel(ID);
  await client.decide(ID, 'aaaa1111', 'allow', 'nn');
  await client.defer(ID, 'aaaa1111');
  await client.disconnect();
  assert.deepEqual(
    calls.map((c) => `${c.init.method} ${c.url.slice(ORIGIN.length)}`),
    ['POST /v1/pair', 'GET /v1/g2/state', `POST /v1/g2/requests/${ID}/allow-intent`, `POST /v1/g2/requests/${ID}/allow-cancel`, `POST /v1/g2/requests/${ID}/decision`, `POST /v1/g2/requests/${ID}/defer`, 'POST /v1/g2/disconnect'],
  );
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: 'K7Q4-9MZD' });
  assert.equal(calls[0].init.headers.Authorization, undefined, 'pair には Authorization を付けない');
  assert.deepEqual(JSON.parse(calls[5].init.body), { fp: 'aaaa1111' });
  assert.deepEqual(JSON.parse(calls[4].init.body), { decision: 'allow', fp: 'aaaa1111', nonce: 'nn' });
  for (const c of calls.slice(1)) assert.equal(c.init.headers.Authorization, `Bearer ${TOKEN}`);
  for (const c of calls) {
    assert.equal(c.init.credentials, 'omit');
    assert.equal(c.init.redirect, 'error');
    assert.ok(c.url.startsWith(`${ORIGIN}/v1/`));
    assert.ok(!c.url.includes(TOKEN) && !c.url.includes('actwk_'), 'トークンを URL に含めない');
  }
  assert.equal(client.hasSession(), false, '切断後はセッションなし');
});
test('ローカルモードのパスは従来どおり。defer は未対応（通信しない）', async () => {
  const calls = [];
  const client = createClient({ fetchImpl: async (url, init) => (calls.push({ url, init }), ok({ token: 'c'.repeat(64) })) });
  await client.pair('d'.repeat(64));
  await client.state();
  await client.intent(ID, 'aaaa1111');
  await client.decide(ID, 'aaaa1111', 'deny');
  assert.deepEqual(calls.map((c) => c.url), ['/g2-api/pair', '/g2-api/state', `/g2-api/requests/${ID}/allow-intent`, `/g2-api/requests/${ID}/decision`]);
  await assert.rejects(() => client.defer(ID, 'aaaa1111'), { status: 404 });
  assert.equal(calls.length, 4);
  assert.equal(client.mode, 'local');
});
test('ペアリング成功: 3 項目を保存。トークンはクライアントの外に出ない', async () => {
  const b = bridge();
  const storage = createStorage(b);
  const { client } = mk(() => ok(pairBody), { storage });
  await client.pair('K7Q4-9MZD');
  assert.equal(client.hasSession(), true);
  assert.equal(client.label(), 'blue-otter');
  assert.equal(b.m.get('act_g2_token'), TOKEN);
  assert.equal(b.m.get('act_widget_key'), 'actwk_KEY');
  assert.equal(Object.values(client).some((v) => v === TOKEN || v === 'actwk_KEY'), false);
  // 次回起動: 復元
  const { client: c2, calls } = mk(() => ok({ pending_count: 0 }), { storage });
  assert.equal(await c2.load(), true);
  await c2.state();
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
});
test('保存に失敗したらペアリングは失敗。セッションは使わず、サーバー側も失効を試みる', async () => {
  const storage = createStorage(bridge({ failAll: true }));
  const { client, calls } = mk((url) => (url.endsWith('/v1/pair') ? ok(pairBody) : ok({ ok: true })), { storage });
  await assert.rejects(() => client.pair('K7Q4-9MZD'), (e) => e instanceof StorageError);
  assert.equal(client.hasSession(), false);
  assert.equal(calls[1].url, `${ORIGIN}/v1/g2/disconnect`);
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${TOKEN}`);
});
test('不正な pair 応答（トークンの形式・欠落）は失敗。保存しない', async () => {
  for (const body of [{}, { g2_token: 'actpc_x', widget_key: 'k' }, { g2_token: TOKEN }, { g2_token: 5, widget_key: 'k' }]) {
    const b = bridge();
    const { client } = mk(() => ok(body), { storage: createStorage(b) });
    await assert.rejects(() => client.pair('K7Q4-9MZD'), (e) => e instanceof ApiError && e.status === 0);
    assert.equal(b.m.size, 0);
  }
});
test('401: トークンと保存情報を破棄する（Not connected へ）', async () => {
  const b = bridge();
  const storage = createStorage(b);
  const { client } = mk((url) => (url.endsWith('/v1/pair') ? ok(pairBody) : fail(401, 'unauthorized')), { storage });
  await client.pair('K7Q4-9MZD');
  await assert.rejects(() => client.state(), { status: 401 });
  assert.equal(client.hasSession(), false);
  await new Promise((r) => setImmediate(r));
  assert.equal(await storage.load(), null);
  assert.equal(b.m.get('act_widget_key'), '');
});
test('pair 自身の 401（コードが不正）では保存情報に触れない', async () => {
  const b = bridge();
  const { client } = mk(() => fail(401, 'invalid_code'), { storage: createStorage(b) });
  await assert.rejects(() => client.pair('K7Q4-9MZD'), { status: 401, code: 'invalid_code' });
  assert.equal(b.m.size, 0);
});
test('切断: サーバーの失効に失敗しても、この端末の保存情報は消す', async () => {
  const b = bridge();
  const storage = createStorage(b);
  let n = 0;
  const { client } = mk(() => (++n === 1 ? ok(pairBody) : Promise.reject(new Error('net'))), { storage });
  await client.pair('K7Q4-9MZD');
  assert.deepEqual(await client.disconnect(), { revoked: false });
  assert.equal(await storage.load(), null);
  assert.equal(client.hasSession(), false);
});
