'use strict';
const fs = require('node:fs');
const { call } = require('../api');
const { readCredentials } = require('../credentials');
const { NPX, VERSION } = require('./constants');
const U = require('./util');
const C = require('./common');
const { say } = U;

async function doctor(ctx) {
  const p = ctx.p;
  let critical = 0;
  const ok = (t) => say(ctx, `✔ ${t}`);
  const bad = (t, fix, isCritical = true) => {
    say(ctx, `${isCritical ? '✖' : '!'} ${t}`);
    say(ctx, `    Fix: ${fix}`);
    if (isCritical) critical++;
  };
  const setupFix = `${NPX} setup`;
  say(ctx, `Agent Control Tower doctor (${VERSION})`);
  // Node
  const major = Number(String(ctx.nodeVersion).split('.')[0]);
  if (major >= 22) ok(`Node.js ${ctx.nodeVersion}`);
  else bad(`Node.js ${ctx.nodeVersion} is too old (22 or newer is required)`, 'Install the current LTS from https://nodejs.org, then run setup again.');
  // Hook file
  const doc = U.readJson(p.hookFile);
  const manifest = C.loadManifest(p);
  if (!U.exists(p.hookFile)) bad(`Hook file missing: ${p.hookFile}`, setupFix);
  else if (!doc) bad('Hook file is not valid JSON', `${setupFix} (repairs it; the old file is backed up)`);
  else if (!U.isOurHookDoc(doc)) bad('Hook file does not carry our "managed-by" marker', `Move it away, then ${setupFix}`);
  else {
    const hooks = doc.hooks.filter((h) => h && typeof h.name === 'string' && h.name.startsWith('agent-control-tower-'));
    const perm = hooks.find((h) => h.trigger === 'PermissionRequest');
    const stop = hooks.find((h) => h.trigger === 'Stop');
    if (perm && stop && perm.enabled === true && stop.enabled === true) ok('Hook file present, valid, marked, both hooks enabled');
    else bad(`Hook file: ${!perm || !stop ? 'PermissionRequest or Stop hook missing' : 'a hook is disabled'}`, `${setupFix} (repairs it)`);
    // command targets
    let cmdOk = true;
    for (const h of [perm, stop].filter(Boolean)) {
      const w = h.action && typeof h.action.command === 'string' ? U.shellWords(h.action.command) : null;
      if (!w || w.length !== 2) {
        bad(`Hook "${h.name}" has an unexpected command`, `${setupFix} (repairs it)`);
        cmdOk = false;
        continue;
      }
      for (const [what, f] of [['node', w[0]], ['hook script', w[1]]]) {
        if (!fs.existsSync(f)) {
          bad(`Hook "${h.name}": ${what} not found at ${f}`, `${setupFix} (rewrites the Hook with the current paths)`);
          cmdOk = false;
        }
      }
    }
    if (cmdOk && perm && stop) ok('Node path and hook script referenced by the Hook exist');
  }
  // Installed files
  if (!manifest) bad('No install record (manifest) found', setupFix);
  else {
    const broken = manifest.files.filter((f) => {
      try {
        return U.sha256File(f.path) !== f.sha256;
      } catch {
        return true;
      }
    });
    if (broken.length) bad(`${broken.length} installed file(s) missing or modified (first: ${broken[0].path})`, `${setupFix} (restores the fixed copy)`);
    else ok(`Installed app files match the record (${manifest.files.length} files)`);
  }
  // Credentials
  const cr = readCredentials(p.credentials);
  const credsNote = { credentials_permissions_too_open: `chmod 600 ${p.credentials}`, credentials_missing: setupFix };
  if (!cr.ok) bad(`Credentials not usable: ${cr.error}`, credsNote[cr.error] || `${setupFix} (creates new credentials)`);
  else ok('Credentials readable (mode 0600, owned by you)');
  // Cloud
  const api = cr.ok ? cr.creds.api : ctx.api;
  let reachable = false;
  try {
    await call(api, 'GET', '/v1/pc/status');
    reachable = true; // 200 without a token should not happen, but the server is there
  } catch (e) {
    if (e.status === 401) reachable = true;
  }
  if (reachable) ok(`Cloud reachable (${api})`);
  else bad(`Cloud not reachable (${api})`, 'Check your internet connection or proxy, then run doctor again.');
  let st = null;
  if (cr.ok && reachable) {
    try {
      st = await C.status(ctx, cr.creds);
      ok(`Token valid (PC name: ${st.label || cr.creds.label})`);
    } catch (e) {
      if (e.status === 401) bad('The cloud does not accept this token (account deleted or expired)', setupFix);
      else bad(`Token check failed (${e.status || e.message})`, 'Try again in a minute.');
    }
  } else say(ctx, '- Token check skipped (needs readable credentials and a reachable cloud)');
  if (st) {
    if (st.paired) ok('Phone paired');
    else bad('No phone paired yet', `${NPX} pair`);
    const secs = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);
    if (st.g2_last_seen_ms_ago === null) bad('Glasses app has never connected', 'Open Agent Control Tower on your glasses.', false);
    else ok(`Glasses last seen ${secs(st.g2_last_seen_ms_ago)} ago${st.g2_active ? ' (open now)' : ''}`);
    if (st.widget_bound) ok('Widget bound');
    else bad('Widget not bound', 'Add the Agent Control Tower Widget to your glasses Dashboard.', false);
    if (st.notify_seen_ms_ago !== null) ok(`Notifications seen ${secs(st.notify_seen_ms_ago)} ago`);
    else bad('No notification has reached the Even app yet', 'Even Realities app → Settings → General → Notifications → Glasses: turn on Glasses notifications, Sources → Plugins → Agent Control Tower, and Display → Notification pop-ups. Close the app on your glasses to see notifications.', false);
  }
  // Local state
  if (U.exists(p.disabledFlag)) bad(`Kill switch is ON (${p.disabledFlag}): the Hook does nothing`, `rm ${p.disabledFlag}`, false);
  else ok('Kill switch off');
  const last = U.readJson(p.lastRun);
  if (!last || typeof last.ts !== 'string') bad('The Hook has never run', 'Start a new Kiro chat session (or restart kiro-cli), then ask Kiro to read ~/agent-control-tower-sandbox/hello.txt.', false);
  else {
    const ago = ctx.now() - Date.parse(last.ts);
    ok(`Last Hook run: ${last.ts} (${Number.isFinite(ago) ? secsAgo(ago) : '?'}), outcome: ${String(last.outcome).slice(0, 40)}`);
  }
  const others = C.otherPermissionHooks(p);
  if (others.length) bad(`Other PermissionRequest Hooks: ${others.join(', ')}`, 'Nothing required. If any Hook denies, Kiro denies; ours never interferes.', false);
  else ok('No other PermissionRequest Hooks');
  say(ctx, '');
  say(ctx, critical ? `${critical} critical problem(s) found.` : 'All critical checks passed.');
  return critical ? 1 : 0;
}
function secsAgo(ms) {
  if (ms < 90000) return `${Math.max(0, Math.round(ms / 1000))} s ago`;
  if (ms < 5400000) return `${Math.round(ms / 60000)} min ago`;
  return `${Math.round(ms / 3600000)} h ago`;
}
module.exports = { doctor };
