'use strict';
// Setup CLI end-to-end tests against the local cloud (in-memory) with temporary HOMEs only.
// The phone, glasses, Even App Widget and notification ack are simulated through the cloud's domain functions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { startLocalCloud } = require('../../../cloud/local-server');
const { run, parseArgs } = require('../lib/cli');
const { shq, shellWords } = require('../lib/cli/util');
const { paths } = require('../lib/paths');
const { call, CallError } = require('../lib/api');
const { writeCredentials } = require('../lib/credentials');
const H = require('../lib/hook');
H.C.pollMs = 30;
const VERSION = require('../package.json').version;

const fastSleep = () => new Promise((r) => setTimeout(r, 4));
const mkHome = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-cli-')));
const sink = () => ({ text: '', write(s) { this.text += s; } });
const tree = (root) => {
  const out = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const f = path.join(d, n);
      const st = fs.lstatSync(f);
      out.push(path.relative(root, f) + (st.isDirectory() ? '/' : ''));
      if (st.isDirectory()) walk(f);
    }
  };
  walk(root);
  return out;
};
const snapshot = (root) => Object.fromEntries(tree(root).filter((f) => !f.endsWith('/')).map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
const mode = (f) => fs.statSync(f).mode & 0o777;

// Simulated phone + glasses + Even App. Runs until stop().
function startPhone(cloud, out, { ip = '10.1.1.1' } = {}) {
  const rec = 'recipient-abcdef12';
  let stopped = false;
  const st = { paired: false, tests: 0, g2: null, wk: null };
  const loop = (async () => {
    while (!stopped) {
      try {
        if (!st.paired) {
          const m = out.text.match(/\b([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})\b/);
          if (m) {
            const r = (await cloud.domain.pair({ ip, body: { code: m[1] } })).body;
            st.g2 = r.g2_token;
            st.wk = r.widget_key;
            st.paired = true;
          }
        } else {
          const s = (await cloud.domain.g2State({ token: st.g2 })).body;
          if (s.current && s.current.test) {
            const i = (await cloud.domain.intent({ token: st.g2, id: s.current.id, body: { fp: s.current.fp } })).body;
            await cloud.domain.decide({ token: st.g2, id: s.current.id, body: { fp: s.current.fp, decision: 'allow', nonce: i.nonce } });
            st.tests++;
          }
          if (st.tests > 0) {
            await cloud.domain.widget({ body: { key: st.wk }, recipient: rec });
            await cloud.domain.notify({ body: { receivedIds: [] }, recipient: rec });
          }
        }
      } catch {
        /* the CLI may not be waiting yet */
      }
      await new Promise((r) => setTimeout(r, 8));
    }
  })();
  return { st, stop: async () => { stopped = true; await loop; } };
}
function env(cloud, extra = {}) {
  const home = extra.home || mkHome();
  const out = sink();
  return {
    home, out, p: paths(home), cloud,
    opts: { home, api: cloud.url, stdin: Readable.from([]), stdout: out, isTTY: false, sleep: fastSleep, ...extra.opts },
  };
}
const again = (e, opts = {}) => {
  const out = sink();
  return { ...e, out, opts: { ...e.opts, stdout: out, ...opts } };
};
async function runWithPhone(e, argv) {
  const phone = startPhone(e.cloud, e.out);
  try {
    return await run(argv, e.opts);
  } finally {
    await phone.stop();
  }
}
function seedKiro(home) {
  fs.mkdirSync(path.join(home, '.kiro', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(home, '.kiro', 'settings'), { recursive: true });
  fs.writeFileSync(path.join(home, '.kiro', 'settings', 'permissions.yaml'), 'allow:\n  - fs_read\n');
  fs.writeFileSync(path.join(home, '.kiro', 'hooks', 'other.json'), JSON.stringify({ version: 'v1', hooks: [{ name: 'their-guard', trigger: 'PermissionRequest', matcher: '*', action: { type: 'command', command: 'true' }, enabled: true }] }, null, 2));
}
const withCloud = (fn) => async () => {
  const cloud = await startLocalCloud();
  try {
    await fn(cloud);
  } finally {
    await cloud.close();
  }
};
const accounts = (cloud) => [...cloud.store.items.values()].filter((i) => i.sk === 'META');

test('no consent (empty, EOF, "no", other text, non-TTY without --yes) → exit 1 and nothing created', withCloud(async (cloud) => {
  for (const input of [['\n'], [], ['no\n'], ['maybe\n'], ['yess\n']]) {
    const e = env(cloud, { opts: { stdin: Readable.from(input), isTTY: true } });
    assert.equal(await run(['setup'], e.opts), 1, JSON.stringify(input));
    assert.match(e.out.text, /Proceed\? Type "yes" to continue:/);
    assert.match(e.out.text, /Nothing was changed\./);
    assert.deepEqual(tree(e.home), []);
  }
  const e = env(cloud, { opts: { isTTY: false } });
  assert.equal(await run(['setup'], e.opts), 1);
  assert.match(e.out.text, /setup --yes/);
  assert.match(e.out.text, /Nothing was changed/);
  assert.doesNotMatch(e.out.text, /Proceed\?/);
  assert.deepEqual(tree(e.home), []);
  assert.equal(accounts(cloud).length, 0, 'no cloud account without consent');
}));

test('consent accepts y / YES with spaces; telemetry question is separate and defaults to no', withCloud(async (cloud) => {
  for (const [input, expected] of [[['  YES \n', '\n'], false], [['y\n', 'y\n'], true]]) {
    const e = env(cloud, { opts: { stdin: Readable.from(input), isTTY: true } });
    const phone = startPhone(cloud, e.out, { ip: `10.2.0.${expected ? 1 : 2}` });
    const code = await run(['setup'], e.opts);
    await phone.stop();
    assert.equal(code, 0, e.out.text);
    assert.match(e.out.text, /Share anonymous setup timing \(no content\) to improve onboarding\? \[y\/N\]/);
    const creds = JSON.parse(fs.readFileSync(e.p.credentials, 'utf8'));
    assert.equal(accounts(cloud).find((a) => JSON.stringify(a).includes(creds.account_id)).telemetry, expected);
  }
}));

test('full setup, hook contents, modes, re-run, doctor, foreign files untouched, uninstall restores the tree', withCloud(async (cloud) => {
  const e = env(cloud);
  seedKiro(e.home);
  const before = tree(e.home);
  const foreignBefore = snapshot(e.home);
  const code = await runWithPhone(e, ['setup', '--yes']);
  assert.equal(code, 0, e.out.text);
  const p = e.p;
  const appDir = p.appDir(VERSION);
  assert.match(e.out.text, /Other Hooks also react to PermissionRequest: their-guard/);
  assert.match(e.out.text, /Allow received from your glasses in \d+\.\d s/);
  assert.match(e.out.text, /Start a new Kiro chat session/);
  assert.match(e.out.text, /touch ~\/\.config\/agent-control-tower\/disabled/);
  // notification guidance follows the official path, and says the glasses app must be closed to see notifications
  assert.match(e.out.text, /Settings → General → Notifications → Glasses: turn on Glasses notifications/);
  assert.match(e.out.text, /Sources → Plugins → Agent Control Tower, and Display → Notification pop-ups/);
  assert.match(e.out.text, /close Agent Control Tower on your glasses \(double-tap, then confirm\) to see it\. Your pairing is kept\./);
  assert.doesNotMatch(e.out.text, /Settings → Notifications → Glasses → Sources/);
  // modes
  assert.equal(mode(p.credentials), 0o600);
  assert.equal(mode(p.configDir), 0o700);
  assert.equal(mode(p.appRoot), 0o700);
  assert.equal(mode(appDir), 0o700);
  assert.equal(mode(path.join(appDir, 'lib')), 0o700);
  assert.equal(mode(path.join(appDir, 'lib', 'vendor')), 0o700);
  assert.equal(mode(p.manifest), 0o600);
  assert.ok(fs.existsSync(path.join(appDir, 'lib', 'vendor', 'policy.js')));
  assert.ok(fs.existsSync(path.join(appDir, 'bin', 'cli.js')));
  assert.ok(fs.existsSync(p.sandboxFile));
  // no temp files left
  assert.deepEqual(tree(e.home).filter((f) => f.includes('.tmp-')), []);
  // manifest hashes
  const m = JSON.parse(fs.readFileSync(p.manifest, 'utf8'));
  assert.equal(m.version, VERSION);
  assert.equal(m.appDir, appDir);
  assert.ok(m.files.length >= 8);
  for (const f of m.files) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(f.path)).digest('hex'), f.sha256);
  // hook file exactly as specified
  const cmd = `${shq(require('../lib/cli/common').stableNodePath())} ${shq(path.join(appDir, 'lib', 'hook.js'))}`;
  const doc = JSON.parse(fs.readFileSync(p.hookFile, 'utf8'));
  const desc = (what) => `managed-by: agent-control-tower ${VERSION}. ${what} Changes no Kiro setting; remove with: npx agent-control-tower-g2 uninstall`;
  assert.deepEqual(doc, {
    version: 'v1',
    hooks: [
      { name: 'agent-control-tower-permission', trigger: 'PermissionRequest', matcher: '*', action: { type: 'command', command: cmd }, timeout: 130, enabled: true, description: desc('Offers Kiro permission prompts on your Even G2 glasses; Kiro still shows its own prompt otherwise.') },
      { name: 'agent-control-tower-turn-end', trigger: 'Stop', action: { type: 'command', command: cmd }, timeout: 10, enabled: true, description: desc('Tells your glasses that a Kiro turn finished.') },
    ],
  });
  // the command runs the installed hook: bad input → exit 0, no output
  const r = spawnSync('sh', ['-c', doc.hooks[0].action.command], { input: 'not json', env: { ...process.env, ACT_HOME: e.home }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  // foreign files unchanged
  const after = snapshot(e.home);
  for (const f of ['.kiro/settings/permissions.yaml', '.kiro/hooks/other.json']) assert.equal(after[f], foreignBefore[f]);
  // re-run: same account, same hook file, exit 0
  const creds1 = fs.readFileSync(p.credentials, 'utf8');
  const hook1 = fs.readFileSync(p.hookFile, 'utf8');
  const e2 = again(e);
  assert.equal(await run(['setup', '--yes'], e2.opts), 0, e2.out.text);
  assert.equal(fs.readFileSync(p.credentials, 'utf8'), creds1);
  assert.equal(fs.readFileSync(p.hookFile, 'utf8'), hook1);
  assert.equal(accounts(cloud).length, 1);
  assert.match(e2.out.text, /unchanged/);
  // UX-02: an update / re-run says the existing account is kept; a first install says one is created
  assert.match(e2.out.text, /keeps your existing anonymous cloud account \(PC name: [a-z]+-[a-z]+\) and your paired phone/);
  assert.doesNotMatch(e2.out.text, /creates an anonymous cloud account/);
  assert.match(e.out.text, /creates an anonymous cloud account for this PC \(no sign-up/);
  assert.equal(fs.existsSync(path.join(p.appRoot, 'backup')), false);
  // doctor
  const d = again(e);
  assert.equal(await run(['doctor'], d.opts), 0, d.out.text);
  assert.doesNotMatch(d.out.text, /✖/);
  assert.doesNotMatch(d.out.text, /actpc_/);
  assert.match(d.out.text, /Phone paired/);
  assert.match(d.out.text, /Widget bound/);
  // uninstall
  const creds = JSON.parse(creds1);
  const u = again(e);
  assert.equal(await run(['uninstall', '--yes'], u.opts), 0, u.out.text);
  assert.match(u.out.text, /Disconnect, then remove the app in Even Hub/);
  assert.deepEqual(tree(e.home), before);
  const afterU = snapshot(e.home);
  for (const f of ['.kiro/settings/permissions.yaml', '.kiro/hooks/other.json']) assert.equal(afterU[f], foreignBefore[f]);
  await assert.rejects(call(cloud.url, 'GET', '/v1/pc/status', { token: creds.pc_token }), (x) => x instanceof CallError && x.status === 401);
  assert.equal(accounts(cloud).length, 0);
  // nothing left to remove
  const u2 = again(e);
  assert.equal(await run(['uninstall'], u2.opts), 0);
  assert.match(u2.out.text, /Nothing to remove/);
}));

test('foreign agent-control-tower.json without marker → E_HOOK_CONFLICT, nothing changed', withCloud(async (cloud) => {
  const e = env(cloud);
  seedKiro(e.home);
  fs.writeFileSync(e.p.hookFile, '{"mine":true}\n');
  const snap = snapshot(e.home);
  const code = await run(['setup', '--yes'], e.opts);
  assert.equal(code, 1);
  assert.match(e.out.text, /E_HOOK_CONFLICT/);
  assert.match(e.out.text, /Changed so far: nothing/);
  assert.match(e.out.text, /Fix:/);
  assert.deepEqual(snapshot(e.home), snap);
  assert.equal(accounts(cloud).length, 0);
  // uninstall must not remove it either
  const u = again(e);
  assert.equal(await run(['uninstall', '--yes'], u.opts), 0);
  assert.equal(fs.readFileSync(e.p.hookFile, 'utf8'), '{"mine":true}\n');
}));

test('cloud unreachable → clear error, nothing written; failing at the credentials step leaves no credentials/hook, re-run succeeds', withCloud(async (cloud) => {
  // (a) nothing listens
  const dead = await startLocalCloud();
  const deadUrl = dead.url;
  await dead.close();
  const a = env(cloud, { opts: { api: deadUrl } });
  assert.equal(await run(['setup', '--yes'], a.opts), 1);
  assert.match(a.out.text, /cannot reach/);
  assert.match(a.out.text, /Check your internet connection or proxy/);
  assert.deepEqual(tree(a.home), []);
  // (b) reachable in preflight, POST /v1/setup fails once
  let failSetup = true;
  const proxy = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (failSetup && req.method === 'POST' && req.url === '/v1/setup') return req.socket.destroy();
      const r = await fetch(cloud.url + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k !== 'host')), body: req.method === 'GET' || req.method === 'DELETE' ? undefined : Buffer.concat(chunks) });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const purl = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const e = env(cloud, { opts: { api: purl } });
    assert.equal(await run(['setup', '--yes'], e.opts), 1);
    assert.match(e.out.text, /Creating the cloud account/);
    assert.match(e.out.text, /Re-run: npx agent-control-tower-g2 setup/);
    assert.equal(fs.existsSync(e.p.credentials), false);
    assert.equal(fs.existsSync(e.p.hookFile), false);
    assert.deepEqual(tree(e.home).filter((f) => f.includes('.tmp-')), []);
    failSetup = false;
    const e2 = again(e);
    assert.equal(await runWithPhone(e2, ['setup', '--yes']), 0, e2.out.text);
    assert.ok(fs.existsSync(e.p.credentials));
    assert.ok(fs.existsSync(e.p.hookFile));
    assert.equal(accounts(cloud).length, 1);
  } finally {
    proxy.closeAllConnections();
    await new Promise((r) => proxy.close(r));
  }
}));

test('doctor flags open credentials, missing node path, kill switch and "never ran"', withCloud(async (cloud) => {
  const e = env(cloud);
  assert.equal(await runWithPhone(e, ['setup', '--yes']), 0, e.out.text);
  let d = again(e);
  assert.equal(await run(['doctor'], d.opts), 0, d.out.text);
  assert.match(d.out.text, /The Hook has never run/);
  assert.match(d.out.text, /Start a new Kiro chat session/);
  fs.chmodSync(e.p.credentials, 0o644);
  d = again(e);
  assert.equal(await run(['doctor'], d.opts), 1);
  assert.match(d.out.text, /✖ Credentials not usable: credentials_permissions_too_open/);
  assert.match(d.out.text, new RegExp(`Fix: chmod 600 ${e.p.credentials}`));
  fs.chmodSync(e.p.credentials, 0o600);
  const doc = JSON.parse(fs.readFileSync(e.p.hookFile, 'utf8'));
  for (const h of doc.hooks) h.action.command = h.action.command.replace(shq(require('../lib/cli/common').stableNodePath()), shq('/nonexistent/node'));
  fs.writeFileSync(e.p.hookFile, JSON.stringify(doc));
  d = again(e);
  assert.equal(await run(['doctor'], d.opts), 1);
  assert.match(d.out.text, /✖ Hook "agent-control-tower-permission": node not found at \/nonexistent\/node/);
  fs.mkdirSync(e.p.configDir, { recursive: true });
  fs.writeFileSync(e.p.disabledFlag, '');
  d = again(e);
  await run(['doctor'], d.opts);
  assert.match(d.out.text, /! Kill switch is ON/);
  // setup repairs the hook (backup kept) and a modified installed file
  fs.appendFileSync(path.join(e.p.appDir(VERSION), 'lib', 'hook.js'), '\n// tampered\n');
  d = again(e);
  assert.equal(await run(['doctor'], d.opts), 1);
  assert.match(d.out.text, /installed file\(s\) missing or modified/);
  const s = again(e);
  assert.equal(await run(['setup', '--yes'], s.opts), 0, s.out.text);
  assert.equal(fs.readdirSync(path.join(e.p.appRoot, 'backup')).length, 1);
  d = again(e);
  assert.equal(await run(['doctor'], d.opts), 0, d.out.text);
}));

test('existing credentials with too-open permissions: setup stops with a fix and never creates a second account', withCloud(async (cloud) => {
  const e = env(cloud);
  assert.equal(await runWithPhone(e, ['setup', '--yes']), 0, e.out.text);
  const before = accounts(cloud).length;
  const credsBefore = fs.readFileSync(e.p.credentials, 'utf8');
  fs.chmodSync(e.p.credentials, 0o644);
  const s = again(e);
  assert.notEqual(await run(['setup', '--yes'], s.opts), 0);
  assert.match(s.out.text, /E_CREDENTIALS|cannot be used \(credentials_permissions_too_open\)/);
  assert.match(s.out.text, /chmod 600/);
  assert.equal(accounts(cloud).length, before, 'no new account');
  assert.equal(fs.readFileSync(e.p.credentials, 'utf8'), credsBefore, 'credentials untouched');
  fs.chmodSync(e.p.credentials, 0o600);
  const s2 = again(e);
  assert.equal(await run(['setup', '--yes'], s2.opts), 0, s2.out.text);
  assert.equal(accounts(cloud).length, before);
}));
test('uninstall removes only our files, keeps a modified sandbox file, deletes the account', withCloud(async (cloud) => {
  const e = env(cloud);
  seedKiro(e.home);
  fs.writeFileSync(path.join(e.home, '.config-other'), 'mine');
  assert.equal(await runWithPhone(e, ['setup', '--yes']), 0, e.out.text);
  const creds = JSON.parse(fs.readFileSync(e.p.credentials, 'utf8'));
  fs.appendFileSync(e.p.sandboxFile, 'my edit\n');
  fs.mkdirSync(e.p.configDir, { recursive: true });
  fs.writeFileSync(e.p.policyFile, '{}');
  const u = again(e);
  assert.equal(await run(['uninstall', '--yes'], u.opts), 0, u.out.text);
  assert.match(u.out.text, /Kept:[\s\S]*hello\.txt \(modified since setup\)/);
  assert.ok(fs.existsSync(e.p.sandboxFile));
  assert.ok(fs.existsSync(e.p.policyFile));
  assert.equal(fs.existsSync(e.p.hookFile), false);
  assert.equal(fs.existsSync(e.p.appRoot), false);
  assert.equal(fs.existsSync(e.p.credentials), false);
  assert.ok(fs.existsSync(path.join(e.home, '.config-other')));
  assert.ok(fs.existsSync(path.join(e.home, '.kiro', 'hooks', 'other.json')));
  await assert.rejects(call(cloud.url, 'GET', '/v1/pc/status', { token: creds.pc_token }), (x) => x.status === 401);
}));

test('uninstall: consent is required, cloud failure only warns', withCloud(async (cloud) => {
  const e = env(cloud);
  assert.equal(await runWithPhone(e, ['setup', '--yes']), 0);
  const snap = snapshot(e.home);
  const n = again(e, { isTTY: true, stdin: Readable.from(['\n']) });
  assert.equal(await run(['uninstall'], n.opts), 1);
  assert.match(n.out.text, /Nothing was changed/);
  assert.deepEqual(snapshot(e.home), snap);
  const nt = again(e, { isTTY: false });
  assert.equal(await run(['uninstall'], nt.opts), 1);
  assert.deepEqual(snapshot(e.home), snap);
  // rewrite credentials to point at a dead origin
  const dead = await startLocalCloud();
  const deadUrl = dead.url;
  await dead.close();
  const creds = JSON.parse(fs.readFileSync(e.p.credentials, 'utf8'));
  fs.writeFileSync(e.p.credentials, JSON.stringify({ ...creds, api: deadUrl }), { mode: 0o600 });
  const u = again(e, { isTTY: true, stdin: Readable.from(['Yes\n']) });
  assert.equal(await run(['uninstall'], u.opts), 1, u.out.text);
  assert.match(u.out.text, /Could not delete the cloud account.*credentials file was kept/);
  assert.doesNotMatch(u.out.text, /expire on its own/);
  assert.equal(fs.existsSync(e.p.hookFile), false);
  assert.equal(fs.existsSync(e.p.appRoot), false);
  // the credentials survive, so a later run (online again) deletes the account and then the file
  assert.equal(fs.existsSync(e.p.credentials), true);
  fs.writeFileSync(e.p.credentials, JSON.stringify(creds), { mode: 0o600 });
  const r = again(e, { isTTY: false, yes: true });
  assert.equal(await run(['uninstall', '--yes'], r.opts), 0, r.out.text);
  assert.match(r.out.text, /cloud account \(deleted\)/);
  assert.equal(fs.existsSync(e.p.credentials), false);
  const gone = await fetch(`${cloud.url}/v1/pc/status`, { headers: { authorization: `Bearer ${creds.pc_token}` } });
  assert.equal(gone.status, 401);
}));

test('a TEST request cannot be consumed by the real Hook path (and the Hook cannot consume it)', withCloud(async (cloud) => {
  const home = mkHome();
  const p = paths(home);
  fs.mkdirSync(p.sandboxDir, { recursive: true });
  fs.writeFileSync(p.sandboxFile, 'hello\n');
  const s = (await cloud.domain.setup({ ip: '10.9.9.9', body: {} })).body;
  const g2 = (await cloud.domain.pair({ ip: '10.9.9.9', body: { code: s.pairing_code } })).body.g2_token;
  const creds = { api: cloud.url, pc_token: s.pc_token, session_key: crypto.randomBytes(32).toString('hex'), label: 'x', account_id: s.account_id };
  writeCredentials(p.credentials, creds);
  await cloud.domain.g2State({ token: g2 });
  const identity = crypto.randomBytes(32).toString('hex');
  const reg = await call(cloud.url, 'POST', '/v1/requests', { token: s.pc_token, body: { identity, tier: 'A', claim: { kind: 'test', display: 'Setup test: press Allow (nothing will run)' }, reasons: [], session_tag: null, test: true } });
  const input = { hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 's', tool_name: 'read_file', tool_input: { path: p.sandboxFile, limit: null, offset: null }, permission: { capability: 'fs_read', resource: p.sandboxFile } };
  const hookRun = H.decidePermission(input, { p, creds });
  const current = async () => {
    for (let i = 0; i < 300; i++) {
      const st = (await cloud.domain.g2State({ token: g2 })).body;
      if (st.pending_count === 2 || (st.current && st.current.id !== reg.id)) return st;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('hook request never registered');
  };
  let st = await current();
  assert.equal(st.current.id, reg.id);
  assert.equal(st.current.test, true);
  const i = (await cloud.domain.intent({ token: g2, id: reg.id, body: { fp: st.current.fp } })).body;
  await cloud.domain.decide({ token: g2, id: reg.id, body: { fp: st.current.fp, decision: 'allow', nonce: i.nonce } });
  const polled = await call(cloud.url, 'POST', `/v1/requests/${reg.id}/poll`, { token: s.pc_token, body: { fp: identity } });
  assert.deepEqual(polled, { status: 'consumed', decision: 'allow', id: reg.id, fp: identity });
  // the Hook is still waiting for its own request: the allow on the TEST one did not reach it
  const raced = await Promise.race([hookRun, new Promise((r) => setTimeout(() => r('still-waiting'), 400))]);
  assert.equal(raced, 'still-waiting');
  st = (await cloud.domain.g2State({ token: g2 })).body;
  assert.equal(st.current.test, false);
  assert.notEqual(st.current.id, reg.id);
  await cloud.domain.decide({ token: g2, id: st.current.id, body: { fp: st.current.fp, decision: 'deny' } });
  assert.deepEqual(await hookRun, { decision: 'deny', outcome: 'deny' });
}));

test('pair: requires credentials; shows code and waits; times out with guidance', withCloud(async (cloud) => {
  const none = env(cloud);
  assert.equal(await run(['pair'], none.opts), 1);
  assert.match(none.out.text, /E_NO_CREDENTIALS/);
  assert.deepEqual(tree(none.home), []);
  // unpaired account in a temp home
  const e = env(cloud);
  const s = (await cloud.domain.setup({ ip: '10.3.3.3', body: {} })).body;
  writeCredentials(e.p.credentials, { api: cloud.url, pc_token: s.pc_token, session_key: crypto.randomBytes(32).toString('hex'), label: s.label, account_id: s.account_id });
  const phone = startPhone(cloud, e.out, { ip: '10.3.3.4' });
  assert.equal(await run(['pair'], e.opts), 0, e.out.text);
  await phone.stop();
  assert.match(e.out.text, /Check that the phone shows the same name/);
  assert.ok(e.out.text.includes(s.label));
  // timeout with a fake clock
  const s2 = (await cloud.domain.setup({ ip: '10.3.3.5', body: {} })).body;
  const e2 = env(cloud);
  writeCredentials(e2.p.credentials, { api: cloud.url, pc_token: s2.pc_token, session_key: crypto.randomBytes(32).toString('hex'), label: s2.label, account_id: s2.account_id });
  let t = 1_000_000;
  e2.opts.now = () => t;
  e2.opts.sleep = async (ms) => { t += ms; };
  assert.equal(await run(['pair'], e2.opts), 1);
  assert.match(e2.out.text, /E_PAIR_TIMEOUT/);
  assert.match(e2.out.text, /npx agent-control-tower-g2 pair/);
}));

test('Ctrl+C while waiting: exit 130, no partial files, re-run continues with the same account', withCloud(async (cloud) => {
  const e = env(cloud);
  const ac = new AbortController();
  let n = 0;
  e.opts.signal = ac.signal;
  e.opts.sleep = async () => { if (++n > 3) ac.abort(); };
  assert.equal(await run(['setup', '--yes'], e.opts), 130, e.out.text);
  assert.match(e.out.text, /Interrupted/);
  assert.match(e.out.text, /Changed so far:/);
  assert.deepEqual(tree(e.home).filter((f) => f.includes('.tmp-')), []);
  assert.ok(fs.existsSync(e.p.hookFile));
  JSON.parse(fs.readFileSync(e.p.manifest, 'utf8'));
  const id1 = JSON.parse(fs.readFileSync(e.p.credentials, 'utf8')).account_id;
  const e2 = { ...again(e), opts: { ...e.opts, signal: undefined, sleep: fastSleep } };
  e2.opts.stdout = e2.out;
  assert.equal(await runWithPhone(e2, ['setup', '--yes']), 0, e2.out.text);
  assert.equal(JSON.parse(fs.readFileSync(e.p.credentials, 'utf8')).account_id, id1);
  assert.equal(accounts(cloud).length, 1);
}));

test('argument handling, quoting helpers', () => {
  assert.equal(parseArgs(['setup', '--yes', '--no-telemetry']).telemetry, false);
  assert.equal(parseArgs(['setup', '--api=http://127.0.0.1:1']).api, 'http://127.0.0.1:1');
  assert.ok(parseArgs(['setup', '--api', 'http://evil.example']).error);
  const weird = "/tmp/o'brien & $(x)/hook.js";
  assert.deepEqual(shellWords(`${shq('/usr/bin/node')} ${shq(weird)}`), ['/usr/bin/node', weird]);
  assert.equal(spawnSync('sh', ['-c', `printf %s ${shq(weird)}`], { encoding: 'utf8' }).stdout, weird);
});
test('--version, --help, unknown command never touch the home', async () => {
  const home = mkHome();
  for (const [argv, code, re] of [[['--version'], 0, /^\d+\.\d+\.\d+/], [['--help'], 0, /Usage/], [['bogus'], 2, /Unknown command/], [[], 0, /Usage/]]) {
    const out = sink();
    assert.equal(await run(argv, { home, stdout: out, isTTY: false }), code);
    assert.match(out.text, re);
  }
  assert.deepEqual(tree(home), []);
});
test('stable node path: a PATH symlink to the same binary is preferred over a versioned Cellar/nvm path', () => {
  const { stableNodePath } = require('../lib/cli/common');
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-node-')));
  const cellar = path.join(d, 'Cellar', 'node', '25.0.0', 'bin');
  fs.mkdirSync(cellar, { recursive: true });
  const real = path.join(cellar, 'node');
  fs.writeFileSync(real, '#!/bin/sh\n');
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(real, path.join(bin, 'node'));
  const other = path.join(d, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'node'), '#!/bin/sh\n'); // a different binary must never be chosen
  assert.equal(stableNodePath({ PATH: [other, bin].join(path.delimiter) }, real), path.join(bin, 'node'));
  assert.equal(stableNodePath({ PATH: other }, real), real, 'falls back to the running binary');
  assert.equal(stableNodePath({ PATH: bin }, '/usr/local/bin/node-not-versioned'), '/usr/local/bin/node-not-versioned');
});
