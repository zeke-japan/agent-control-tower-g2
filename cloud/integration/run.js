'use strict';
// AWS integration tests A1–A8 against a deployed relay (synthetic accounts only; every account is deleted at the end).
//   ACT_API=https://<id>.execute-api.ap-northeast-1.amazonaws.com node integration/run.js [--out results.json]
// Not part of the Lambda package (CodeUri is src/). Writes the generated secrets to a 0600 file for the log check (A9).
// Load limits: at most 4 concurrent requests (Lambda concurrency 10 is shared with other services on the account).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const API = process.env.ACT_API;
if (!/^https:\/\/[a-z0-9]{10}\.execute-api\.ap-northeast-1\.amazonaws\.com$/.test(API || '')) {
  console.error('ACT_API must be the deployed https://<id>.execute-api.ap-northeast-1.amazonaws.com origin');
  process.exit(2);
}
const ONLY = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',')) : null;
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const CLI = path.resolve(__dirname, '..', '..', 'packages', 'cli');
const secrets = new Set(); // everything that must never appear in logs
const accounts = []; // pc tokens to delete at the end
const results = [];
const fallbackMs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => crypto.randomBytes(n).toString('hex');
const SANDBOX_DISPLAY = '~/agent-control-tower-sandbox/hello.txt';

async function call(method, p, { token, body, headers = {}, query = '' } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const t0 = Date.now();
  const res = await fetch(`${API}${p}${query}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* gateway errors may be non-JSON */
  }
  return { status: res.status, body: json, ms: Date.now() - t0 };
}
function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function check(id, name, fn) {
  if (ONLY && !ONLY.has(id)) return;
  try {
    const d = await fn();
    record(id, name, true, d);
  } catch (e) {
    record(id, name, false, e.message);
  }
}
const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const setupLog = []; // every POST /v1/setup this run sent (time, status): the per-IP limit is 5 per hour
async function newAccount() {
  const s = await call('POST', '/v1/setup', { body: { client: { version: 'integration', os: 'test' }, telemetry: false } });
  setupLog.push({ at: new Date().toISOString(), status: s.status });
  expect(s.status === 201, `setup ${s.status} ${JSON.stringify(s.body)}`);
  accounts.push(s.body.pc_token);
  secrets.add(s.body.pc_token).add(s.body.pairing_code).add(s.body.pairing_code.replace('-', ''));
  const p = await call('POST', '/v1/pair', { body: { code: s.body.pairing_code } });
  expect(p.status === 200, `pair ${p.status}`);
  secrets.add(p.body.g2_token).add(p.body.widget_key);
  return { pc: s.body.pc_token, g2: p.body.g2_token, wk: p.body.widget_key, label: s.body.label, account: s.body.account_id, code: s.body.pairing_code };
}
async function register(a, over = {}) {
  const identity = hex(32);
  secrets.add(identity);
  const r = await call('POST', '/v1/requests', { token: a.pc, body: { identity, tier: 'A', claim: { kind: 'read', display: SANDBOX_DISPLAY }, reasons: [], session_tag: hex(4), ...over } });
  expect(r.status === 201, `register ${r.status} ${JSON.stringify(r.body)}`);
  secrets.add(r.body.id);
  return { id: r.body.id, fp: identity, fp8: identity.slice(0, 8), g2_active: r.body.g2_active };
}
const g2state = (a) => call('GET', '/v1/g2/state', { token: a.g2 });
const poll = (a, q) => call('POST', `/v1/requests/${q.id}/poll`, { token: a.pc, body: { fp: q.fp } });
const intent = (a, q) => call('POST', `/v1/g2/requests/${q.id}/allow-intent`, { token: a.g2, body: { fp: q.fp8 } });
const decide = (a, q, decision, nonce) => call('POST', `/v1/g2/requests/${q.id}/decision`, { token: a.g2, body: { fp: q.fp8, decision, ...(nonce ? { nonce } : {}) } });
const withdraw = (a, q) => call('POST', `/v1/requests/${q.id}/withdraw`, { token: a.pc, body: { fp: q.fp } });
const defer = (a, q) => call('POST', `/v1/g2/requests/${q.id}/defer`, { token: a.g2, body: { fp: q.fp8 } });
// Keeps a request "waiting" (the Hook polls every 1.5 s) until stopped.
function keepAlive(a, q) {
  let on = true;
  const loop = (async () => {
    while (on) {
      await poll(a, q).catch(() => {});
      await sleep(1500);
    }
  })();
  return async () => {
    on = false;
    await loop;
  };
}

async function main() {
  const started = new Date().toISOString();
  console.log(`API ${API}\nstart ${started}`);
  const X = await newAccount();
  // A12 alone needs one account: keep setups (5 per hour per IP) to the minimum.
  const Y = ONLY && [...ONLY].every((id) => id === 'A12') ? null : await newAccount();

  // ---------- A1 auth, scopes, data separation ----------
  await check('A1', 'tokens: missing, wrong scope, unknown → 401', async () => {
    const r = [
      await call('GET', '/v1/pc/status'),
      await call('GET', '/v1/pc/status', { token: X.g2 }),
      await call('GET', '/v1/pc/status', { token: X.wk }),
      await call('GET', '/v1/g2/state', { token: X.pc }),
      await call('GET', '/v1/g2/state', { token: X.wk }),
      await call('GET', '/v1/g2/state', { token: `actg2_${'A'.repeat(43)}` }),
      await call('POST', '/v1/requests', { token: X.g2, body: {} }),
    ].map((x) => x.status);
    expect(r.every((s) => s === 401), `statuses ${r}`);
    return r.join(',');
  });
  await check('A1', 'a token in the query string is ignored outside /v1/widget', async () => {
    const r = await call('GET', '/v1/g2/state', { query: `?token=${X.g2}&key=${X.g2}` });
    expect(r.status === 401, `status ${r.status}`);
    return '401';
  });
  await check('A1', 'account separation: Y cannot see, poll, withdraw or decide X’s request', async () => {
    await g2state(X);
    const q = await register(X);
    const sy = await g2state(Y);
    expect(sy.status === 200 && sy.body.current === null && sy.body.pending_count === 0, `Y sees ${JSON.stringify(sy.body.current)}`);
    const r = [
      (await poll(Y, q)).status,
      (await withdraw(Y, q)).status,
      (await intent(Y, q)).status,
      (await decide(Y, q, 'deny')).status,
      (await defer(Y, q)).status,
    ];
    expect(r.every((s) => s === 404), `statuses ${r}`);
    const p = await poll(X, q);
    expect(p.status === 200 && p.body.status === 'pending', 'X request untouched');
    await withdraw(X, q);
    return `Y → ${r.join(',')}; X still pending`;
  });
  await check('A1', 'fingerprint must match (Hook full 64-hex, G2 8-hex prefix)', async () => {
    await g2state(X);
    const q = await register(X);
    const a = (await call('POST', `/v1/requests/${q.id}/poll`, { token: X.pc, body: { fp: hex(32) } })).status;
    const b = (await call('POST', `/v1/g2/requests/${q.id}/decision`, { token: X.g2, body: { fp: 'deadbeef', decision: 'deny' } })).status;
    await withdraw(X, q);
    expect(a === 422 && b === 422, `${a},${b}`);
    return '422,422';
  });
  await check('A1', 'server re-check: secret-looking or protected display is not remote-allowable', async () => {
    await g2state(X);
    const r1 = await call('POST', '/v1/requests', { token: X.pc, body: { identity: hex(32), tier: 'A', claim: { kind: 'read', display: '~/.ssh/id_ed25519' }, reasons: [], session_tag: null } });
    const r2 = await call('POST', '/v1/requests', { token: X.pc, body: { identity: hex(32), tier: 'A', claim: { kind: 'shell', display: 'ls' }, reasons: [], session_tag: null } });
    const tiers = [r1, r2].map((r) => (r.status === 201 ? r.body.tier : `${r.status}:${r.body && r.body.error}`));
    for (const r of [r1, r2]) if (r.status === 201) await call('POST', `/v1/requests/${r.body.id}/withdraw`, { token: X.pc, body: { fp: r.body.fp } });
    expect(!tiers.includes('A'), `tiers ${tiers}`);
    return tiers.join(',');
  });

  // ---------- A2 first decision wins ----------
  await check('A2', '50 races of allow / deny / defer / withdraw: one outcome, consumed at most once', async () => {
    const tally = {};
    for (let i = 0; i < 50; i++) {
      await g2state(X);
      const q = await register(X);
      await poll(X, q);
      const n = await intent(X, q);
      expect(n.status === 200, `intent ${n.status}`);
      secrets.add(n.body.nonce);
      const [al, de, df, wd] = await Promise.all([decide(X, q, 'allow', n.body.nonce), decide(X, q, 'deny'), defer(X, q), withdraw(X, q)]);
      const s5 = [al, de, df, wd].filter((r) => r.status >= 500).map((r) => `${r.status}:${r.body && r.body.error}`);
      expect(!s5.length, `round ${i}: server error ${s5}`);
      const wins = [al.status === 200 && 'allow', de.status === 200 && 'deny', df.status === 200 && 'defer'].filter(Boolean);
      expect(wins.length <= 1, `round ${i}: ${wins.length} winners`);
      const p1 = await poll(X, q);
      const p2 = await poll(X, q);
      const w = wins[0] || 'withdraw';
      if (w === 'allow' || w === 'deny') {
        expect(p1.status === 200 && p1.body.status === 'consumed' && p1.body.decision === w, `round ${i}: poll ${p1.status} ${JSON.stringify(p1.body)}`);
        expect(p2.status === 409, `round ${i}: second consume ${p2.status}`);
      } else if (w === 'defer') {
        expect((p1.status === 200 && p1.body.status === 'deferred') || p1.status === 410, `round ${i}: deferred poll ${p1.status}`);
      } else expect(p1.status === 410, `round ${i}: withdrawn poll ${p1.status}`);
      tally[w] = (tally[w] || 0) + 1;
    }
    return JSON.stringify(tally);
  });

  // ---------- A3 nonce, A4 expiry (run in parallel; both need ~2 minutes) ----------
  const a3 = (async () => {
    await check('A3', 'nonce: two steps required, single use, bound to its request', async () => {
      await g2state(X);
      const q1 = await register(X);
      const q2 = await register(X);
      await poll(X, q1);
      await poll(X, q2);
      const noNonce = (await decide(X, q1, 'allow')).status;
      const n = (await intent(X, q1)).body.nonce;
      secrets.add(n);
      const wrongReq = await decide(X, q2, 'allow', n);
      const n2 = (await intent(X, q1)).body.nonce;
      secrets.add(n2);
      const ok = await decide(X, q1, 'allow', n2);
      const reuse = await decide(X, q2, 'allow', n2);
      await poll(X, q1);
      await withdraw(X, q2);
      expect(noNonce === 403 && wrongReq.status === 403 && ok.status === 200 && reuse.status === 403, `${noNonce},${wrongReq.status},${ok.status},${reuse.status}`);
      return `no nonce 403, other request 403 (${wrongReq.body.error}), valid 200, reuse 403 (${reuse.body.error})`;
    });
    await check('A3', 'nonce expires after 30 s → confirmation_expired', async () => {
      await g2state(X);
      const q = await register(X);
      const stop = keepAlive(X, q);
      const n = await intent(X, q);
      secrets.add(n.body.nonce);
      expect(n.body.expires_in_ms <= 30000, `ttl ${n.body.expires_in_ms}`);
      await sleep(n.body.expires_in_ms + 1500);
      const d = await decide(X, q, 'allow', n.body.nonce);
      await stop();
      await withdraw(X, q);
      expect(d.status === 403 && d.body.error === 'confirmation_expired', `${d.status} ${JSON.stringify(d.body)}`);
      return `ttl ${n.body.expires_in_ms} ms → 403 confirmation_expired`;
    });
  })();
  const a4 = (async () => {
    await check('A4', 'request expires after 120 s (not extended by polling) → 410; decide → 410', async () => {
      await g2state(Y);
      const q = await register(Y);
      const t0 = Date.now();
      let last = null;
      while (Date.now() - t0 < 122000) {
        last = await poll(Y, q);
        if (last.status !== 200) break;
        await sleep(1500);
      }
      const age = Date.now() - t0;
      const d = await decide(Y, q, 'deny');
      expect(last.status === 410 && age >= 119000 && age < 124000 && d.status === 410, `poll ${last.status} at ${age} ms; decide ${d.status}`);
      return `poll 410 at ${(age / 1000).toFixed(1)} s, decide ${d.status}`;
    });
    await check('A4', 'Hook not polling for 5 s → hidden and undecidable (not_waiting)', async () => {
      await g2state(Y);
      const q = await register(Y);
      await sleep(6000);
      const s = await g2state(Y);
      const d = await decide(Y, q, 'deny');
      await withdraw(Y, q);
      expect(s.body.current === null && d.status === 410 && d.body.error === 'not_waiting', `current ${JSON.stringify(s.body.current)} decide ${d.status} ${JSON.stringify(d.body)}`);
      return 'hidden, 410 not_waiting';
    });
  })();
  await Promise.all([a3, a4]);

  // ---------- A6 pairing ----------
  await check('A6', 'pairing code: single use; lower case and spaces accepted; label matches', async () => {
    const c = await call('POST', '/v1/pc/pairing-code', { token: Y.pc, body: {} });
    secrets.add(c.body.pairing_code).add(c.body.pairing_code.replace('-', ''));
    const p = await call('POST', '/v1/pair', { body: { code: c.body.pairing_code.toLowerCase().replace('-', ' ') } });
    secrets.add(p.body.g2_token).add(p.body.widget_key);
    const again = await call('POST', '/v1/pair', { body: { code: c.body.pairing_code } });
    expect(p.status === 200 && p.body.label === Y.label && again.status === 401, `${p.status} ${again.status}`);
    Y.g2b = p.body.g2_token;
    Y.wkb = p.body.widget_key;
    return `200 (label ${p.body.label}), reuse 401`;
  });
  await check('A6L', 'pairing failure limit per IP: 10 wrong codes per minute, then 429', async () => {
    // The limit counts every failed attempt from this IP in the current minute (A6's reuse attempt included),
    // so start in a fresh minute window.
    await sleep(60000 - (Date.now() % 60000) + 1500);
    const codes = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await call('POST', '/v1/pair', { body: { code: 'ZZZZ-ZZZZ' } })).status);
      await sleep(600); // stay under the route throttle (2 rps) so the app limit is what answers
    }
    expect(codes.slice(0, 10).every((s) => s === 401) && codes[10] === 429, `${codes}`);
    return codes.join(',');
  });

  // ---------- Widget and notifications ----------
  await check('A1', 'widget: key in query works, binds the recipient; notifications are generic; other routes ignore keys', async () => {
    const rid = `it${hex(8)}`;
    secrets.add(rid);
    const w = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(X.wk)}`, headers: { 'x-evenhub-recipient-id': rid } });
    const n1 = await call('POST', '/v1/notices', { token: X.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: [], display: 'npm test', session_tag: hex(4) } });
    const nt = await call('POST', '/v1/notify', { body: { receivedIds: [] }, headers: { 'x-evenhub-recipient-id': rid } });
    const wy = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(Y.wk)}` });
    expect(w.status === 200 && n1.status === 201 && nt.status === 200 && nt.body.notification && wy.status === 200, `${w.status} ${n1.status} ${nt.status}`);
    const text = `${nt.body.notification.title} ${nt.body.notification.description}`;
    expect(!/npm test|execute_bash|~\//.test(text), `notification leaks: ${text}`);
    expect(!/approval/.test(JSON.stringify(wy.body)) || wy.body.summary === 'All clear', `Y widget shows X data: ${JSON.stringify(wy.body)}`);
    return `widget "${w.body.summary}", notification "${nt.body.notification.description}", Y widget "${wy.body.summary}"`;
  });

  // ---------- A7 fallback with the real Hook (process) ----------
  const hookSuite = (cliDir) => async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-it-'))); // no symlinked path components
    const P = require(path.join(cliDir, 'lib', 'paths.js')).paths(home);
    fs.mkdirSync(P.sandboxDir, { recursive: true });
    fs.writeFileSync(P.sandboxFile, 'hello\n', { mode: 0o600 });
    const { writeCredentials } = require(path.join(cliDir, 'lib', 'credentials.js'));
    const creds = { api: API, pc_token: Y.pc, session_key: hex(32), label: Y.label, account_id: Y.account };
    writeCredentials(P.credentials, creds);
    const input = JSON.stringify({ hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 'it-session', tool_name: 'read_file', tool_input: { path: P.sandboxFile, limit: null, offset: null }, permission: { capability: 'fs_read', resource: P.sandboxFile } });
    const runHook = () => {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [path.join(cliDir, 'lib', 'hook.js')], { input, env: { ...process.env, ACT_HOME: home }, encoding: 'utf8', timeout: 130000 });
      const last = JSON.parse(fs.readFileSync(P.lastRun, 'utf8')).outcome;
      return { code: r.status, out: r.stdout, ms: Date.now() - t0, outcome: last };
    };
    const out = [];
    await sleep(11000); // let Y's G2 go inactive (10 s)
    const closed = runHook();
    out.push(`G2 closed: ${closed.outcome} ${closed.ms} ms`);
    expect(closed.code === 0 && closed.out === '' && closed.outcome === 'g2_inactive', JSON.stringify(closed));
    writeCredentials(P.credentials, { ...creds, api: 'https://k77jpxa7g5.execute-api.ap-northeast-1.amazonaws.invalid' });
    const wrong = runHook();
    out.push(`wrong API: ${wrong.outcome} ${wrong.ms} ms`);
    expect(wrong.code === 0 && wrong.out === '' && wrong.outcome === 'register_failed', JSON.stringify(wrong));
    writeCredentials(P.credentials, creds);
    fs.writeFileSync(P.disabledFlag, '');
    const off = runHook();
    out.push(`kill switch: ${off.outcome}`);
    expect(off.code === 0 && off.out === '' && off.outcome === 'disabled', JSON.stringify(off));
    fs.rmSync(P.disabledFlag);
    // Real flow: G2 open, a person presses Allow → Confirm Allow while the Hook waits.
    let stopG2 = false;
    const g2loop = (async () => {
      while (!stopG2) {
        const s = await g2state(Y);
        if (s.body && s.body.current) {
          const q = { id: s.body.current.id, fp8: s.body.current.fp };
          const n = await intent(Y, q);
          if (n.status === 200) {
            secrets.add(n.body.nonce);
            await decide(Y, q, 'allow', n.body.nonce);
            return;
          }
        }
        await sleep(1000);
      }
    })();
    await g2state(Y);
    const hookRun = new Promise((resolve) => {
      const t0 = Date.now();
      const child = require('node:child_process').spawn(process.execPath, [path.join(cliDir, 'lib', 'hook.js')], { env: { ...process.env, ACT_HOME: home } });
      let so = '';
      child.stdout.on('data', (d) => (so += d));
      child.on('close', (code) => resolve({ code, out: so, ms: Date.now() - t0 }));
      child.stdin.end(input);
    });
    const allow = await hookRun;
    stopG2 = true;
    await g2loop;
    out.push(`G2 allow: ${allow.out} ${allow.ms} ms`);
    expect(allow.code === 0 && JSON.parse(allow.out).hookSpecificOutput.decision.behavior === 'allow', JSON.stringify(allow));
    fs.rmSync(home, { recursive: true, force: true });
    return out.join('; ');
  };
  await check('A7', 'Hook fallback (current CLI): G2 closed, wrong API, kill switch → exit 0 and no output; G2 Allow → allow', hookSuite(CLI));
  if (process.env.ACT_OLD_CLI) await check('A7old', `backward compatibility: the older Hook in ACT_OLD_CLI (${process.env.ACT_OLD_CLI}) against this relay (same flows)`, hookSuite(process.env.ACT_OLD_CLI));

  // ---------- A11 approver leaves while the Hook waits (needs the 0.2.0 relay) ----------
  await check('A11', 'approver leaves mid-wait: the real Hook hands over to the PC (no decision) within ~15 s; poll reports approver_active', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-it-')));
    const P = require(path.join(CLI, 'lib', 'paths.js')).paths(home);
    fs.mkdirSync(P.sandboxDir, { recursive: true });
    fs.writeFileSync(P.sandboxFile, 'hello\n', { mode: 0o600 });
    const { writeCredentials } = require(path.join(CLI, 'lib', 'credentials.js'));
    writeCredentials(P.credentials, { api: API, pc_token: Y.pc, session_key: hex(32), label: Y.label, account_id: Y.account });
    const input = JSON.stringify({ hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 'it-a11', tool_name: 'read_file', tool_input: { path: P.sandboxFile, limit: null, offset: null }, permission: { capability: 'fs_read', resource: P.sandboxFile } });
    await g2state(Y); // the app is open when Kiro asks
    const t0 = Date.now();
    const child = require('node:child_process').spawn(process.execPath, [path.join(CLI, 'lib', 'hook.js')], { env: { ...process.env, ACT_HOME: home } });
    let so = '';
    child.stdout.on('data', (d) => (so += d));
    const done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    child.stdin.end(input);
    // keep the app "open" for 3 s, then stop reading state (phone backgrounded / glasses app closed)
    const until = Date.now() + 3000;
    let lastRead = Date.now();
    while (Date.now() < until) {
      await g2state(Y);
      lastRead = Date.now();
      await sleep(1000);
    }
    const code = await done;
    const ms = Date.now() - t0;
    fallbackMs.push(Date.now() - lastRead);
    const outcome = JSON.parse(fs.readFileSync(P.lastRun, 'utf8')).outcome;
    fs.rmSync(home, { recursive: true, force: true });
    expect(code === 0 && so === '' && outcome === 'approver_left' && ms < 20000, `code ${code} out ${JSON.stringify(so)} outcome ${outcome} ${ms} ms`);
    return `outcome ${outcome}; Kiro prompt ${((Date.now() - lastRead) / 1000).toFixed(1)} s after the last state read (design: 10 s window + 2 polls × 1.5 s ≈ 11.5–13 s); total ${(ms / 1000).toFixed(1)} s`;
  });

  // ---------- A12 invalid nonce vs re-send, lost response, single hand-over ----------
  // Server order (domain.decide → liveReqFor): request state first (404, 422, 410 expired, 409 already_decided,
  // 410 not_waiting), then the nonce (403 confirmation_required / confirmation_expired).
  await check('A12', 'undecided + invalid nonce → 403 (request stays pending); valid → 200; re-send / other decision on the decided request → 409; re-read state shows the recorded Allow; PC receives it exactly once', async () => {
    await g2state(X);
    const q = await register(X);
    await poll(X, q);
    const n = (await intent(X, q)).body.nonce;
    secrets.add(n);
    // (1) undecided request, invalid nonces: 403, nothing decided, the real nonce still usable
    const bad = await decide(X, q, 'allow', hex(32));
    const none = await decide(X, q, 'allow');
    const stillPending = await poll(X, q);
    expect(bad.status === 403 && bad.body.error === 'confirmation_required', `invalid nonce ${bad.status} ${JSON.stringify(bad.body)}`);
    expect(none.status === 403 && none.body.error === 'confirmation_required', `missing nonce ${none.status} ${JSON.stringify(none.body)}`);
    expect(stillPending.status === 200 && stillPending.body.status === 'pending', `after invalid nonces ${stillPending.status} ${JSON.stringify(stillPending.body)}`);
    // (2) valid nonce: 200 (the app may lose this response)
    const first = await decide(X, q, 'allow', n);
    expect(first.status === 200, `valid ${first.status} ${JSON.stringify(first.body)}`);
    // (3) decided request: re-send with the same nonce and a different decision → 409 already_decided
    const resend = await decide(X, q, 'allow', n);
    const other = await decide(X, q, 'deny');
    expect(resend.status === 409 && resend.body.error === 'already_decided', `re-send ${resend.status} ${JSON.stringify(resend.body)}`);
    expect(other.status === 409 && other.body.error === 'already_decided', `other ${other.status} ${JSON.stringify(other.body)}`);
    // (4) after the lost response the app re-reads state: the recorded decision is visible (not yet picked up)
    const st1 = (await g2state(X)).body;
    expect(st1.last && st1.last.id === q.id && st1.last.decision === 'allow' && st1.last.status === 'allowed' && st1.last.expired === false, `re-read ${JSON.stringify(st1.last)}`);
    // (5) the PC (Hook) receives it exactly once
    const p1 = await poll(X, q);
    const p2 = await poll(X, q);
    expect(p1.status === 200 && p1.body.status === 'consumed' && p1.body.decision === 'allow' && p1.body.id === q.id, `first poll ${p1.status} ${JSON.stringify(p1.body)}`);
    expect(p2.status === 409 && p2.body.error === 'already_consumed', `second poll ${p2.status} ${JSON.stringify(p2.body)}`);
    const st2 = (await g2state(X)).body;
    expect(st2.last && st2.last.id === q.id && st2.last.status === 'consumed', `after hand-over ${JSON.stringify(st2.last)}`);
    return `invalid nonce 403, missing nonce 403 (still pending); valid 200; re-send 409, deny 409 (already_decided); re-read last = allow/allowed; poll consumed allow once, then 409 already_consumed; last = consumed`;
  });

  // ---------- A13 fallback vs confirm race (real Hook process) ----------
  await check('A13', 'confirm arrives around the hand-over: either Allow is applied (decide 200) or Kiro prompt (decide 410), never both or neither', async () => {
    const out = [];
    for (const delay of [8000, 11000, 13000]) {
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'act-it-')));
      const P = require(path.join(CLI, 'lib', 'paths.js')).paths(home);
      fs.mkdirSync(P.sandboxDir, { recursive: true });
      fs.writeFileSync(P.sandboxFile, 'hello\n', { mode: 0o600 });
      const { writeCredentials } = require(path.join(CLI, 'lib', 'credentials.js'));
      writeCredentials(P.credentials, { api: API, pc_token: X.pc, session_key: hex(32), label: X.label, account_id: X.account });
      const input = JSON.stringify({ hook_event_name: 'PermissionRequest', cwd: '/work', session_id: `it-a13-${delay}`, tool_name: 'read_file', tool_input: { path: P.sandboxFile, limit: null, offset: null }, permission: { capability: 'fs_read', resource: P.sandboxFile } });
      await g2state(X);
      const child = require('node:child_process').spawn(process.execPath, [path.join(CLI, 'lib', 'hook.js')], { env: { ...process.env, ACT_HOME: home } });
      let so = '';
      child.stdout.on('data', (d) => (so += d));
      const done = new Promise((resolve) => child.on('close', resolve));
      child.stdin.end(input);
      let cur = null;
      for (let k = 0; k < 20 && !cur; k++) {
        await sleep(300);
        cur = (await g2state(X)).body.current;
      }
      expect(cur, 'request never visible');
      const q = { id: cur.id, fp8: cur.fp };
      const n = (await intent(X, q)).body.nonce; // last state read is just before this
      secrets.add(n);
      const stoppedAt = Date.now();
      await sleep(delay);
      const d = await decide(X, q, 'allow', n);
      await done;
      const outcome = JSON.parse(fs.readFileSync(P.lastRun, 'utf8')).outcome;
      const allowed = so !== '' && JSON.parse(so).hookSpecificOutput.decision.behavior === 'allow';
      fs.rmSync(home, { recursive: true, force: true });
      const ok = (d.status === 200 && allowed && outcome === 'allow') || (d.status === 410 && !allowed && outcome === 'approver_left');
      expect(ok, `delay ${delay}: decide ${d.status} ${JSON.stringify(d.body)} hook ${outcome} out ${JSON.stringify(so)}`);
      out.push(`${delay / 1000}s → decide ${d.status}, Hook ${outcome} (${((Date.now() - stoppedAt) / 1000).toFixed(1)} s)`);
    }
    return out.join('; ');
  });

  // ---------- A14 BUG-02: notification queue on the real relay (offer vs acknowledgment) ----------
  const rid = `itnotify${hex(8)}`;
  secrets.add(rid);
  const notifyPoll = async (ids = []) => {
    const r = await call('POST', '/v1/notify', { body: { receivedIds: ids }, headers: { 'x-evenhub-recipient-id': rid } });
    expect(r.status === 200, `notify ${r.status}`);
    return r.body.notification;
  };
  const drain = async () => {
    const ids = [];
    for (let k = 0; k < 25; k++) {
      const n = await notifyPoll(ids);
      if (!n) return ids;
      ids.push(n.id);
    }
    throw new Error('queue did not drain');
  };
  const turnEnd = (acct, tag) => call('POST', '/v1/events/turn-end', { token: acct.pc, body: { session_tag: tag } });
  const noticeB = (acct, tag) => call('POST', '/v1/notices', { token: acct.pc, body: { tier: 'B', kind: 'shell', tool: 'execute_bash', capability: 'shell', reasons: [], display: 'npm test', session_tag: tag } });
  await check('A14', 'notifications: newest turn end only; re-offered until acknowledged; approvals first; resolved approvals never offered; acknowledgments remove only their ids; no title', async () => {
    const w = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(X.wk)}`, headers: { 'x-evenhub-recipient-id': rid } });
    expect(w.status === 200, `widget ${w.status}`);
    await drain(); // start from an empty queue (earlier checks may have queued notices)
    const out = [];
    // 1 + 6: three turn ends → one offer (the newest), offered again until acknowledged, then nothing
    const s1 = hex(4);
    for (let k = 0; k < 3; k++) expect((await turnEnd(X, s1)).status === 200, 'turn-end');
    const a = await notifyPoll();
    const b = await notifyPoll();
    expect(a && a.description === 'Kiro: Turn ended' && b && b.id === a.id, `re-offer ${JSON.stringify(a)} ${JSON.stringify(b)}`);
    expect(JSON.stringify(Object.keys(a).sort()) === JSON.stringify(['available', 'description', 'id']), `fields ${Object.keys(a)}`);
    expect((await notifyPoll([a.id])) === null, 'after acknowledging the newest turn end nothing older follows');
    out.push('3 turn ends → 1 offer, re-offered until ack, then none; fields available/id/description (no title)');
    // 3: approval before turn end
    const sA = hex(4);
    const sB = hex(4);
    await noticeB(X, sA);
    await turnEnd(X, sB);
    const p1 = await notifyPoll();
    expect(p1 && p1.description === 'Kiro: Approval needed', `priority ${JSON.stringify(p1)}`);
    const p2 = await notifyPoll([p1.id]);
    expect(p2 && p2.description === 'Kiro: Turn ended', `then turn ${JSON.stringify(p2)}`);
    expect((await notifyPoll([p1.id, p2.id])) === null, 'drained');
    out.push('approval offered before the newer turn end');
    // 4: resolved approvals are never offered (next prompt of the same session; turn end of the session)
    const sC = hex(4);
    await noticeB(X, sC);
    const old = await notifyPoll(); // offered once (app open: not accepted)
    await noticeB(X, sC); // same session asks again → the old one is resolved
    const fresh = await notifyPoll();
    expect(fresh && fresh.id !== old.id && fresh.description === 'Kiro: Approval needed', `replaced ${JSON.stringify(old)} → ${JSON.stringify(fresh)}`);
    await turnEnd(X, sC); // the session ends its turn → its approval is resolved
    const after = await notifyPoll();
    expect(after && after.description === 'Kiro: Turn ended', `after turn end ${JSON.stringify(after)}`);
    expect((await notifyPoll([after.id])) === null, 'resolved approvals never offered');
    out.push('resolved approvals (next prompt, turn end) not offered');
    // 5: an acknowledgment racing a replacement removes only its own ids
    const sD = hex(4);
    const sE = hex(4);
    await noticeB(X, sD);
    await turnEnd(X, sE);
    const t1 = (await notifyPoll()).id; // approval first
    await turnEnd(X, sE); // replaces the first turn end before it is acknowledged
    const nx = await notifyPoll([t1]); // acknowledges the approval
    expect(nx && nx.description === 'Kiro: Turn ended', `next ${JSON.stringify(nx)}`);
    const staleTurnId = `turn-${'0'.repeat(12)}`; // an acknowledgment for an id that no longer exists
    const again = await notifyPoll([t1, staleTurnId]);
    expect(again && again.id === nx.id, 'acknowledging unknown/replaced ids removes nothing else');
    expect((await notifyPoll([t1, nx.id])) === null, 'drained');
    out.push('acknowledgments remove only their ids');
    return out.join('; ');
  });
  await check('A14T', 'turn-end notification expires after 5 minutes on the real relay (waits 5 min)', async () => {
    await drain();
    await turnEnd(X, hex(4));
    const n0 = await notifyPoll();
    expect(n0 && n0.description === 'Kiro: Turn ended', 'offered right away');
    await sleep(5 * 60 * 1000 + 5000);
    const n1 = await notifyPoll();
    expect(n1 === null, `still offered after 5 min: ${JSON.stringify(n1)}`);
    return 'offered at 0 s, gone at 5 min 5 s';
  });

  // ---------- A8 throttling and per-account limits ----------
  await check('A8', 'per-account write limit: 120 PC writes per minute, then 429', async () => {
    // The limit counts per clock minute: start at the beginning of a minute so 140 writes cannot straddle two windows.
    const intoMinute = Date.now() % 60000;
    if (intoMinute > 2000) await sleep(60000 - intoMinute + 500);
    let first429 = null;
    let sent = 0;
    for (let i = 0; i < 140 && first429 === null; i++) {
      const r = await call('POST', '/v1/events/turn-end', { token: Y.pc, body: { session_tag: hex(4) } });
      sent++;
      if (r.status === 429) first429 = { at: sent, body: r.body };
      else expect(r.status === 200, `turn-end ${r.status}`);
    }
    expect(first429 && first429.body && first429.body.error, `no 429 within ${sent} writes`);
    return `429 (${first429.body.error}) after ${first429.at - 1} accepted writes in this minute`;
  });

  // ---------- A15 Disconnect and re-pairing (BUG-03 / BUG-04) ----------
  await check('A15', 'Disconnect: status follows the live phones; the phone’s binding stops notifications; the other phone is unaffected; pair re-connects the same account', async () => {
    const status = async () => (await call('GET', '/v1/pc/status', { token: X.pc })).body;
    const newPhone = async () => {
      const c = await call('POST', '/v1/pc/pairing-code', { token: X.pc, body: {} });
      expect(c.status === 201, `pairing-code ${c.status}`);
      secrets.add(c.body.pairing_code).add(c.body.pairing_code.replace('-', ''));
      const p = await call('POST', '/v1/pair', { body: { code: c.body.pairing_code } });
      expect(p.status === 200 && p.body.label === X.label, `pair ${p.status}`);
      secrets.add(p.body.g2_token).add(p.body.widget_key);
      return { g2: p.body.g2_token, wk: p.body.widget_key };
    };
    const rid = `it${hex(8)}`;
    secrets.add(rid);
    const hdr = { 'x-evenhub-recipient-id': rid };
    const out = [];
    const p2 = await newPhone();
    await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(p2.wk)}`, headers: hdr });
    let s = await status();
    expect(s.paired === true && s.widget_bound === true, `before: ${JSON.stringify([s.paired, s.widget_bound])}`);
    expect((await call('POST', '/v1/g2/disconnect', { token: p2.g2, body: {} })).status === 200, 'disconnect phone 2');
    await call('POST', '/v1/pc/test-notification', { token: X.pc, body: {} });
    const n = await call('POST', '/v1/notify', { body: { receivedIds: [] }, headers: hdr });
    const w = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(p2.wk)}`, headers: hdr });
    s = await status();
    expect(n.body.notification === null && w.body.summary === 'Not connected' && s.paired === true && (await g2state(X)).status === 200, `after phone 2: ${n.body.notification} ${w.body.summary} ${s.paired}`);
    out.push('phone 2 off: no notification, widget "Not connected", phone 1 still paired');
    expect((await call('POST', '/v1/g2/disconnect', { token: X.g2, body: {} })).status === 200, 'disconnect phone 1');
    s = await status();
    expect(s.paired === false && s.widget_bound === false, `after last: ${JSON.stringify([s.paired, s.widget_bound])}`);
    out.push('last phone off: paired false, widget_bound false');
    await newPhone();
    s = await status();
    expect(s.paired === true && s.label === X.label, `re-paired: ${s.paired} ${s.label}`);
    out.push('pair: same account paired again');
    return out.join('; ');
  });

  // ---------- A5 revocation and deletion (also the cleanup) ----------
  await check('A5', 'Disconnect revokes that phone’s G2 token and widget key only', async () => {
    const d = await call('POST', '/v1/g2/disconnect', { token: Y.g2b, body: {} });
    const a = (await g2state({ g2: Y.g2b })).status;
    const w = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(Y.wkb)}` });
    const other = (await g2state(Y)).status;
    expect(d.status === 200 && a === 401 && w.body.summary === 'Not connected' && other === 200, `${d.status} ${a} ${w.body.summary} ${other}`);
    return `revoked g2 401, widget "Not connected", other phone ${other}`;
  });
  await check('A5', 'DELETE /v1/account removes the account: every token 401, widget "Not connected"', async () => {
    const out = [];
    for (const A of [X, Y]) {
      const d = await call('DELETE', '/v1/account', { token: A.pc });
      const r = [(await call('GET', '/v1/pc/status', { token: A.pc })).status, (await g2state(A)).status];
      const w = await call('GET', '/v1/widget', { query: `?key=${encodeURIComponent(A.wk)}` });
      expect(d.status === 200 && r.every((s) => s === 401) && w.body.summary === 'Not connected', `${d.status} ${r} ${w.body.summary}`);
      accounts.splice(accounts.indexOf(A.pc), 1);
      out.push(`${A.label}: deleted, tokens ${r.join('/')}`);
    }
    return out.join('; ');
  });

  // ---------- A8 setup throttle (last: it uses up this IP's setup quota for an hour) ----------
  await check('A8S', 'setup is limited per IP (5 per hour) and by the route throttle', async () => {
    const codes = [];
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/v1/setup', { body: { client: { version: 'integration', os: 'test' }, telemetry: false } });
      codes.push(`${r.status}${r.body && r.body.error ? `:${r.body.error}` : r.body && r.body.message ? `:gw` : ''}`);
      if (r.status === 201) {
        accounts.push(r.body.pc_token);
        secrets.add(r.body.pc_token).add(r.body.pairing_code);
      }
      await sleep(1100);
    }
    expect(codes.some((c) => c.startsWith('429')), `${codes}`);
    return codes.join(',');
  });

  // cleanup: any account still alive
  for (const t of accounts.splice(0)) await call('DELETE', '/v1/account', { token: t });
  const finished = new Date().toISOString();
  const summary = { api: API, started, finished, setups: setupLog, fallbackMs, pass: results.filter((r) => r.ok).length, fail: results.filter((r) => !r.ok).length, results };
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(summary, null, 2) + '\n');
  const sf = path.join(os.tmpdir(), `act-it-secrets-${process.pid}.json`);
  fs.writeFileSync(sf, JSON.stringify([...secrets]), { mode: 0o600 });
  console.log(`\n${summary.pass} passed, ${summary.fail} failed. Window ${started} – ${finished}\nsetups this run: ${JSON.stringify(setupLog)}\nfallback (last state read → Kiro prompt) ms: ${JSON.stringify(fallbackMs)}\nsecrets for A9: ${sf}`);
  process.exitCode = summary.fail ? 1 : 0;
}
main().catch(async (e) => {
  console.error('aborted:', e.message);
  for (const t of accounts.splice(0)) await call('DELETE', '/v1/account', { token: t }).catch(() => {});
  process.exit(1);
});
