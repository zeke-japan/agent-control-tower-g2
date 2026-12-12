'use strict';
// Hook ↔ cloud relay end-to-end tests against the local cloud server (in-memory store). Temp HOME only.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { startLocalCloud } = require('../../../cloud/local-server');
const H = require('../lib/hook');
const { paths } = require('../lib/paths');
const { writeCredentials } = require('../lib/credentials');

H.C.pollMs = 30; // fast polling in tests
let cloud;
before(async () => (cloud = await startLocalCloud()));
after(async () => cloud.close());

async function account(ip) {
  const s = (await cloud.domain.setup({ ip, body: {} })).body;
  const pr = (await cloud.domain.pair({ ip, body: { code: s.pairing_code } })).body;
  return { pc: s.pc_token, g2: pr.g2_token, account: s.account_id };
}
async function env({ ip = `10.0.0.${Math.floor(Math.random() * 250)}` } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-hook-')));
  const p = paths(home);
  fs.mkdirSync(p.sandboxDir, { recursive: true });
  fs.writeFileSync(p.sandboxFile, 'hello\n');
  const a = await account(ip);
  const creds = { api: cloud.url, pc_token: a.pc, session_key: crypto.randomBytes(32).toString('hex'), label: 'x', account_id: a.account };
  writeCredentials(p.credentials, creds);
  return { home, p, a, creds };
}
const readInput = (file) => ({ hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 'sess-1', tool_name: 'read_file', tool_input: { path: file, limit: null, offset: null }, permission: { capability: 'fs_read', resource: file } });
const g2 = (e) => cloud.domain.g2State({ token: e.a.g2 });
// Drive G2 while the Hook waits: wait until a request is visible, then act.
async function whenVisible(e, fn) {
  for (let i = 0; i < 200; i++) {
    const s = (await g2(e)).body;
    if (s.current) return fn(s.current);
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('request never visible');
}
const storeDump = () => JSON.stringify([...cloud.store.items.values()]);

test('no G2 open → hands over to the PC at once (withdraw + waiting-on-PC notice)', async () => {
  const e = await env();
  const t0 = Date.now();
  const r = await H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds });
  assert.deepEqual(r, { decision: null, outcome: 'g2_inactive' });
  assert.ok(Date.now() - t0 < 1000, 'no waiting');
  const s = (await g2(e)).body;
  assert.equal(s.current, null);
  assert.equal(s.notices[0].state, 'waiting_on_pc');
  assert.equal(s.notices[0].display, '~/agent-control-tower-sandbox/hello.txt');
});
test('G2 open: Deny on G2 → deny decision', async () => {
  const e = await env();
  await g2(e);
  const [r] = await Promise.all([
    H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds }),
    whenVisible(e, (c) => cloud.domain.decide({ token: e.a.g2, id: c.id, body: { fp: c.fp, decision: 'deny' } })),
  ]);
  assert.deepEqual(r, { decision: 'deny', outcome: 'deny' });
  assert.deepEqual(H.output('deny'), { hookSpecificOutput: { decision: { behavior: 'deny', message: H.DENY_MESSAGE } } });
});
test('G2 open: Allow in two steps → allow decision (after the safety re-check)', async () => {
  const e = await env();
  await g2(e);
  const [r] = await Promise.all([
    H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds }),
    whenVisible(e, async (c) => {
      const i = (await cloud.domain.intent({ token: e.a.g2, id: c.id, body: { fp: c.fp } })).body;
      await cloud.domain.decide({ token: e.a.g2, id: c.id, body: { fp: c.fp, decision: 'allow', nonce: i.nonce } });
    }),
  ]);
  assert.deepEqual(r, { decision: 'allow', outcome: 'allow' });
});
test('Allow is not applied if the file is swapped for a symlink before the decision arrives', async () => {
  const e = await env();
  await g2(e);
  const secret = path.join(e.home, 'secret.txt');
  fs.writeFileSync(secret, 'x');
  const [r] = await Promise.all([
    H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds }),
    whenVisible(e, async (c) => {
      fs.rmSync(e.p.sandboxFile);
      fs.symlinkSync(secret, e.p.sandboxFile);
      const i = (await cloud.domain.intent({ token: e.a.g2, id: c.id, body: { fp: c.fp } })).body;
      await cloud.domain.decide({ token: e.a.g2, id: c.id, body: { fp: c.fp, decision: 'allow', nonce: i.nonce } });
    }),
  ]);
  assert.deepEqual(r, { decision: null, outcome: 'recheck_failed' });
});
test('"Use PC" on G2 → the Hook ends at once without a decision', async () => {
  const e = await env();
  await g2(e);
  const [r] = await Promise.all([
    H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds }),
    whenVisible(e, (c) => cloud.domain.defer({ token: e.a.g2, id: c.id, body: { fp: c.fp } })),
  ]);
  assert.deepEqual(r, { decision: null, outcome: 'deferred_to_pc' });
});
test('B (shell) and C (unknown tool) only notify; nothing of tool_input reaches the cloud', async () => {
  const e = await env();
  const before = cloud.store.size();
  const b = await H.decidePermission({ hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's', tool_name: 'execute_bash', tool_input: { command: 'npm test', description: 'SECRET-DESCRIPTION', run_in_background: false }, permission: { capability: 'shell' } }, { p: e.p, creds: e.creds });
  assert.deepEqual(b, { decision: null, outcome: 'b_notice' });
  const w = await H.decidePermission({ hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's', tool_name: 'str_replace', tool_input: { path: '/w/a.js', oldStr: 'SECRET-OLD', newStr: 'SECRET-NEW', replace_all: false }, permission: { capability: 'fs_write', resource: '/w/a.js' } }, { p: e.p, creds: e.creds });
  assert.equal(w.outcome, 'b_notice');
  const c = await H.decidePermission({ hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: '@db/query', tool_input: { sql: 'SECRET-SQL' }, permission: { capability: 'mcp' } }, { p: e.p, creds: e.creds });
  assert.equal(c.outcome, 'c_notice');
  assert.ok(cloud.store.size() > before);
  const dump = storeDump();
  for (const s of ['SECRET-DESCRIPTION', 'SECRET-OLD', 'SECRET-NEW', 'SECRET-CWD', 'SECRET-SESSION', 'SECRET-SQL', 'sess-1']) assert.ok(!dump.includes(s), s);
  const s = (await g2(e)).body;
  assert.ok(s.notices.some((n) => n.display === 'npm test'));
  assert.ok(s.notices.some((n) => n.kind === 'mcp' && n.display === undefined));
});
test('network failure → no decision, fast', async () => {
  const e = await env();
  const t0 = Date.now();
  const r = await H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: { ...e.creds, api: 'http://127.0.0.1:1' } });
  assert.deepEqual(r, { decision: null, outcome: 'register_failed' });
  assert.ok(Date.now() - t0 < 3500);
});
test('timeout → withdraw, no decision', async () => {
  const e = await env();
  await g2(e);
  const old = H.C.deadlineMs;
  H.C.deadlineMs = 200;
  try {
    const r = await H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds });
    assert.deepEqual(r, { decision: null, outcome: 'timeout' });
  } finally {
    H.C.deadlineMs = old;
  }
  assert.equal((await g2(e)).body.current, null);
});
test('turn end queues a generic notification and marks this session past', async () => {
  const e = await env();
  await H.decidePermission({ hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 'sess-T', tool_name: 'execute_bash', tool_input: { command: 'ls', description: '', run_in_background: false }, permission: { capability: 'shell' } }, { p: e.p, creds: e.creds });
  await H.turnEnd({ hook_event_name: 'Stop', session_id: 'sess-T' }, e.creds);
  const s = (await g2(e)).body;
  assert.equal(s.notices[0].state, 'past');
  const q = await cloud.store.query(`ACC#${e.a.account}`, 'NTF#');
  assert.ok(q.some((n) => n.kind === 'turn' && n.description === 'Kiro: Turn ended'));
  assert.ok(!q.some((n) => n.kind === 'approval'), "the session's approval notification is removed at its turn end");
});
// ---- the real process (stdin → stdout), as Kiro runs it ----
function runHook(home, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.resolve(__dirname, '..', 'lib', 'hook.js')], { env: { ...process.env, ACT_HOME: home } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}
test('process: exit 0 and no output for bad input, kill switch, missing / too-open credentials', async () => {
  const e = await env();
  for (const stdin of ['{bad', '[]', 'x'.repeat(300 * 1024)]) {
    const r = await runHook(e.home, stdin);
    assert.deepEqual(r, { code: 0, out: '' });
  }
  fs.writeFileSync(e.p.disabledFlag, '');
  assert.deepEqual(await runHook(e.home, readInput(e.p.sandboxFile)), { code: 0, out: '' });
  assert.equal(JSON.parse(fs.readFileSync(e.p.lastRun, 'utf8')).outcome, 'disabled');
  fs.rmSync(e.p.disabledFlag);
  fs.chmodSync(e.p.credentials, 0o644);
  assert.deepEqual(await runHook(e.home, readInput(e.p.sandboxFile)), { code: 0, out: '' });
  assert.equal(JSON.parse(fs.readFileSync(e.p.lastRun, 'utf8')).outcome, 'credentials_permissions_too_open');
  fs.rmSync(e.p.credentials);
  assert.deepEqual(await runHook(e.home, readInput(e.p.sandboxFile)), { code: 0, out: '' });
  assert.equal(JSON.parse(fs.readFileSync(e.p.lastRun, 'utf8')).outcome, 'credentials_missing');
});
test('process: G2 Deny reaches Kiro as a deny decision on stdout', async () => {
  const e = await env();
  await g2(e);
  const [r] = await Promise.all([
    runHook(e.home, readInput(e.p.sandboxFile)),
    whenVisible(e, (c) => cloud.domain.decide({ token: e.a.g2, id: c.id, body: { fp: c.fp, decision: 'deny' } })),
  ]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { decision: { behavior: 'deny', message: H.DENY_MESSAGE } } });
});
test('vendored policy modules are identical to tools/policy', () => {
  for (const f of ['policy.js', 'config.js']) {
    assert.equal(fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'vendor', f), 'utf8'), fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'tools', 'policy', f), 'utf8'), f);
  }
});
// ---- approver leaves while the Hook waits (phone closed / backgrounded / offline) ----
async function clockCloud() {
  const clock = { offset: 0 };
  const c = await startLocalCloud({ now: () => Date.now() + clock.offset });
  const s = (await c.domain.setup({ ip: '10.9.9.9', body: {} })).body;
  const pr = (await c.domain.pair({ ip: '10.9.9.9', body: { code: s.pairing_code } })).body;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-hook-')));
  const p = paths(home);
  fs.mkdirSync(p.sandboxDir, { recursive: true });
  fs.writeFileSync(p.sandboxFile, 'hello\n');
  const creds = { api: c.url, pc_token: s.pc_token, session_key: crypto.randomBytes(32).toString('hex'), label: 'x', account_id: s.account_id };
  return { c, clock, p, creds, g2: pr.g2_token };
}
test('approver leaves mid-wait → the Hook withdraws and hands over to the PC within a few polls (no decision)', async () => {
  const e = await clockCloud();
  try {
    await e.c.domain.g2State({ token: e.g2 }); // the app is open at registration
    const run = H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds });
    // wait until the request is visible, then "close the app": no more state reads, and 11 s pass on the server clock
    for (let i = 0; i < 100 && !(await e.c.domain.g2State({ token: e.g2 })).body.current; i++) await new Promise((r) => setTimeout(r, 10));
    e.clock.offset += 11000;
    const r = await run;
    assert.deepEqual(r, { decision: null, outcome: 'approver_left' });
    const st = (await e.c.domain.g2State({ token: e.g2 })).body;
    assert.equal(st.current, null, 'withdrawn: no longer decidable');
    assert.equal(st.notices[0].state, 'waiting_on_pc');
  } finally {
    await e.c.close();
  }
});
test('decision just before the hand-over wins exactly once (Allow applied after the re-check; never both)', async () => {
  const e = await clockCloud();
  try {
    await e.c.domain.g2State({ token: e.g2 });
    const run = H.decidePermission(readInput(e.p.sandboxFile), { p: e.p, creds: e.creds });
    let cur = null;
    for (let i = 0; i < 100 && !(cur = (await e.c.domain.g2State({ token: e.g2 })).body.current); i++) await new Promise((r) => setTimeout(r, 10));
    const i = (await e.c.domain.intent({ token: e.g2, id: cur.id, body: { fp: cur.fp } })).body;
    // the approver goes away right after confirming: the Hook sees approver_active false, withdraws, and the final poll consumes Allow
    const orig = e.c.domain.poll;
    let decided = false;
    e.c.domain.poll = async (args) => {
      const out = await orig(args);
      if (!decided && out.body.status === 'pending') {
        decided = true;
        await e.c.domain.decide({ token: e.g2, id: cur.id, body: { fp: cur.fp, decision: 'allow', nonce: i.nonce } });
        e.clock.offset += 11000;
      }
      return out;
    };
    const r = await run;
    e.c.domain.poll = orig;
    assert.deepEqual(r, { decision: 'allow', outcome: 'allow' });
    const last = (await e.c.domain.g2State({ token: e.g2 })).body.last;
    assert.equal(last.id, cur.id);
    assert.equal(last.status, 'consumed', 'consumed once by the final poll; the withdrawal did not override it');
  } finally {
    await e.c.close();
  }
});
