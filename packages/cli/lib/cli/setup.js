'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { call } = require('../api');
const { readCredentials, writeCredentials } = require('../credentials');
const { NPX, VERSION } = require('./constants');
const U = require('./util');
const C = require('./common');
const { CliError, say, wait } = U;

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const SANDBOX_TEXT = 'Hello from Agent Control Tower.\nThis harmless file is the only one your glasses can Allow reading out of the box.\n';
const TEST_DISPLAY = 'Setup test: press Allow (nothing will run)';

function planLines(ctx) {
  const p = ctx.p;
  const appDir = p.appDir(VERSION);
  return [
    'Agent Control Tower setup',
    '',
    'Before anything is changed, here is exactly what this will do.',
    '',
    'Files and folders that will be created on this computer:',
    `  ${appDir}`,
    '      a fixed copy of this tool that the Kiro Hook runs from',
    `  ${p.manifest}`,
    '      a record of what setup created, so uninstall removes exactly that',
    `  ${p.credentials}`,
    '      your private access token for the cloud relay (readable only by you)',
    `  ${p.sandboxFile}`,
    '      a harmless sample file (only if it does not exist yet; never overwritten)',
    `  ${p.hookFile}`,
    '      ONE global Kiro Hook file (PermissionRequest + Stop)',
    `  ${path.join(p.appRoot, 'backup')}/  (only if an older copy of our own Hook file is replaced)`,
    '',
    'It does NOT change ~/.kiro/settings/permissions.yaml, any other Kiro setting, or any other Hook file.',
    'The Hook only acts when Kiro would show its own permission prompt. If anything fails, Kiro shows its normal prompt.',
    'Out of the box your glasses can Allow only reads of ~/agent-control-tower-sandbox/hello.txt.',
    'Everything else only sends a notification, and you decide on the PC as usual.',
    '',
    'What is sent to the cloud relay:',
    '  - the kind of request (read / write / shell ...) and short reason codes',
    '  - a short display text for approvals (checked for secrets and protected paths)',
    '  - a hash that identifies the request, and a keyed tag that groups requests by Kiro session',
    '  It never sends tool input, file contents, the working directory or the session id.',
    '',
    ...accountLines(ctx),
  ];
}
// New install: an anonymous account is created. Update / repair: the existing account and pairing are kept
// (checked with the cloud in the next step; only if the cloud no longer accepts them is a new account created).
function accountLines(ctx) {
  const cr = readCredentials(ctx.p.credentials);
  if (cr.ok && cr.creds.api === ctx.api) {
    const name = cr.creds.label ? ` (PC name: ${cr.creds.label})` : '';
    return ['It keeps your existing anonymous cloud account' + name + ' and your paired phone. Nothing new is created.'];
  }
  return ['It also creates an anonymous cloud account for this PC (no sign-up: no name, no email, no password).'];
}

async function preflight(ctx) {
  const p = ctx.p;
  const major = Number(String(ctx.nodeVersion).split('.')[0]);
  if (!(major >= 22)) {
    throw new CliError('E_NODE_VERSION', `Node.js ${ctx.nodeVersion} is too old (22 or newer is required).`, `Install the current LTS from https://nodejs.org, then re-run: ${C.rerun(ctx, 'setup')}`);
  }
  const warnings = [];
  if (!U.exists(path.join(p.home, '.kiro'))) warnings.push('Kiro IDE/CLI not detected (~/.kiro is missing). Setup continues; install Kiro and start a session to use the Hook.');
  if (C.hookFileState(p) === 'foreign') {
    throw new CliError('E_HOOK_CONFLICT', `${p.hookFile} already exists and was not created by Agent Control Tower. It was not touched.`, `Move or rename that file, then re-run: ${C.rerun(ctx, 'setup')}`);
  }
  try {
    await call(ctx.api, 'GET', '/v1/pc/status');
    throw new CliError('E_API', 'The cloud answered unexpectedly (it accepted a request without a token).', 'Check the --api value, then re-run the same command.');
  } catch (e) {
    if (e instanceof CliError) throw e;
    if (e.status === 401) {
      /* reachable */
    } else if (e.status === 0) throw C.netFail(e, 'Preflight check');
    else throw C.netFail(e, 'Preflight check');
  }
  const others = C.otherPermissionHooks(p);
  if (others.length) {
    warnings.push(`Other Hooks also react to PermissionRequest: ${others.join(', ')}. If any Hook denies, Kiro denies; ours never interferes with them.`);
  }
  return warnings;
}

function copyTree(src, dst, ctx, m, rel) {
  U.mkdirTracked(dst, 0o700, m.createdDirs);
  for (const ent of fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d, ctx, m, rel + ent.name + '/');
    else if (ent.isFile()) {
      const data = fs.readFileSync(s);
      const hash = U.sha256(data);
      const exec = (fs.statSync(s).mode & 0o100) !== 0;
      let same = false;
      try {
        same = U.sha256File(d) === hash;
      } catch {
        /* missing */
      }
      if (!same) U.writeAtomic(d, data, exec ? 0o700 : 0o600);
      m.files = m.files.filter((f) => f.path !== d);
      m.files.push({ path: d, sha256: hash });
    }
  }
}

async function stepInstall(ctx, m) {
  const appDir = ctx.p.appDir(VERSION);
  U.mkdirTracked(ctx.p.appRoot, 0o700, m.createdDirs);
  m.version = VERSION;
  m.appDir = appDir;
  m.api = ctx.api;
  m.files = (m.files || []).filter((f) => !f.path.startsWith(appDir + path.sep));
  const before = U.exists(appDir);
  for (const sub of ['lib', 'bin']) copyTree(path.join(PKG_ROOT, sub), path.join(appDir, sub), ctx, m, `${sub}/`);
  if (!before) ctx.changed.push(`created ${appDir}`);
  mark(m, 'install');
  C.saveManifest(ctx, m);
  say(ctx, `✔ Installed a fixed copy in ${appDir}`);
}
const mark = (m, step) => {
  if (!m.steps.includes(step)) m.steps.push(step);
};

async function stepCredentials(ctx, m) {
  const p = ctx.p;
  const cr = readCredentials(p.credentials);
  // Only a missing file leads to a new account. Any other problem (too-open permissions, wrong owner, damaged file)
  // stops here with a concrete fix, so an existing account and its paired phone are never orphaned silently.
  if (!cr.ok && cr.error !== 'credentials_missing') {
    const fixes = {
      credentials_permissions_too_open: `Run: chmod 600 '${p.credentials}'  then re-run the same command.`,
      credentials_not_owned_by_user: `The file ${p.credentials} belongs to another user. Fix its owner (or remove it to start over), then re-run.`,
    };
    throw new CliError('E_CREDENTIALS', `The existing credentials file cannot be used (${cr.error}). Nothing was changed.`, fixes[cr.error] || `Inspect ${p.credentials}; to start over, run uninstall and then setup again.`);
  }
  if (cr.ok && cr.creds.api === ctx.api) {
    try {
      const st = await C.status(ctx, cr.creds);
      say(ctx, `✔ Existing credentials are valid (${cr.creds.label || cr.creds.account_id})`);
      return { creds: cr.creds, status: st, code: null };
    } catch (e) {
      if (!e || e.status !== 401) throw C.netFail(e, 'Checking the existing credentials'); // never create a second account on a hiccup
    }
    say(ctx, 'Existing credentials are no longer valid; creating a new anonymous account.');
  }
  let telemetry = ctx.telemetry;
  if (telemetry === undefined) {
    if (ctx.isTTY && !ctx.yes) {
      const a = await C.ask(ctx, 'Share anonymous setup timing (no content) to improve onboarding? [y/N]');
      telemetry = C.isYes(a);
    } else telemetry = false;
  }
  let r;
  try {
    r = await call(ctx.api, 'POST', '/v1/setup', { body: { client: { version: VERSION, os: process.platform }, telemetry }, timeoutMs: 8000 });
  } catch (e) {
    throw C.netFail(e, 'Creating the cloud account');
  }
  if (!r || typeof r.pc_token !== 'string' || !/^actpc_[A-Za-z0-9_-]{43}$/.test(r.pc_token) || typeof r.account_id !== 'string' || typeof r.pairing_code !== 'string') {
    throw new CliError('E_API', 'The cloud answered with an unexpected setup response.', 'Re-run the same command; if it keeps happening, report it.');
  }
  const creds = { api: ctx.api, pc_token: r.pc_token, session_key: crypto.randomBytes(32).toString('hex'), label: r.label, account_id: r.account_id };
  U.mkdirTracked(p.configDir, 0o700, m.createdDirs);
  writeCredentials(p.credentials, creds);
  m.credentials = p.credentials;
  m.verified = {};
  mark(m, 'credentials');
  C.saveManifest(ctx, m);
  ctx.changed.push(`wrote ${p.credentials}`);
  say(ctx, `✔ Anonymous account created (${r.label}); telemetry ${telemetry ? 'on' : 'off'}`);
  return { creds, status: { paired: false }, code: r.pairing_code };
}

function stepSandbox(ctx, m) {
  const p = ctx.p;
  if (U.exists(p.sandboxFile)) {
    say(ctx, `✔ Sample file already exists (left as is): ${p.sandboxFile}`);
    return;
  }
  U.mkdirTracked(p.sandboxDir, 0o700, m.createdDirs);
  U.writeAtomic(p.sandboxFile, SANDBOX_TEXT, 0o600);
  m.sandbox = { path: p.sandboxFile, sha256: U.sha256(SANDBOX_TEXT) };
  mark(m, 'sandbox');
  C.saveManifest(ctx, m);
  ctx.changed.push(`created ${p.sandboxFile}`);
  say(ctx, `✔ Created sample file ${p.sandboxFile}`);
}

function stepHook(ctx, m) {
  const p = ctx.p;
  const doc = JSON.stringify(C.buildHookDoc(m.appDir), null, 2) + '\n';
  const state = C.hookFileState(p);
  if (state === 'foreign') throw new CliError('E_HOOK_CONFLICT', `${p.hookFile} exists and was not created by Agent Control Tower. It was not touched.`, `Move or rename that file, then re-run: ${C.rerun(ctx, 'setup')}`);
  if (state === 'ours') {
    const old = fs.readFileSync(p.hookFile, 'utf8');
    if (old === doc) {
      say(ctx, '✔ Kiro Hook already installed (unchanged)');
      m.hookFile = { path: p.hookFile, sha256: U.sha256(doc) };
      mark(m, 'hook');
      C.saveManifest(ctx, m);
      return;
    }
    const backupDir = path.join(p.appRoot, 'backup');
    U.mkdirTracked(backupDir, 0o700, m.createdDirs);
    const stamp = new Date(ctx.now()).toISOString().replace(/[:.]/g, '-');
    U.writeAtomic(path.join(backupDir, `agent-control-tower.json.${stamp}`), old, 0o600);
    ctx.changed.push(`backed up the previous Hook file to ${backupDir}`);
  } else U.mkdirTracked(p.kiroHooksDir, 0o700, m.createdDirs);
  U.writeAtomic(p.hookFile, doc, 0o600);
  m.hookFile = { path: p.hookFile, sha256: U.sha256(doc) };
  mark(m, 'hook');
  C.saveManifest(ctx, m);
  ctx.changed.push(`wrote ${p.hookFile}`);
  say(ctx, `✔ Kiro Hook written: ${p.hookFile}`);
}

async function glassesTest(ctx, creds) {
  const { api } = creds;
  say(ctx, '');
  say(ctx, 'Connection check');
  const st = await C.pollStatus(ctx, creds, {
    maxMs: 2 * 60 * 1000,
    done: (s) => s.g2_active,
    onTick: (() => {
      let said = false;
      return (s) => {
        if (!s.g2_active && !said) {
          said = true;
          say(ctx, '→ Open Agent Control Tower on your glasses (waiting up to 2 minutes)...');
        }
      };
    })(),
  });
  if (!st) {
    throw new CliError('E_G2_NOT_OPEN', 'Your glasses did not open Agent Control Tower within 2 minutes.', `Open the app on your glasses, then re-run: ${C.rerun(ctx, 'setup')}`);
  }
  say(ctx, '✔ Glasses app is open');
  const identity = crypto.randomBytes(32).toString('hex');
  let reg;
  try {
    reg = await call(api, 'POST', '/v1/requests', { token: creds.pc_token, timeoutMs: 5000, body: { identity, tier: 'A', claim: { kind: 'test', display: TEST_DISPLAY }, reasons: [], session_tag: null, test: true } });
  } catch (e) {
    throw C.netFail(e, 'Registering the test request');
  }
  if (!reg || typeof reg.id !== 'string' || reg.fp !== identity) throw new CliError('E_API', 'The cloud answered with an unexpected test-request response.', `Re-run: ${C.rerun(ctx, 'setup')}`);
  say(ctx, '→ On your glasses a test request is shown. Choose Allow (nothing will run).');
  const t0 = ctx.now();
  const deadline = t0 + Math.min(Number(reg.expires_in_ms) || 60000, 110000);
  const withdraw = () => call(api, 'POST', `/v1/requests/${reg.id}/withdraw`, { token: creds.pc_token, timeoutMs: 1000, body: { fp: identity } }).catch(() => {});
  let outcome = null;
  let fails = 0;
  try {
    for (;;) {
      await wait(ctx, 1500);
      if (ctx.now() >= deadline) {
        outcome = { kind: 'timeout' };
        break;
      }
      let r;
      try {
        r = await call(api, 'POST', `/v1/requests/${reg.id}/poll`, { token: creds.pc_token, timeoutMs: 3000, body: { fp: identity } });
        fails = 0;
      } catch (e) {
        if (e.status === 410) {
          outcome = { kind: 'timeout' };
          break;
        }
        if (e.status === 0 && ++fails < 4) continue;
        throw C.netFail(e, 'Waiting for the glasses');
      }
      if (r.status === 'pending') continue;
      if (r.status === 'deferred') outcome = { kind: 'deferred' };
      else if (r.status === 'consumed' && r.id === reg.id && (r.decision === 'allow' || r.decision === 'deny')) outcome = { kind: r.decision };
      else throw new CliError('E_API', 'The cloud answered with an unexpected poll response.', `Re-run: ${C.rerun(ctx, 'setup')}`);
      break;
    }
  } catch (e) {
    await withdraw();
    throw e;
  }
  if (outcome.kind === 'timeout') {
    await withdraw();
    throw new CliError('E_G2_TEST_TIMEOUT', 'No answer from your glasses to the test request.', `Keep Agent Control Tower open on the glasses and choose Allow when the test appears, then re-run: ${C.rerun(ctx, 'setup')}`);
  }
  const secs = ((ctx.now() - t0) / 1000).toFixed(1);
  if (outcome.kind === 'allow') say(ctx, `✔ Allow received from your glasses in ${secs} s`);
  else if (outcome.kind === 'deny') say(ctx, `✔ Deny received from your glasses in ${secs} s. The connection works (next time choose Allow to see the full path).`);
  else say(ctx, `✔ "Use PC" received from your glasses in ${secs} s. The connection works.`);
}

async function widgetCheck(ctx, creds) {
  say(ctx, '');
  say(ctx, 'Notifications and Widget');
  try {
    await call(creds.api, 'POST', '/v1/pc/test-notification', { token: creds.pc_token, body: {}, timeoutMs: 5000 });
  } catch (e) {
    throw C.netFail(e, 'Sending the test notification');
  }
  say(ctx, '→ Add the Agent Control Tower Widget to your glasses Dashboard and turn on its notifications:');
  say(ctx, '  Even Realities app → Settings → General → Notifications → Glasses: turn on Glasses notifications,');
  say(ctx, '  then Sources → Plugins → Agent Control Tower, and Display → Notification pop-ups.');
  say(ctx, '  (If the app asked to allow notifications when you first opened it, choose Enable.)');
  say(ctx, '  A test notification has been sent. Notifications are not shown while the app is open on your glasses:');
  say(ctx, '  close Agent Control Tower on your glasses (double-tap, then confirm) to see it. Your pairing is kept.');
  say(ctx, '  Waiting up to 3 minutes...');
  let w = false;
  let n = false;
  const st = await C.pollStatus(ctx, creds, {
    maxMs: 3 * 60 * 1000,
    done: (s) => s.widget_bound && s.notify_seen_ms_ago !== null,
    onTick: (s) => {
      if (s.widget_bound && !w) (w = true), say(ctx, '✔ Widget connected');
      if (s.notify_seen_ms_ago !== null && !n) (n = true), say(ctx, '✔ Notifications reach the Even app');
    },
  });
  if (!st) {
    say(ctx, `! Not finished: ${[w ? null : 'Widget not added yet', n ? null : 'notifications not seen yet'].filter(Boolean).join('; ')}.`);
    say(ctx, `  This can be finished later. Check the state any time with: ${NPX} doctor`);
    return false;
  }
  return true;
}

async function setup(ctx) {
  const p = ctx.p;
  const warnings = await preflight(ctx);
  for (const w of warnings) say(ctx, `! ${w}`);
  if (warnings.length) say(ctx);
  if (!(await C.consent(ctx, planLines(ctx), 'setup'))) return 1;
  say(ctx);
  const m = C.loadManifest(p) || { files: [], steps: [], createdDirs: [], created: new Date(ctx.now()).toISOString() };
  m.steps = m.steps || [];
  m.createdDirs = m.createdDirs || [];
  await stepInstall(ctx, m);
  const { creds, status: st0, code } = await stepCredentials(ctx, m);
  stepSandbox(ctx, m);
  stepHook(ctx, m);
  // Pairing
  let st = st0;
  if (st.paired) say(ctx, '✔ A phone is already paired');
  else {
    let c = code;
    let label = creds.label;
    if (!c) {
      try {
        const r = await call(creds.api, 'POST', '/v1/pc/pairing-code', { token: creds.pc_token, body: {}, timeoutMs: 5000 });
        c = r.pairing_code;
        label = r.label || label;
      } catch (e) {
        throw C.netFail(e, 'Getting a pairing code');
      }
    }
    st = await C.waitForPairing(ctx, creds, c, label);
  }
  mark(m, 'pairing');
  C.saveManifest(ctx, m);
  // Glasses test, Widget
  m.verified = m.verified || {};
  if (m.verified.glasses_test) say(ctx, '✔ Glasses test already passed earlier (run doctor to re-check)');
  else {
    await glassesTest(ctx, creds);
    m.verified.glasses_test = true;
    mark(m, 'glasses_test');
    C.saveManifest(ctx, m);
  }
  let widgetOk = !!m.verified.widget;
  if (widgetOk) say(ctx, '✔ Widget and notifications already verified earlier');
  else {
    widgetOk = await widgetCheck(ctx, creds);
    if (widgetOk) {
      m.verified.widget = true;
      mark(m, 'widget');
      C.saveManifest(ctx, m);
    }
  }
  // Summary
  say(ctx, '');
  say(ctx, 'Setup complete.');
  say(ctx, 'Installed:');
  say(ctx, `  - app copy:      ${m.appDir}`);
  say(ctx, `  - Kiro Hook:     ${p.hookFile}`);
  say(ctx, `  - credentials:   ${p.credentials}`);
  say(ctx, `  - sample file:   ${p.sandboxFile}`);
  say(ctx, '');
  say(ctx, 'Start a new Kiro chat session (or restart kiro-cli) so Kiro loads the Hook.');
  say(ctx, 'First real try: open Agent Control Tower on your glasses, ask Kiro to "read ~/agent-control-tower-sandbox/hello.txt"');
  say(ctx, 'and press Allow on your glasses. While the app is closed, you get a notification and decide on the PC.');
  say(ctx, '');
  say(ctx, 'Turn off temporarily:  touch ~/.config/agent-control-tower/disabled   (delete that file to turn on again)');
  say(ctx, `Check the setup:       ${NPX} doctor`);
  say(ctx, `Uninstall:            ${NPX} uninstall`);
  return 0;
}
module.exports = { setup, planLines, SANDBOX_TEXT, TEST_DISPLAY };
