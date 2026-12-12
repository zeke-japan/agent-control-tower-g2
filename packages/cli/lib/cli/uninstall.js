'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { call } = require('../api');
const { readCredentials } = require('../credentials');
const { NPX } = require('./constants');
const U = require('./util');
const C = require('./common');
const { say } = U;

async function uninstall(ctx) {
  const p = ctx.p;
  const m = C.loadManifest(p);
  const hookState = C.hookFileState(p);
  const present = m || hookState !== 'none' || U.exists(p.credentials) || U.exists(p.appRoot) || U.exists(p.disabledFlag);
  if (!present) {
    say(ctx, 'Nothing to remove.');
    return 0;
  }
  const sandboxOurs = m && m.sandbox && m.sandbox.path === p.sandboxFile;
  const plan = [
    'Agent Control Tower uninstall',
    '',
    'This will:',
    '  - delete your anonymous cloud account and all its data (the phone connection stops working)',
    `  - remove the Kiro Hook file ${p.hookFile} (only if it is ours)`,
    `  - remove ${p.appRoot} (app copy, install record, state, backups)`,
    `  - remove your credentials ${p.credentials} and the kill-switch file, if present`,
    `  - remove ${p.sandboxFile} only if it is unchanged since setup${sandboxOurs ? '' : ' (no record that setup created it: it will be kept)'}`,
    '',
    'It does NOT touch ~/.kiro/settings/permissions.yaml, other Kiro settings, other Hook files, or your policy file.',
  ];
  if (!(await C.consent(ctx, plan, 'uninstall'))) return 1;
  say(ctx);
  const removed = [];
  const kept = [];
  const warn = [];
  const rm = (f, label) => {
    try {
      fs.rmSync(f, { recursive: true, force: true });
      removed.push(label || f);
    } catch (e) {
      kept.push(`${f} (could not remove: ${e.code || e.message})`);
    }
  };
  // 1. cloud account
  // The credentials file is the only way to delete the cloud account, so it is kept whenever that deletion did not
  // happen. A paired account does not expire on its own.
  const cr = readCredentials(p.credentials);
  let keepCredentials = false;
  if (!cr.ok) {
    if (U.exists(p.credentials)) {
      keepCredentials = true;
      warn.push(`Credentials unreadable (${cr.error}), so the cloud account was NOT deleted. The credentials file was kept.`);
      warn.push(`  Fix it (for example: chmod 600 '${p.credentials}'), then run ${NPX} uninstall again to delete the account.`);
    }
  } else {
    try {
      await call(cr.creds.api, 'DELETE', '/v1/account', { token: cr.creds.pc_token, timeoutMs: 8000 });
      removed.push('cloud account (deleted)');
    } catch (e) {
      if (e && e.status === 401) warn.push('The cloud account was already gone.');
      else {
        keepCredentials = true;
        warn.push('Could not delete the cloud account (cloud unreachable?). The credentials file was kept.');
        warn.push(`  When you are online, run ${NPX} uninstall again to delete the account.`);
      }
    }
  }
  // 2. hook file
  if (hookState === 'ours') rm(p.hookFile);
  else if (hookState === 'foreign') kept.push(`${p.hookFile} (not created by Agent Control Tower)`);
  // 3. sandbox
  if (U.exists(p.sandboxFile)) {
    let same = false;
    try {
      same = !!sandboxOurs && U.sha256File(p.sandboxFile) === m.sandbox.sha256;
    } catch {
      /* unreadable: keep */
    }
    if (same) rm(p.sandboxFile);
    else kept.push(`${p.sandboxFile} (${sandboxOurs ? 'modified since setup' : 'not created by setup'})`);
  }
  // 4. credentials, kill switch, app root contents
  if (keepCredentials) kept.push(`${p.credentials} (needed to delete the cloud account later)`);
  else if (U.exists(p.credentials)) rm(p.credentials);
  if (U.exists(p.disabledFlag)) rm(p.disabledFlag);
  for (const sub of [p.stateDir, path.join(p.appRoot, 'backup'), path.join(p.appRoot, 'app')]) if (U.exists(sub)) rm(sub);
  if (U.exists(p.manifest)) rm(p.manifest);
  // 5. empty directories we know about
  const dirs = [p.appRoot, p.configDir, ...(m && Array.isArray(m.createdDirs) ? [...m.createdDirs].reverse() : [])];
  for (const d of [...new Set(dirs)]) {
    if (!d.startsWith(p.home + path.sep)) continue; // never outside the home directory
    if (U.exists(d) && U.rmdirIfEmpty(d)) removed.push(`${d}/ (empty folder)`);
  }
  if (U.exists(p.configDir)) kept.push(`${p.configDir}/ (still contains other files, e.g. policy.json)`);
  say(ctx, 'Removed:');
  for (const r of removed) say(ctx, `  - ${r}`);
  if (!removed.length) say(ctx, '  (nothing)');
  if (kept.length) {
    say(ctx, 'Kept:');
    for (const k of kept) say(ctx, `  - ${k}`);
  }
  for (const w of warn) say(ctx, w.startsWith('  ') ? w : `! ${w}`);
  say(ctx);
  say(ctx, 'On your phone: Agent Control Tower → Disconnect, then remove the app in Even Hub.');
  say(ctx, 'Start a new Kiro session so Kiro forgets the Hook.');
  return keepCredentials ? 1 : 0;
}
module.exports = { uninstall };
