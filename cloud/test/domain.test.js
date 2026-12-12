'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDomain, ApiError } = require('../src/domain');
const { MemoryStore } = require('../src/store-memory');
const { route } = require('../src/handler');
const { build } = require('../src/store-dynamo');
const { evalConds, toExpression } = require('../src/conditions');
const T = require('../src/tokens');

function env() {
  const clock = { t: 1_800_000_000_000 };
  const store = new MemoryStore();
  const d = createDomain({ store, now: () => clock.t });
  return { clock, store, d };
}
const IDENT = (c = 'a') => c.repeat(64);
const readClaim = { kind: 'read', display: '~/kiro-control-tower-sandbox/probe-target.txt' };
async function paired(e, { telemetry = false, ip = '1.1.1.1' } = {}) {
  const s = (await e.d.setup({ ip, body: { telemetry } })).body;
  const p = (await e.d.pair({ ip, body: { code: s.pairing_code } })).body;
  return { pc: s.pc_token, g2: p.g2_token, wk: p.widget_key, account: s.account_id, label: s.label, code: s.pairing_code };
}
const rejects = (p, status, code) => assert.rejects(p, (err) => err instanceof ApiError && err.status === status && (!code || err.code === code));
async function register(e, a, over = {}) {
  return (await e.d.register({ token: a.pc, body: { identity: IDENT(), tier: 'A', claim: readClaim, reasons: [], session_tag: 'abcd1234', ...over } })).body;
}
async function g2see(e, a) {
  return (await e.d.g2State({ token: a.g2 })).body;
}

test('setup: tokens and codes are stored only as hashes; label shown on both sides; unpaired accounts expire', async () => {
  const e = env();
  const s = (await e.d.setup({ ip: '1.1.1.1', body: {} })).body;
  assert.match(s.pc_token, /^actpc_[A-Za-z0-9_-]{43}$/);
  assert.match(s.pairing_code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.match(s.label, /^[a-z]+-[a-z]+$/);
  const dump = JSON.stringify([...e.store.items.values()]);
  assert.ok(!dump.includes(s.pc_token) && !dump.includes(s.pairing_code) && !dump.includes(s.pairing_code.replace('-', '')));
  const meta = await e.store.get(`ACC#${s.account_id}`, 'META');
  assert.ok(meta.ttl > 0, 'unpaired account has a TTL');
  const p = (await e.d.pair({ ip: '2.2.2.2', body: { code: s.pairing_code.toLowerCase().replace('-', ' ') } })).body;
  assert.equal(p.label, s.label);
  assert.match(p.g2_token, /^actg2_/);
  assert.match(p.widget_key, /^actwk_/);
  assert.equal((await e.store.get(`ACC#${s.account_id}`, 'META')).ttl, undefined, 'paired account keeps no TTL');
  await rejects(e.d.pair({ ip: '2.2.2.2', body: { code: s.pairing_code } }), 401, 'bad_pairing_code');
});
test('pairing code: expiry, look-alike normalization, per-IP failure limit', async () => {
  const e = env();
  const s = (await e.d.setup({ ip: '1.1.1.1', body: {} })).body;
  assert.equal(T.normalizeCode('k7q4-9mzd'), 'K7Q49MZD');
  assert.equal(T.normalizeCode('O1IL-0000'), '01110000');
  assert.equal(T.normalizeCode('bad'), null);
  e.clock.t += 10 * 60 * 1000;
  await rejects(e.d.pair({ ip: '3.3.3.3', body: { code: s.pairing_code } }), 401);
  for (let i = 0; i < 9; i++) await rejects(e.d.pair({ ip: '3.3.3.3', body: { code: 'ZZZZ-ZZZZ' } }), 401);
  await rejects(e.d.pair({ ip: '3.3.3.3', body: { code: 'ZZZZ-ZZZZ' } }), 429, 'too_many_attempts');
  const fresh = (await e.d.pcPairingCode({ token: s.pc_token })).body;
  assert.ok((await e.d.pair({ ip: '4.4.4.4', body: { code: fresh.pairing_code } })).body.g2_token, 'other IPs are unaffected');
});
test('setup is rate limited per IP per hour', async () => {
  const e = env();
  for (let i = 0; i < 5; i++) await e.d.setup({ ip: '9.9.9.9', body: {} });
  await rejects(e.d.setup({ ip: '9.9.9.9', body: {} }), 429);
  await e.d.setup({ ip: '8.8.8.8', body: {} });
  e.clock.t += 3600 * 1000;
  await e.d.setup({ ip: '9.9.9.9', body: {} });
});
test('auth: wrong scope or unknown tokens are rejected', async () => {
  const e = env();
  const a = await paired(e);
  await rejects(e.d.register({ token: a.g2, body: {} }), 401);
  await rejects(e.d.g2State({ token: a.pc }), 401);
  await rejects(e.d.g2State({ token: a.wk }), 401);
  await rejects(e.d.g2State({ token: 'actg2_' + 'x'.repeat(43) }), 401);
  await rejects(e.d.g2State({ token: undefined }), 401);
});
test('data separation: another account can neither see nor decide nor poll', async () => {
  const e = env();
  const a = await paired(e, { ip: '1.1.1.1' });
  const b = await paired(e, { ip: '2.2.2.2' });
  const r = await register(e, a);
  assert.equal((await g2see(e, b)).current, null);
  await rejects(e.d.decide({ token: b.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } }), 404);
  await rejects(e.d.poll({ token: b.pc, id: r.id, body: { fp: r.fp } }), 404);
  await rejects(e.d.withdraw({ token: b.pc, id: r.id, body: { fp: r.fp } }), 404);
  assert.equal((await g2see(e, a)).current.id, r.id);
});
test('register: the server re-verifies the claim and never raises the tier', async () => {
  const e = env();
  const a = await paired(e);
  assert.equal((await register(e, a)).tier, 'A');
  assert.equal((await register(e, a, { tier: 'A', claim: { kind: 'shell', display: 'npm test' } })).tier, 'B');
  assert.equal((await register(e, a, { tier: 'A', claim: { kind: 'write', display: '~/x.js' } })).tier, 'B');
  for (const claim of [
    { kind: 'read', display: '~/.ssh/id_rsa' }, { kind: 'read', display: '~/.config/agent-control-tower/credentials.json' },
    { kind: 'shell', display: 'echo AKIAABCDEFGHIJKLMNOP' }, { kind: 'shell', display: 'x'.repeat(101) }, { kind: 'mcp', display: 'x' }, null,
  ]) await rejects(e.d.register({ token: a.pc, body: { identity: IDENT(), tier: 'A', claim, reasons: [] } }), claim ? 422 : 422);
  await rejects(e.d.register({ token: a.pc, body: { identity: 'zz', tier: 'A', claim: readClaim } }), 400);
  await rejects(e.d.register({ token: a.pc, body: { identity: IDENT(), tier: 'C', claim: readClaim } }), 400);
  await rejects(e.d.register({ token: a.pc, body: { identity: IDENT(), tier: 'A', claim: readClaim, test: true } }), 400, 'bad_request');
});
test('poll: pending → decision returned exactly once; fingerprint must match', async () => {
  const e = env();
  const a = await paired(e);
  const r = await register(e, a);
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.status, 'pending');
  await rejects(e.d.poll({ token: a.pc, id: r.id, body: { fp: IDENT('b') } }), 422);
  await e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } });
  assert.deepEqual((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body, { status: 'consumed', decision: 'deny', id: r.id, fp: r.fp });
  await rejects(e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } }), 409, 'already_consumed');
});
test('liveness: a request whose Hook stopped polling is hidden and cannot be decided', async () => {
  const e = env();
  const a = await paired(e);
  const r = await register(e, a);
  e.clock.t += 4000;
  assert.equal((await g2see(e, a)).current.id, r.id);
  e.clock.t += 1500;
  assert.equal((await g2see(e, a)).current, null, 'not waiting after 5 s without poll');
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } }), 410, 'not_waiting');
  await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } });
  assert.equal((await g2see(e, a)).current.id, r.id, 'visible again once the Hook polls');
});
test('expiry: 120 s, not extended; expired requests cannot be decided or consumed', async () => {
  const e = env();
  const a = await paired(e);
  const r = await register(e, a);
  for (let i = 0; i < 29; i++) {
    e.clock.t += 4000; // polling keeps it alive but never extends the 120 s lifetime
    await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } });
  }
  e.clock.t += 3999; // 1 ms before the deadline
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.status, 'pending');
  e.clock.t += 1; // exactly at the deadline
  await rejects(e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } }), 410);
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } }), 410);
});
test('Allow: 2 steps; nonce once; bound to request; expired nonce → confirmation_expired; B cannot be allowed', async () => {
  const e = env();
  const a = await paired(e);
  const r = await register(e, a);
  const fp8 = r.fp.slice(0, 8);
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow' } }), 403, 'confirmation_required');
  const i1 = (await e.d.intent({ token: a.g2, id: r.id, body: { fp: fp8 } })).body;
  assert.equal(i1.expires_in_ms, 30000);
  e.clock.t += 30000;
  await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } });
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow', nonce: i1.nonce } }), 403, 'confirmation_expired');
  const i2 = (await e.d.intent({ token: a.g2, id: r.id, body: { fp: fp8 } })).body;
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow', nonce: i1.nonce } }), 403);
  assert.equal((await e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow', nonce: i2.nonce } })).body.status, 'allowed');
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow', nonce: i2.nonce } }), 409);
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.decision, 'allow');
  const rb = await register(e, a, { identity: IDENT('c'), claim: { kind: 'shell', display: 'npm test' } });
  await rejects(e.d.intent({ token: a.g2, id: rb.id, body: { fp: rb.fp.slice(0, 8) } }), 403, 'not_remote_allowable');
  // nonce for request X cannot approve request Y
  const x = await register(e, a, { identity: IDENT('d') });
  const y = await register(e, a, { identity: IDENT('e') });
  const ix = (await e.d.intent({ token: a.g2, id: x.id, body: { fp: x.fp.slice(0, 8) } })).body;
  await rejects(e.d.decide({ token: a.g2, id: y.id, body: { fp: y.fp.slice(0, 8), decision: 'allow', nonce: ix.nonce } }), 403);
  assert.equal((await g2see(e, a)).pending_count >= 2, true);
});
test('first valid decision wins: concurrent deny / allow / withdraw race leaves exactly one outcome', async () => {
  for (let round = 0; round < 30; round++) {
    const e = env();
    const a = await paired(e);
    const r = await register(e, a);
    const fp8 = r.fp.slice(0, 8);
    const n = (await e.d.intent({ token: a.g2, id: r.id, body: { fp: fp8 } })).body.nonce;
    const ops = [
      () => e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'allow', nonce: n } }),
      () => e.d.decide({ token: a.g2, id: r.id, body: { fp: fp8, decision: 'deny' } }),
      () => e.d.withdraw({ token: a.pc, id: r.id, body: { fp: r.fp } }),
      () => e.d.defer({ token: a.g2, id: r.id, body: { fp: fp8 } }),
    ].sort(() => (round % 2 ? 1 : -1) * (Math.random() - 0.5));
    await Promise.allSettled(ops.map((f) => f()));
    const final = await e.store.get(`ACC#${a.account}`, `REQ#${r.id}`);
    assert.ok(['allowed', 'denied', 'withdrawn', 'deferred'].includes(final.status), final.status);
    if (final.status === 'allowed' || final.status === 'denied') {
      const p = (await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body;
      assert.equal(p.decision, final.status === 'allowed' ? 'allow' : 'deny');
    }
  }
});
test('defer ("Use PC"): the Hook sees deferred at once; G2 cannot decide afterwards', async () => {
  const e = env();
  const a = await paired(e);
  const r = await register(e, a);
  await e.d.defer({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8) } });
  assert.deepEqual((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body, { status: 'deferred' });
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } }), 409);
});
test('g2_active reflects recent G2 state reads (the Hook passes to the PC when false)', async () => {
  const e = env();
  const a = await paired(e);
  assert.equal((await register(e, a)).g2_active, false);
  await g2see(e, a);
  assert.equal((await register(e, a, { identity: IDENT('f') })).g2_active, true);
  e.clock.t += 10001;
  assert.equal((await register(e, a, { identity: IDENT('9') })).g2_active, false);
});
test('notices and turn end: waiting-on-PC vs past; generic notification texts only', async () => {
  const e = env();
  const a = await paired(e);
  await e.d.notice({ token: a.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: ['shell_not_remote_allowable'], display: 'npm test', session_tag: 'abcd1234' } });
  await e.d.notice({ token: a.pc, body: { tier: 'C', kind: 'mcp', tool: '@x/y', capability: 'mcp', reasons: ['unknown_tool'], display: 'SHOULD-NOT-BE-KEPT', session_tag: 'abcd1234' } });
  await e.d.notice({ token: a.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: [], display: 'echo AKIAABCDEFGHIJKLMNOP' } });
  let s = await g2see(e, a);
  assert.equal(s.notices.length, 3);
  // the second prompt of session abcd1234 means its first prompt was answered on the PC
  assert.equal(s.notices.filter((n) => n.state === 'waiting_on_pc').length, 2);
  assert.equal(s.notices.filter((n) => n.state === 'past').length, 1);
  assert.ok(!JSON.stringify(s).includes('SHOULD-NOT-BE-KEPT') && !JSON.stringify(s).includes('AKIA'), 'C display and secret-like display are dropped');
  assert.ok(s.notices.some((n) => n.display === 'npm test'));
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'abcd1234' } });
  s = await g2see(e, a);
  assert.equal(s.notices.filter((n) => n.state === 'past').length, 2);
  assert.equal(s.notices.filter((n) => n.state === 'waiting_on_pc').length, 1, 'other sessions unaffected');
  const q = await e.store.query(`ACC#${a.account}`, 'NTF#');
  for (const n of q) assert.ok(!/npm|AKIA|\/|~/.test(n.description), n.description);
});
test('widget + notify: binding via widget key, acknowledgment, one notification per poll, generic content', async () => {
  const e = env();
  const a = await paired(e);
  assert.equal((await e.d.widget({ body: { key: 'nope' }, recipient: 'rcpt12345678' })).body.summary, 'Not connected');
  assert.deepEqual((await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcpt12345678' })).body, { notification: null }, 'unbound recipient gets nothing');
  const w = (await e.d.widget({ body: { key: a.wk }, recipient: 'rcpt12345678' })).body;
  assert.equal(w.summary, 'All clear');
  assert.ok(Buffer.byteLength(w.detail) <= 512);
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.widget_bound, true);
  await e.d.testNotification({ token: a.pc });
  const n1 = (await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcpt12345678' })).body.notification;
  assert.equal(n1.available, true);
  assert.match(n1.description, /Test notification/);
  const again = (await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcpt12345678' })).body.notification;
  assert.equal(again.id, n1.id, 'same head until acknowledged');
  assert.deepEqual((await e.d.notify({ body: { receivedIds: [n1.id] }, recipient: 'rcpt12345678' })).body, { notification: null });
  assert.deepEqual((await e.d.notify({ body: { receivedIds: [n1.id] }, recipient: 'rcpt12345678' })).body, { notification: null }, 'idempotent ack');
  await register(e, a);
  assert.match((await e.d.widget({ body: { key: a.wk }, recipient: 'rcpt12345678' })).body.summary, /1 approval/);
  assert.ok((await e.d.pcStatus({ token: a.pc })).body.notify_seen_ms_ago !== null);
});
test('disconnect revokes this phone; deleteAccount removes every item of the account and its tokens', async () => {
  const e = env();
  const a = await paired(e);
  const b = await paired(e, { ip: '7.7.7.7' });
  await e.d.widget({ body: { key: a.wk }, recipient: 'rcptAAAA1111' });
  await register(e, a);
  await e.d.disconnect({ token: a.g2 });
  await rejects(e.d.g2State({ token: a.g2 }), 401);
  assert.equal((await e.d.widget({ body: { key: a.wk } })).body.summary, 'Not connected');
  await e.d.deleteAccount({ token: a.pc });
  await rejects(e.d.pcStatus({ token: a.pc }), 401);
  const left = [...e.store.items.values()].filter((it) => JSON.stringify(it).includes(a.account));
  assert.deepEqual(left, []);
  assert.equal((await g2see(e, b)).pending_count, 0, 'other account intact');
  assert.ok(await e.d.pcStatus({ token: b.pc }));
});
test('telemetry: funnel timestamps only with consent; never content', async () => {
  const e = env();
  const off = await paired(e, { telemetry: false, ip: '1.1.1.1' });
  const on = await paired(e, { telemetry: true, ip: '2.2.2.2' });
  for (const x of [off, on]) {
    const r = await register(e, x);
    await e.d.decide({ token: x.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } });
    await e.d.poll({ token: x.pc, id: r.id, body: { fp: r.fp } });
  }
  const mOff = await e.store.get(`ACC#${off.account}`, 'META');
  const mOn = await e.store.get(`ACC#${on.account}`, 'META');
  assert.equal(mOff.setup_at, undefined);
  assert.equal(mOff.paired_at, undefined);
  assert.ok(mOn.setup_at && mOn.paired_at && mOn.first_request_at && mOn.first_decision_at);
});
test('max 20 pending per account', async () => {
  const e = env();
  const a = await paired(e);
  for (let i = 0; i < 20; i++) await register(e, a, { identity: i.toString(16).padStart(64, '0') });
  await rejects(register(e, a, { identity: IDENT('f') }), 429, 'too_many_pending');
});
test('security review: tokens die with their account; unpaired PC token lifetime is cleared on pairing', async () => {
  const e = env();
  const s = (await e.d.setup({ ip: '1.1.1.1', body: {} })).body;
  const tok = await e.store.get(`TOK#${T.sha256(s.pc_token)}`, 'TOK');
  assert.ok(tok.ttl > 0 && tok.expires === undefined, 'unpaired: storage TTL only, no hard expiry');
  await e.store.del(`ACC#${s.account_id}`, 'META'); // the unpaired account expired
  await rejects(e.d.pcStatus({ token: s.pc_token }), 401);
  const s2 = (await e.d.setup({ ip: '1.1.1.1', body: {} })).body;
  await e.d.pair({ ip: '1.1.1.1', body: { code: s2.pairing_code } });
  assert.equal((await e.store.get(`TOK#${T.sha256(s2.pc_token)}`, 'TOK')).ttl, undefined, 'paired: PC token kept');
  assert.equal((await e.store.get(`ACC#${s2.account_id}`, 'DEV#pc#pc1')).ttl, undefined);
});
test('security review: per-account write limit on PC routes', async () => {
  const e = env();
  const a = await paired(e);
  for (let i = 0; i < 120; i++) await e.d.notice({ token: a.pc, body: { tier: 'C', kind: 'mcp', tool: 'x', capability: 'mcp', reasons: [] } });
  await rejects(e.d.notice({ token: a.pc, body: { tier: 'C', kind: 'mcp', tool: 'x', capability: 'mcp', reasons: [] } }), 429, 'too_many_requests');
  await rejects(register(e, a), 429);
  const b = await paired(e, { ip: '2.2.2.2' });
  assert.ok((await register(e, b)).id, 'other accounts unaffected');
  e.clock.t += 60000;
  assert.ok((await register(e, a)).id, 'next minute');
  assert.ok((await e.store.query(`ACC#${a.account}`, 'NTF#')).length <= 20, 'notification queue capped at 20');
});
test('security review: the phone token slides (no re-pairing while in use) and still expires when unused', async () => {
  const e = env();
  const a = await paired(e);
  const day = 24 * 3600 * 1000;
  e.clock.t += 31 * day; // 59 days left → extended on use
  await g2see(e, a);
  const t1 = await e.store.get(`TOK#${T.sha256(a.g2)}`, 'TOK');
  assert.equal(t1.expires, e.clock.t + 90 * day);
  e.clock.t += 89 * day;
  await g2see(e, a);
  e.clock.t += 91 * day; // unused for 91 days
  await rejects(e.d.g2State({ token: a.g2 }), 401);
});
test('security review: recipient bindings are capped; a widget key binds only to its own account', async () => {
  const e = env();
  const a = await paired(e);
  const b = await paired(e, { ip: '2.2.2.2' });
  for (const [i, r] of ['rcptA0000001', 'rcptA0000002', 'rcptA0000003', 'rcptA0000004'].entries()) {
    e.clock.t += 1000 * (i + 1);
    await e.d.widget({ body: { key: a.wk }, recipient: r });
  }
  const bound = await e.store.query(`ACC#${a.account}`, 'RCPT#');
  assert.equal(bound.length, 3);
  assert.equal(await e.store.get(`RCPT#${T.sha256('rcptA0000001')}`, 'RCPT'), null, 'oldest binding removed');
  await e.d.testNotification({ token: a.pc });
  assert.deepEqual((await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcptA0000001' })).body, { notification: null });
  assert.ok((await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcptA0000004' })).body.notification);
  // b's key with a's recipient moves that phone to b (it is that phone's own key): a no longer receives there
  await e.d.widget({ body: { key: b.wk }, recipient: 'rcptA0000004' });
  assert.deepEqual((await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcptA0000004' })).body, { notification: null }, 'b has no queued events');
  // deleting a must not remove the binding that now belongs to b
  await e.d.deleteAccount({ token: a.pc });
  assert.equal((await e.store.get(`RCPT#${T.sha256('rcptA0000004')}`, 'RCPT')).account, b.account);
  // an invalid key never binds anything
  await e.d.widget({ body: { key: 'actwk_' + 'x'.repeat(43) }, recipient: 'rcptZ0000001' });
  assert.equal(await e.store.get(`RCPT#${T.sha256('rcptZ0000001')}`, 'RCPT'), null);
});
// ---- HTTP layer ----
test('handler: CORS, OPTIONS, 404/405, auth header, 413/415/400, error bodies never echo input', async () => {
  const e = env();
  const r = (method, p, { body, headers = {} } = {}) => route(e.d, { method, path: p, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), ip: '5.5.5.5' });
  const opt = await r('OPTIONS', '/v1/requests');
  assert.equal(opt.status, 204);
  assert.equal(opt.headers['Access-Control-Allow-Origin'], '*');
  assert.match(opt.headers['Access-Control-Allow-Headers'], /Authorization/);
  assert.equal((await r('GET', '/nope')).status, 404);
  assert.equal((await r('GET', '/v1/setup')).status, 405);
  assert.equal((await r('POST', '/v1/requests', { body: {} })).status, 401);
  assert.equal((await r('POST', '/v1/setup', { body: 'x'.repeat(5000) })).status, 413);
  assert.equal((await r('POST', '/v1/setup', { body: '{}', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await r('POST', '/v1/setup', { body: '{bad' })).status, 400);
  const s = await r('POST', '/v1/setup', { body: { telemetry: false } });
  assert.equal(s.status, 201);
  assert.equal(s.headers['Cache-Control'], 'no-store');
  const tok = JSON.parse(s.body).pc_token;
  const bad = await r('POST', '/v1/requests', { body: { identity: 'SECRET-ECHO', tier: 'A', claim: readClaim }, headers: { authorization: `Bearer ${tok}` } });
  assert.equal(bad.status, 400);
  assert.ok(!bad.body.includes('SECRET-ECHO'));
  const logs = [];
  await route(e.d, { method: 'POST', path: '/v1/pair', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'SECRET-CODE' }), ip: '6.6.6.6' }, (l) => logs.push(l));
  assert.deepEqual(Object.keys(logs[0]).sort(), ['code', 'ms', 'route', 'status']);
  assert.ok(!JSON.stringify(logs).includes('SECRET'));
});
// ---- store parity / DynamoDB builders ----
test('conditions: memory evaluation and DynamoDB expression agree on structure', () => {
  const conds = [['status', '=', 'pending'], ['expires_at', '>', 5], ['last_seen', '>', 1], ['fp', '=', 'x'], ['status', 'in', ['a', 'b']], ['pk', 'not_exists'], ['sk', 'begins', 'REQ#'], ['x', '<>', 1]];
  const names = {};
  const values = {};
  const ex = toExpression(conds, names, values);
  assert.equal(ex, '#c0 = :c0 AND #c1 > :c1 AND #c2 > :c2 AND #c3 = :c3 AND #c4 IN (:c4_0, :c4_1) AND attribute_not_exists(#c5) AND begins_with(#c6, :c6) AND #c7 <> :c7');
  assert.deepEqual(names, { '#c0': 'status', '#c1': 'expires_at', '#c2': 'last_seen', '#c3': 'fp', '#c4': 'status', '#c5': 'pk', '#c6': 'sk', '#c7': 'x' });
  assert.equal(evalConds({ status: 'pending', expires_at: 6 }, [['status', '=', 'pending'], ['expires_at', '>', 5]]), true);
  assert.equal(evalConds(null, [['pk', 'not_exists']]), true);
  assert.equal(evalConds({}, [['x', '<>', 1]]), true, 'absent attribute satisfies <> like DynamoDB');
  assert.throws(() => evalConds({}, [['x', 'like', 1]]));
});
test('DynamoDB builders: update / transact parameters', () => {
  const u = build.update('T', 'ACC#a', 'REQ#r', { set: { status: 'allowed' }, remove: ['nonce'], add: { n: 1 }, setIfNotExists: { ttl: 9 } }, [['status', '=', 'pending']]);
  assert.equal(u.UpdateExpression, 'SET #u0 = :u0, #u1 = if_not_exists(#u1, :u1) ADD #u2 :u2 REMOVE #u3');
  assert.equal(u.ConditionExpression, '#c0 = :c0');
  assert.deepEqual(u.Key, { pk: 'ACC#a', sk: 'REQ#r' });
  const t = build.transact('T', [
    { type: 'update', pk: 'A', sk: 'G2#d', spec: { remove: ['nonce_hash'] }, conds: [['nonce_hash', '=', 'h']] },
    { type: 'update', pk: 'A', sk: 'REQ#r', spec: { set: { status: 'allowed' } }, conds: [['status', '=', 'pending']] },
  ]);
  assert.equal(t.TransactItems.length, 2);
  assert.equal(t.TransactItems[0].Update.ConditionExpression, '#t00 = :t00');
  assert.equal(t.TransactItems[1].Update.ConditionExpression, '#t10 = :t10');
  // within one item, condition and update placeholders must not collide
  for (const it of t.TransactItems) {
    const u2 = it.Update;
    const keys = Object.keys(u2.ExpressionAttributeNames);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys.some((k) => k.startsWith('#t')) && u2.UpdateExpression.includes('#t'));
  }
});
test('handler: GET /v1/widget reads the key from the query (manifest GET form); other routes ignore query strings', async () => {
  const e = env();
  const s = (await e.d.setup({ ip: '1.2.3.4', body: {} })).body;
  const p = (await e.d.pair({ ip: '1.2.3.4', body: { code: s.pairing_code } })).body;
  const r = (q, method = 'GET', path = '/v1/widget') => route(e.d, { method, path, query: q, headers: { 'x-evenhub-recipient-id': 'rcptQQQQ1234' }, body: '', ip: '1.2.3.4' });
  const ok = JSON.parse((await r(`key=${encodeURIComponent(p.widget_key)}`)).body);
  assert.equal(ok.summary, 'All clear');
  assert.equal((await e.d.pcStatus({ token: s.pc_token })).body.widget_bound, true);
  assert.equal(JSON.parse((await r('key=wrong')).body).summary, 'Not connected');
  assert.equal(JSON.parse((await r('')).body).summary, 'Not connected');
  assert.equal(JSON.parse((await r('x'.repeat(600))).body).summary, 'Not connected', 'oversized query ignored');
  const st = await route(e.d, { method: 'GET', path: '/v1/pc/status', query: `token=${s.pc_token}`, headers: {}, body: '', ip: '1.2.3.4' });
  assert.equal(st.status, 401, 'tokens in query strings are never accepted for other routes');
});
test('vendored policy is identical to tools/policy/policy.js', () => {
  const a = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'vendor', 'policy.js'), 'utf8');
  const b = fs.readFileSync(path.resolve(__dirname, '..', '..', 'tools', 'policy', 'policy.js'), 'utf8');
  assert.equal(a, b);
});
test('setup test notification survives closing the glasses app: still queued after G2 goes inactive, pairing kept', async () => {
  const e = env();
  const a = await paired(e);
  const rid = 'recipient-abc12345';
  await g2see(e, a); // the glasses app is open during setup
  await e.d.widget({ query: { key: a.wk }, recipient: rid }); // the Even App binds the recipient (Widget data request)
  const t = (await e.d.testNotification({ token: a.pc })).body;
  // While the app is open the Even App polls but does not accept; it acknowledges nothing.
  const open = (await e.d.notify({ body: { receivedIds: [] }, recipient: rid })).body.notification;
  assert.equal(open.id, t.id);
  // The user closes the app on the glasses (no G2 state calls for 5 minutes): the same event is still offered.
  e.clock.t += 5 * 60 * 1000;
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.g2_active, false);
  const later = (await e.d.notify({ body: { receivedIds: [] }, recipient: rid })).body.notification;
  assert.equal(later.id, t.id);
  assert.equal(later.description, 'ACT: Test notification');
  // Accepted → acknowledged on the next poll → gone; the pairing and tokens are untouched.
  assert.equal((await e.d.notify({ body: { receivedIds: [t.id] }, recipient: rid })).body.notification, null);
  assert.equal((await g2see(e, a)).label, a.label);
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.paired, true);
});

test('poll reports approver_active: true while the app reads state, false 10 s after it stops (Hook hands over to the PC)', async () => {
  const e = env();
  const a = await paired(e);
  await g2see(e, a);
  const r = await register(e, a);
  const p1 = (await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body;
  assert.deepEqual(p1, { status: 'pending', approver_active: true });
  e.clock.t += 4000;
  await g2see(e, a); // the phone or glasses screen keeps reading state
  e.clock.t += 4000;
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.approver_active, true);
  e.clock.t += 10001; // app closed / backgrounded: no state reads for > 10 s (the Hook keeps polling, so the request stays live)
  const p2 = (await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body;
  assert.deepEqual(p2, { status: 'pending', approver_active: false });
  // last on the phone carries whether its decided request expired
  await g2see(e, a);
  const pp = (await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body;
  assert.equal(pp.approver_active, true);
  await e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } });
  const st = await g2see(e, a);
  assert.equal(st.last.id, r.id);
  assert.equal(st.last.expired, false);
  e.clock.t += 121000;
  assert.equal((await g2see(e, a)).last.expired, true);
});
test('approver leaves, then a decision races the Hook withdrawal: the decision wins once, or the withdrawal wins and decide fails', async () => {
  // Hook order: withdraw (conditional on pending/deferred) → one final poll.
  const e = env();
  const a = await paired(e);
  await g2see(e, a);
  // (1) decision first: withdraw is a no-op, the final poll consumes the decision exactly once
  const r1 = await register(e, a);
  await e.d.poll({ token: a.pc, id: r1.id, body: { fp: r1.fp } });
  await e.d.decide({ token: a.g2, id: r1.id, body: { fp: r1.fp.slice(0, 8), decision: 'deny' } });
  await e.d.withdraw({ token: a.pc, id: r1.id, body: { fp: r1.fp } });
  assert.deepEqual((await e.d.poll({ token: a.pc, id: r1.id, body: { fp: r1.fp } })).body.decision, 'deny');
  await rejects(e.d.poll({ token: a.pc, id: r1.id, body: { fp: r1.fp } }), 409);
  // (2) withdrawal first: the late decision is refused (410) and the final poll reports expired (Kiro prompt)
  const r2 = await register(e, a);
  await e.d.poll({ token: a.pc, id: r2.id, body: { fp: r2.fp } });
  await e.d.withdraw({ token: a.pc, id: r2.id, body: { fp: r2.fp } });
  await rejects(e.d.decide({ token: a.g2, id: r2.id, body: { fp: r2.fp.slice(0, 8), decision: 'deny' } }), 410);
  await rejects(e.d.poll({ token: a.pc, id: r2.id, body: { fp: r2.fp } }), 410);
  const st = await g2see(e, a);
  assert.notEqual(st.last && st.last.id, r2.id, 'no decision recorded for the withdrawn request');
});

// ---- BUG-02: glasses notifications (offer vs acknowledgment, coalescing, expiry, priority) ----
async function boundRecipient(e, a, rid = 'recipient-bug02-1') {
  await e.d.widget({ query: { key: a.wk }, recipient: rid });
  return rid;
}
const offer = async (e, rid, receivedIds = []) => (await e.d.notify({ body: { receivedIds }, recipient: rid })).body.notification;
test('BUG-02: turn ends while the app is open are not replayed one per poll later: only the newest turn end is kept', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a);
  for (let i = 0; i < 5; i++) {
    await e.d.turnEnd({ token: a.pc, body: { session_tag: 'abcd1234' } });
    e.clock.t += 20000;
    assert.ok(await offer(e, rid), 'offered while the app is open (the Even App does not accept, so no acknowledgment)');
  }
  const n1 = await offer(e, rid);
  assert.equal(n1.description, 'Kiro: Turn ended');
  assert.equal(n1.title, undefined, 'no title: the glasses show the app name as the source');
  assert.equal(await offer(e, rid, [n1.id]), null, 'after acknowledging the newest one nothing older follows');
  assert.equal((await e.store.query(`ACC#${a.account}`, 'NTF#')).length, 0);
});
test('BUG-02: a turn-end notification expires after 5 minutes; an approval notification after 10 minutes', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a);
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'abcd1234' } });
  e.clock.t += 5 * 60 * 1000 - 1;
  assert.equal((await offer(e, rid)).description, 'Kiro: Turn ended');
  e.clock.t += 1;
  assert.equal(await offer(e, rid), null);
  await e.d.notice({ token: a.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: [], display: 'npm test', session_tag: 'eeee0000' } });
  e.clock.t += 9 * 60 * 1000;
  assert.equal((await offer(e, rid)).description, 'Kiro: Approval needed');
  e.clock.t += 60 * 1000;
  assert.equal(await offer(e, rid), null);
});
test('BUG-02: approval notifications come before the turn end; a turn end removes its session approvals even if already offered', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a);
  const notice = (tag) => e.d.notice({ token: a.pc, body: { tier: 'B', kind: 'write', tool: 'fs_write', capability: 'fs_write', reasons: [], display: '/w/a.js', session_tag: tag } });
  await notice('aaaa0001');
  e.clock.t += 1000;
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'bbbb0002' } }); // another session ends
  e.clock.t += 1000;
  const first = await offer(e, rid);
  assert.equal(first.description, 'Kiro: Approval needed', 'approval first, although the turn end is newer');
  // the approval was offered (app open, not accepted); its session then ends → it is removed regardless of the offer
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'aaaa0001' } });
  const next = await offer(e, rid);
  assert.equal(next.description, 'Kiro: Turn ended');
  const kinds = (await e.store.query(`ACC#${a.account}`, 'NTF#')).map((x) => x.kind);
  assert.deepEqual(kinds, ['turn'], 'one turn end left (the older turn end was replaced), no approval');
});
test('BUG-02: acknowledgments only remove the acknowledged ids, also when they race with replacement', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a);
  await e.d.notice({ token: a.pc, body: { tier: 'C', kind: 'unknown', tool: 'x', capability: 'mcp', reasons: [], session_tag: 'cccc0003' } });
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'dddd0004' } });
  const t1 = (await e.store.query(`ACC#${a.account}`, 'NTF#')).find((x) => x.kind === 'turn').id;
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'dddd0004' } }); // replaces t1 before the App acknowledges it
  const appr = await offer(e, rid);
  assert.equal(appr.description, 'Kiro: Approval needed');
  // the App acknowledges the replaced turn end (already gone) and the approval: only the approval is removed
  const next = await offer(e, rid, [t1, appr.id]);
  assert.equal(next.description, 'Kiro: Turn ended');
  assert.notEqual(next.id, t1);
  assert.equal(await offer(e, rid, [t1, appr.id, next.id]), null);
  // repeated acknowledgments are harmless
  assert.equal(await offer(e, rid, [t1, appr.id, next.id]), null);
});
test('test notification text and no title', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a);
  await e.d.testNotification({ token: a.pc });
  const n = await offer(e, rid);
  assert.deepEqual(Object.keys(n).sort(), ['available', 'description', 'id']);
  assert.equal(n.description, 'ACT: Test notification');
});

test('approval notifications: resolved by the session\'s next permission request (notice or request) and expire after 10 minutes; other sessions are untouched', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a, 'recipient-resolve-1');
  const notice = (tag) => e.d.notice({ token: a.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: [], display: 'npm test', session_tag: tag } });
  const kinds = async () => (await e.store.query(`ACC#${a.account}`, 'NTF#')).map((x) => `${x.kind}:${x.session_tag}`);
  await notice('aaaa0001');
  await notice('bbbb0002');
  // session aaaa0001 asks again (its previous prompt was answered on the PC): the old approval is replaced
  e.clock.t += 1000;
  await notice('aaaa0001');
  assert.deepEqual((await kinds()).sort(), ['approval:aaaa0001', 'approval:bbbb0002']);
  const st = await g2see(e, a);
  assert.equal(st.notices.filter((x) => x.state === 'waiting_on_pc').length, 2, 'one waiting notice per session');
  // session bbbb0002 registers a remote-approvable request: its approval notification is resolved
  await register(e, a, { identity: 'c'.repeat(64), session_tag: 'bbbb0002' });
  assert.deepEqual(await kinds(), ['approval:aaaa0001']);
  // the setup test request (test: true) resolves nothing
  await e.d.register({ token: a.pc, body: { identity: 'd'.repeat(64), tier: 'A', claim: { kind: 'test', display: 'Setup test: press Allow (nothing will run)' }, reasons: [], session_tag: null, test: true } });
  assert.deepEqual(await kinds(), ['approval:aaaa0001']);
  // 10-minute expiry, counted from the latest notice of aaaa0001
  e.clock.t += 10 * 60 * 1000 - 1;
  assert.equal((await offer(e, rid)).description, 'Kiro: Approval needed');
  e.clock.t += 1;
  assert.equal(await offer(e, rid), null);
});
test('compatibility: notification items written by the 0.2.0 relay (title, sent, old texts) are handled', async () => {
  const e = env();
  const a = await paired(e);
  const rid = await boundRecipient(e, a, 'recipient-legacy-1');
  const n = e.clock.t;
  const pk = `ACC#${a.account}`;
  await e.store.put({ pk, sk: `NTF#${String(n - 2000).padStart(15, '0')}#turn-legacy00001`, id: 'turn-legacy00001', kind: 'turn', title: 'Agent Control Tower', description: 'Your agent finished a turn.', session_tag: 'eeee0005', created: n - 2000, ttl: Math.floor(n / 1000) + 1800 });
  await e.store.put({ pk, sk: `NTF#${String(n - 1000).padStart(15, '0')}#approval-legacy1`, id: 'approval-legacy1', kind: 'approval', title: 'Agent Control Tower', description: 'An approval is waiting on your PC.', session_tag: 'eeee0005', created: n - 1000, sent: true, ttl: Math.floor(n / 1000) + 1800 });
  const first = await offer(e, rid);
  assert.deepEqual(first, { available: true, id: 'approval-legacy1', description: 'An approval is waiting on your PC.' }, 'legacy approval first, without a title');
  // a new turn end of that session removes the legacy approval (despite sent: true) and replaces the legacy turn end
  await e.d.turnEnd({ token: a.pc, body: { session_tag: 'eeee0005' } });
  const items = await e.store.query(pk, 'NTF#');
  assert.deepEqual(items.map((x) => [x.kind, x.description]), [['turn', 'Kiro: Turn ended']]);
  // an old legacy turn end older than 5 minutes is never offered
  await e.store.put({ pk, sk: `NTF#${String(n - 6 * 60000).padStart(15, '0')}#turn-legacy00002`, id: 'turn-legacy00002', kind: 'turn', title: 'Agent Control Tower', description: 'Your agent finished a turn.', session_tag: null, created: n - 6 * 60000, ttl: Math.floor(n / 1000) + 1800 });
  const ids = [];
  for (let k = 0; k < 3; k++) {
    const x = await offer(e, rid, ids);
    if (!x) break;
    ids.push(x.id);
  }
  assert.ok(!ids.includes('turn-legacy00002'));
});

// ---- BUG-03 / BUG-04: pairing state after Disconnect, recipient bindings ----
const rcptGet = (e, r) => e.store.get(`RCPT#${T.sha256(r)}`, 'RCPT');
const notifyFor = async (e, r) => (await e.d.notify({ body: { receivedIds: [] }, recipient: r })).body.notification;
async function pairAgain(e, a, ip = '9.9.9.9') {
  const code = (await e.d.pcPairingCode({ token: a.pc })).body.pairing_code;
  const p = (await e.d.pair({ ip, body: { code } })).body;
  return { ...a, g2: p.g2_token, wk: p.widget_key };
}
test('BUG-03: after Disconnect the PC sees no phone and no Widget; pair keeps the account and pairs again', async () => {
  const e = env();
  const a = await paired(e);
  await e.d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' });
  let st = (await e.d.pcStatus({ token: a.pc })).body;
  assert.equal(st.paired, true);
  assert.equal(st.widget_bound, true);
  await e.d.disconnect({ token: a.g2 });
  st = (await e.d.pcStatus({ token: a.pc })).body;
  assert.equal(st.paired, false, 'no paired phone left');
  assert.equal(st.widget_bound, false);
  assert.equal(st.label, a.label, 'same account');
  const b = await pairAgain(e, a);
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.paired, true);
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.widget_bound, false, 'until the Widget loads again');
  await e.d.widget({ body: { key: b.wk }, recipient: 'rcptPHONE001' });
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.widget_bound, true);
  await e.d.testNotification({ token: a.pc });
  assert.ok(await notifyFor(e, 'rcptPHONE001'), 'notifications again after re-pairing');
});
test('BUG-03: an expired phone token counts as unpaired before the DynamoDB TTL removes it; expired bindings deliver nothing', async () => {
  const e = env();
  const a = await paired(e);
  await e.d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' });
  await e.d.testNotification({ token: a.pc });
  e.clock.t += 91 * 24 * 3600 * 1000; // unused for 91 days; MemoryStore never deletes by TTL
  assert.ok(await e.store.get(`TOK#${T.sha256(a.g2)}`, 'TOK'), 'item still stored');
  const st = (await e.d.pcStatus({ token: a.pc })).body;
  assert.equal(st.paired, false);
  assert.equal(st.widget_bound, false);
  assert.equal(await notifyFor(e, 'rcptPHONE001'), null);
  // a binding past its own TTL delivers nothing even while the phone token is live
  const f = env();
  const c = await paired(f);
  await f.d.widget({ body: { key: c.wk }, recipient: 'rcptPHONE002' });
  await f.store.update(`RCPT#${T.sha256('rcptPHONE002')}`, 'RCPT', { set: { ttl: Math.floor(f.clock.t / 1000) - 1 } });
  await f.d.testNotification({ token: c.pc });
  assert.equal(await notifyFor(f, 'rcptPHONE002'), null);
});
test('BUG-04: Disconnect removes only this phone\'s bindings; the other phone keeps auth, approvals, Widget and notifications', async () => {
  const e = env();
  const a = await paired(e);
  const p2 = await pairAgain(e, a); // second phone on the same account
  await e.d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' });
  await e.d.widget({ body: { key: p2.wk }, recipient: 'rcptPHONE002' });
  await e.d.disconnect({ token: a.g2 });
  assert.equal(await rcptGet(e, 'rcptPHONE001'), null, 'phone 1 binding deleted (global)');
  assert.equal(await e.store.get(`ACC#${a.account}`, `RCPT#${T.sha256('rcptPHONE001')}`), null, 'and account side');
  assert.equal((await rcptGet(e, 'rcptPHONE002')).device !== undefined, true);
  const st = (await e.d.pcStatus({ token: a.pc })).body;
  assert.equal(st.paired, true);
  assert.equal(st.widget_bound, true);
  await e.d.testNotification({ token: a.pc });
  assert.equal(await notifyFor(e, 'rcptPHONE001'), null, 'disconnected phone gets nothing');
  assert.ok(await notifyFor(e, 'rcptPHONE002'), 'other phone still notified');
  assert.equal((await e.d.widget({ body: { key: p2.wk }, recipient: 'rcptPHONE002' })).body.summary, 'All clear');
  assert.equal((await e.d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' })).body.summary, 'Not connected');
  assert.equal(await rcptGet(e, 'rcptPHONE001'), null, 'a revoked key cannot bind again');
  const r = await register(e, a);
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } }), 401);
  await e.d.decide({ token: p2.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'deny' } });
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.decision, 'deny', 'other phone still decides');
});
test('BUG-04: bindings written before the fix (no device): no delivery once no phone is paired; removed by the last Disconnect', async () => {
  // Leftover of a phone disconnected under the old relay (eager-puffin, snowy-zebra): tokens gone, binding kept.
  const e = env();
  const a = await paired(e);
  const legacy = async (acct, r) => {
    const rh = T.sha256(r);
    await e.store.put({ pk: `RCPT#${rh}`, sk: 'RCPT', account: acct, ttl: Math.floor(e.clock.t / 1000) + 90 * 86400 });
    await e.store.put({ pk: `ACC#${acct}`, sk: `RCPT#${rh}`, created: e.clock.t, ttl: Math.floor(e.clock.t / 1000) + 90 * 86400 });
  };
  await legacy(a.account, 'rcptLEGACY01');
  await e.d.testNotification({ token: a.pc });
  assert.ok(await notifyFor(e, 'rcptLEGACY01'), 'delivers while the account has a paired phone');
  await e.d.disconnect({ token: a.g2 });
  assert.equal(await rcptGet(e, 'rcptLEGACY01'), null, 'last Disconnect removes legacy bindings');
  // old-relay leftover: phone tokens already revoked, binding still stored → nothing delivered, PC sees unpaired
  const b = await paired(e, { ip: '2.2.2.2' });
  await legacy(b.account, 'rcptLEGACY02');
  for (const d of await e.store.query(`ACC#${b.account}`, 'DEV#')) {
    if (d.scope !== 'pc') await e.store.del(`TOK#${d.token_hash}`, 'TOK'), await e.store.del(d.pk, d.sk);
  }
  await e.d.testNotification({ token: b.pc });
  assert.equal(await notifyFor(e, 'rcptLEGACY02'), null);
  assert.deepEqual([(await e.d.pcStatus({ token: b.pc })).body.paired, (await e.d.pcStatus({ token: b.pc })).body.widget_bound], [false, false]);
  // re-pairing the same phone and loading the Widget re-writes the binding with the new device
  const b2 = await pairAgain(e, b);
  await e.d.widget({ body: { key: b2.wk }, recipient: 'rcptLEGACY02' });
  assert.ok((await rcptGet(e, 'rcptLEGACY02')).device);
  assert.ok(await notifyFor(e, 'rcptLEGACY02'));
});
test('BUG-04 races: a Widget load in flight cannot restore a binding revoked by Disconnect; a late Disconnect keeps the re-paired binding', async () => {
  class HookStore extends MemoryStore {
    async transact(ops) {
      if (this.before) {
        const f = this.before;
        this.before = null;
        await f();
      }
      return super.transact(ops);
    }
  }
  const clock = { t: 1_800_000_000_000 };
  const store = new HookStore();
  const d = createDomain({ store, now: () => clock.t });
  const e = { clock, store, d };
  const a = await paired(e);
  // 1) Widget authenticated, then Disconnect runs, then the Widget tries to write the binding
  store.before = () => d.disconnect({ token: a.g2 });
  assert.equal((await d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' })).body.summary, 'Not connected');
  assert.equal(await rcptGet(e, 'rcptPHONE001'), null);
  assert.equal(await e.store.get(`ACC#${a.account}`, `RCPT#${T.sha256('rcptPHONE001')}`), null);
  // 2) Widget binding committed first, Disconnect after → removed
  const b = await pairAgain(e, a);
  await d.widget({ body: { key: b.wk }, recipient: 'rcptPHONE001' });
  // 3) same phone re-pairs (new device) and binds before the old device's Disconnect is processed → kept
  const c = await pairAgain(e, a, '8.8.8.8');
  await d.widget({ body: { key: c.wk }, recipient: 'rcptPHONE001' });
  await d.disconnect({ token: b.g2 });
  assert.equal((await rcptGet(e, 'rcptPHONE001')).device, (await e.store.get(`TOK#${T.sha256(c.wk)}`, 'TOK')).device);
  await d.testNotification({ token: a.pc });
  assert.ok(await notifyFor(e, 'rcptPHONE001'));
  // 4) notify and Disconnect: notify never writes bindings
  await d.disconnect({ token: c.g2 });
  await notifyFor(e, 'rcptPHONE001');
  assert.equal(await rcptGet(e, 'rcptPHONE001'), null);
});
test('BUG-03: unpaired account: the Hook still hands over to Kiro (approver inactive), the old phone cannot decide', async () => {
  const e = env();
  const a = await paired(e);
  await g2see(e, a);
  await e.d.disconnect({ token: a.g2 });
  e.clock.t += 11000;
  const r = await register(e, a);
  assert.equal(r.g2_active, false);
  assert.equal((await e.d.poll({ token: a.pc, id: r.id, body: { fp: r.fp } })).body.approver_active, false);
  await rejects(e.d.decide({ token: a.g2, id: r.id, body: { fp: r.fp.slice(0, 8), decision: 'allow' } }), 401);
  await e.d.withdraw({ token: a.pc, id: r.id, body: { fp: r.fp } });
});
test('BUG-03: DynamoDB reads per status call (1 phone, 1 binding) and per notify call', async () => {
  const e = env();
  const a = await paired(e);
  await e.d.widget({ body: { key: a.wk }, recipient: 'rcptPHONE001' });
  const count = { get: 0, query: 0, put: 0, update: 0, del: 0, transact: 0 };
  for (const k of Object.keys(count)) {
    const orig = e.store[k].bind(e.store);
    e.store[k] = (...x) => (count[k]++, orig(...x));
  }
  await e.d.pcStatus({ token: a.pc });
  assert.deepEqual(count, { get: 5, query: 3, put: 0, update: 0, del: 0, transact: 0 }); // before the fix: get 3, query 1
  for (const k of Object.keys(count)) count[k] = 0;
  await e.d.notify({ body: { receivedIds: [] }, recipient: 'rcptPHONE001' });
  assert.deepEqual(count, { get: 3, query: 1, put: 0, update: 1, del: 0, transact: 0 }); // before the fix: get 1 (+ telemetry), query 1
});
test('TTL: an unpaired account stops working after 24 hours even before the DynamoDB TTL deletes it; paired accounts are unaffected', async () => {
  const e = env();
  const s = (await e.d.setup({ ip: '1.1.1.1', body: {} })).body;
  const a = await paired(e, { ip: '2.2.2.2' });
  e.clock.t += 24 * 3600 * 1000 + 1000;
  assert.ok(await e.store.get(`ACC#${s.account_id}`, 'META'), 'still stored');
  await rejects(e.d.pcStatus({ token: s.pc_token }), 401);
  await rejects(e.d.pcPairingCode({ token: s.pc_token }), 401);
  assert.equal((await e.d.pcStatus({ token: a.pc })).body.paired, true, 'paired account keeps working');
});
