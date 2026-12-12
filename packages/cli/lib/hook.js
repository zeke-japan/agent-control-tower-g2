'use strict';
// Agent Control Tower Hook (Kiro PermissionRequest and Stop). Talks to the cloud relay directly; no local server.
//
// Rules (fail open to Kiro's own prompt, never fail open to "allow"):
//  - Prints a decision only for A requests that a person decided on G2, after re-checking identity and safety.
//  - Anything else (B, C, errors, timeouts, no G2 open, "Use PC", missing or bad credentials, kill switch) prints
//    nothing and exits 0, so Kiro shows its standard prompt.
//  - Never sends tool_input. Sends only the tier, kind, reason codes, a display string for A/B (already checked for
//    secrets and protected paths), the identity hash and a keyed session tag.
const fs = require('node:fs');
const path = require('node:path');
const { classify, identityOf } = require('./vendor/policy');
const { loadPolicyConfig } = require('./vendor/config');
const { paths } = require('./paths');
const { call } = require('./api');
const { readCredentials, sessionTag } = require('./credentials');

const MAX_INPUT_BYTES = 256 * 1024;
const DENY_MESSAGE = 'Denied on Agent Control Tower (human decision on glasses).';
const C = { pollMs: 1500, deadlineMs: 110000, registerTimeoutMs: 3000, noticeTimeoutMs: 1500, pollTimeoutMs: 3000, inactivePolls: 2 };

function readStdin(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => {
      size += c.length;
      if (size > MAX_INPUT_BYTES) {
        reject(new Error('too_large'));
        stream.destroy();
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function recordLastRun(p, outcome) {
  // Metadata only (time + outcome code) so `doctor` can tell whether Kiro has loaded the Hook.
  try {
    fs.mkdirSync(p.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(p.lastRun, JSON.stringify({ ts: new Date().toISOString(), outcome }) + '\n', { mode: 0o600 });
  } catch {
    /* never block the Hook on this */
  }
}
function policyContext(p, input) {
  const loaded = loadPolicyConfig({ file: p.policyFile, home: p.home, workspaceRoots: [typeof input.cwd === 'string' ? input.cwd : null].filter(Boolean) });
  return { home: p.home, builtinTarget: p.sandboxFile, allowRoots: loaded.allowRoots };
}

// Returns 'allow' | 'deny' | null (null = Kiro shows its prompt). opts are for tests.
async function decidePermission(input, { p = paths(), creds, onRegistered = () => {}, signal } = {}) {
  const ctx = policyContext(p, input);
  const c = classify(input, ctx);
  const tag = sessionTag(creds.session_key, input.session_id);
  const notice = (tier, display) =>
    call(creds.api, 'POST', '/v1/notices', {
      token: creds.pc_token,
      timeoutMs: C.noticeTimeoutMs,
      body: { tier, kind: c.notice.kind, tool: c.notice.tool, capability: c.notice.capability, reasons: c.notice.reasons, session_tag: tag, ...(display ? { display } : {}) },
    }).catch(() => {});
  if (c.tier === 'C') {
    await notice('C');
    return { decision: null, outcome: 'c_notice' };
  }
  if (c.tier === 'B') {
    await notice('B', c.claim.display || c.claim.operand);
    return { decision: null, outcome: 'b_notice' };
  }
  // A: register and wait for a person on G2.
  const identity = c.identity;
  let reg;
  try {
    reg = await call(creds.api, 'POST', '/v1/requests', {
      token: creds.pc_token,
      timeoutMs: C.registerTimeoutMs,
      body: { identity, tier: 'A', claim: { kind: 'read', display: c.claim.display }, reasons: c.reasons, session_tag: tag },
    });
  } catch {
    return { decision: null, outcome: 'register_failed' };
  }
  if (!reg || typeof reg.id !== 'string' || !/^[0-9a-f]{32}$/.test(reg.id) || reg.fp !== identity) return { decision: null, outcome: 'register_bad_response' };
  const withdraw = () => call(creds.api, 'POST', `/v1/requests/${reg.id}/withdraw`, { token: creds.pc_token, timeoutMs: 1000, body: { fp: identity } }).catch(() => {});
  onRegistered(reg, withdraw);
  if (reg.tier !== 'A' || reg.g2_active !== true) {
    // Nobody is looking at G2 (or the server lowered the tier): hand over to the PC immediately.
    await withdraw();
    await notice(reg.tier === 'A' ? 'A' : 'B', c.claim.display);
    return { decision: null, outcome: reg.g2_active ? 'server_lowered_tier' : 'g2_inactive' };
  }
  const started = Date.now();
  const deadline = started + Math.min(C.deadlineMs, Number(reg.expires_in_ms) || 0);
  const pollOnce = () => call(creds.api, 'POST', `/v1/requests/${reg.id}/poll`, { token: creds.pc_token, timeoutMs: C.pollTimeoutMs, body: { fp: identity } });
  // A decision taken by a person (consumed exactly once on the server). Allow is printed only after the safety re-check.
  const finish = (r) => {
    if (r.status !== 'consumed' || r.id !== reg.id || r.fp !== identity || (r.decision !== 'allow' && r.decision !== 'deny')) {
      return { decision: null, outcome: 'poll_bad_response' };
    }
    if (r.decision === 'deny') return { decision: 'deny', outcome: 'deny' };
    // Safety re-check right before allowing: same request (identity) AND the target is still allowed (fs state).
    const again = classify(input, policyContext(p, input));
    if (again.tier !== 'A' || identityOf(input) !== identity) return { decision: null, outcome: 'recheck_failed' };
    return { decision: 'allow', outcome: 'allow' };
  };
  let inactive = 0;
  for (;;) {
    if (signal && signal.aborted) return { decision: null, outcome: 'aborted' };
    await sleep(C.pollMs);
    if (Date.now() >= deadline) {
      await withdraw();
      return { decision: null, outcome: 'timeout' };
    }
    let r;
    try {
      r = await pollOnce();
    } catch {
      return { decision: null, outcome: 'poll_failed' }; // the request expires on the server by itself
    }
    if (!r) continue;
    if (r.status === 'pending') {
      // No approving device any more (app closed, backgrounded, offline): hand over to the PC instead of waiting.
      inactive = r.approver_active === false ? inactive + 1 : 0;
      if (inactive < C.inactivePolls) continue;
      await withdraw(); // conditional on the server: only a still-pending request is withdrawn
      // A person may have decided just before the withdrawal; that decision wins and is applied once.
      let last = null;
      try {
        last = await pollOnce();
      } catch {
        /* treat as not decided */
      }
      if (last && last.status === 'consumed') return finish(last);
      await notice('A', c.claim.display);
      return { decision: null, outcome: 'approver_left' };
    }
    if (r.status === 'deferred') return { decision: null, outcome: 'deferred_to_pc' };
    return finish(r);
  }
}
async function turnEnd(input, creds) {
  await call(creds.api, 'POST', '/v1/events/turn-end', { token: creds.pc_token, timeoutMs: 2000, body: { session_tag: sessionTag(creds.session_key, input.session_id) } }).catch(() => {});
}
function output(decision) {
  if (decision === 'allow') return { hookSpecificOutput: { decision: { behavior: 'allow' } } };
  if (decision === 'deny') return { hookSpecificOutput: { decision: { behavior: 'deny', message: DENY_MESSAGE } } };
  return null;
}
async function main() {
  const p = paths();
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return recordLastRun(p, 'bad_input');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return recordLastRun(p, 'bad_input');
  if (fs.existsSync(p.disabledFlag)) return recordLastRun(p, 'disabled');
  const cr = readCredentials(p.credentials);
  if (!cr.ok) return recordLastRun(p, cr.error);
  const ev = input.hook_event_name;
  if (ev === 'Stop' || ev === 'AgentStop' || ev === 'stop') {
    await turnEnd(input, cr.creds);
    return recordLastRun(p, 'turn_end');
  }
  if (ev !== 'PermissionRequest' && ev !== 'permissionRequest') return recordLastRun(p, 'other_event');
  let withdrawFn = null;
  const ac = new AbortController();
  const onSignal = async () => {
    ac.abort();
    if (withdrawFn) await withdrawFn();
    recordLastRun(p, 'terminated');
    process.exit(0);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  const res = await decidePermission(input, { p, creds: cr.creds, signal: ac.signal, onRegistered: (_r, w) => (withdrawFn = w) }).catch(() => ({ decision: null, outcome: 'error' }));
  recordLastRun(p, res.outcome);
  const out = output(res.decision);
  if (out) await new Promise((r) => process.stdout.write(JSON.stringify(out), r));
}
module.exports = { decidePermission, output, turnEnd, DENY_MESSAGE, C };
if (require.main === module) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0)); // exit 0 with no output = Kiro's standard prompt
}
