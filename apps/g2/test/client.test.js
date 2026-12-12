import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, takePairingCode, ApiError } from '../src/client.js';
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status) => ({ ok: false, status, json: async () => ({}) });
function mk(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  return { client: createClient({ fetchImpl, timeoutMs: 50 }), calls };
}
test('ペアリング前は通信せずに 401 扱い。トークンは公開されない', async () => {
  const { client, calls } = mk(() => ok({}));
  await assert.rejects(() => client.state(), (e) => e instanceof ApiError && e.status === 401);
  assert.equal(calls.length, 0);
  assert.equal(client.hasSession(), false);
});
test('ペアリング後は Bearer を付ける。資格情報・キャッシュ・リダイレクトを許さない設定', async () => {
  const token = 'c'.repeat(64);
  const { client, calls } = mk((url) => (url === '/g2-api/pair' ? ok({ token }) : ok({ pending_count: 0 })));
  await client.pair('d'.repeat(64));
  assert.equal(calls[0].init.headers.Authorization, undefined, 'pair には Authorization を付けない');
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: 'd'.repeat(64) });
  await client.state();
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${token}`);
  for (const c of calls) {
    assert.equal(c.init.credentials, 'omit');
    assert.equal(c.init.cache, 'no-store');
    assert.equal(c.init.redirect, 'error');
    assert.ok(c.url.startsWith('/g2-api/'), '同一 origin の相対パスのみ');
  }
  assert.equal(Object.values(client).some((v) => v === token), false);
  client.clear();
  await assert.rejects(() => client.state(), { status: 401 });
});
test('API の形: intent / cancel / decide', async () => {
  const { client, calls } = mk((url) => (url === '/g2-api/pair' ? ok({ token: 'c'.repeat(64) }) : ok({})));
  await client.pair('d'.repeat(64));
  await client.intent('a'.repeat(32), 'aaaa1111');
  await client.cancel('a'.repeat(32));
  await client.decide('a'.repeat(32), 'aaaa1111', 'deny');
  await client.decide('a'.repeat(32), 'aaaa1111', 'allow', 'n'.repeat(64));
  const [, i, c, d, a] = calls;
  assert.equal(i.url, `/g2-api/requests/${'a'.repeat(32)}/allow-intent`);
  assert.deepEqual(JSON.parse(i.init.body), { fp: 'aaaa1111' });
  assert.equal(c.url, `/g2-api/requests/${'a'.repeat(32)}/allow-cancel`);
  assert.deepEqual(JSON.parse(d.init.body), { decision: 'deny', fp: 'aaaa1111' });
  assert.deepEqual(JSON.parse(a.init.body), { decision: 'allow', fp: 'aaaa1111', nonce: 'n'.repeat(64) });
});
test('HTTP エラーはステータスを保持し、通信失敗・タイムアウト・不正な JSON は 0', async () => {
  for (const [handler, status] of [
    [() => fail(409), 409],
    [() => fail(500), 500],
    [() => Promise.reject(new Error('net')), 0],
    [() => ({ ok: true, status: 200, json: async () => Promise.reject(new Error('bad json')) }), 0],
  ]) {
    const { client } = mk((url, init, n) => (n === 1 ? ok({ token: 'c'.repeat(64) }) : handler(url, init)));
    await client.pair('d'.repeat(64));
    await assert.rejects(() => client.state(), (e) => e instanceof ApiError && e.status === status);
  }
});
test('URL fragment のペアリングコード: 取得と同時にアドレスバーから削除する', () => {
  const win = (hash) => {
    const w = { location: { hash, pathname: '/g2/', search: '?x=1' }, history: { calls: [], replaceState(...a) { this.calls.push(a); w.location.hash = ''; } } };
    return w;
  };
  const code = 'e'.repeat(64);
  const w1 = win(`#pair=${code}`);
  assert.equal(takePairingCode(w1), code);
  assert.deepEqual(w1.history.calls, [[null, '', '/g2/?x=1']]);
  assert.equal(w1.location.hash, '');
  for (const bad of ['#pair=zz', `#pair=${code}x`, '#other=1', `#pair=${code.toUpperCase()}`]) {
    const w = win(bad);
    assert.equal(takePairingCode(w), null, bad);
    assert.equal(w.history.calls.length, 1, '不正な fragment も消す');
  }
  const w3 = win('');
  assert.equal(takePairingCode(w3), null);
  assert.equal(w3.history.calls.length, 0);
});
