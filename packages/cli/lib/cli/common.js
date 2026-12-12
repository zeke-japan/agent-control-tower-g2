'use strict';
// Pieces shared by the commands: prompts and consent, manifest, hook file, status polling, pairing display.
const fs = require('node:fs');
const path = require('node:path');
const { call } = require('../api');
const { MARKER, HOOK_NAMES, NPX, VERSION } = require('./constants');
const U = require('./util');
const { CliError, say, wait } = U;

const rerun = (ctx, cmd) => `${NPX} ${cmd}${ctx.apiFlag ? ` --api ${ctx.apiFlag}` : ''}${ctx.yes ? ' --yes' : ''}`;
const changedText = (ctx) => (ctx.changed.length ? ctx.changed.join('; ') : 'nothing');

async function ask(ctx, prompt) {
  if (!ctx.reader) ctx.reader = new U.LineReader(ctx.stdin);
  ctx.stdout.write(prompt + ' ');
  const line = await ctx.reader.line(ctx.signal);
  ctx.stdout.write('\n');
  return line;
}
const isYes = (s) => typeof s === 'string' && /^(y|yes)$/i.test(s.trim());

// Prints the plan, then asks. Returns true only for explicit consent (--yes, or typed y/yes).
async function consent(ctx, planLines, cmd) {
  for (const l of planLines) say(ctx, l);
  say(ctx);
  if (ctx.yes) {
    say(ctx, '--yes given: continuing without asking.');
    return true;
  }
  if (!ctx.isTTY) {
    say(ctx, 'This is not an interactive terminal, so I cannot ask for your OK. Nothing was changed.');
    say(ctx, `To approve in advance, re-run: ${NPX} ${cmd} --yes`);
    return false;
  }
  const a = await ask(ctx, 'Proceed? Type "yes" to continue:');
  if (isYes(a)) return true;
  say(ctx, 'Nothing was changed.');
  return false;
}

// Prefer a stable path to the same Node binary (e.g. /opt/homebrew/bin/node instead of the versioned
// /opt/homebrew/Cellar/node/<version>/bin/node, which changes on every `brew upgrade node`).
// Only a PATH entry whose real path is the running binary is accepted; otherwise the running binary is used.
function stableNodePath(env = process.env, execPath = process.execPath) {
  let real;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  const versioned = (pth) => /\/Cellar\/|\/\.nvm\/versions\/|\/\.volta\/tools\/image\/|\/fnm\/node-versions\//.test(pth);
  if (!versioned(execPath)) return execPath;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const cand = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try {
      if (!versioned(cand) && fs.realpathSync(cand) === real) return cand;
    } catch {
      /* not there */
    }
  }
  return execPath;
}
// ---- manifest ----
function loadManifest(p) {
  const m = U.readJson(p.manifest);
  return m && typeof m === 'object' && Array.isArray(m.files) ? m : null;
}
function saveManifest(ctx, m) {
  m.updated = new Date(ctx.now()).toISOString();
  U.mkdirTracked(ctx.p.appRoot, 0o700, m.createdDirs);
  U.writeAtomic(ctx.p.manifest, JSON.stringify(m, null, 2) + '\n', 0o600);
}

// ---- hook file ----
function hookCommand(appDir) {
  return `${U.shq(stableNodePath())} ${U.shq(path.join(appDir, 'lib', 'hook.js'))}`;
}
function buildHookDoc(appDir) {
  const command = hookCommand(appDir);
  const description = (what) => `${MARKER} ${VERSION}. ${what} Changes no Kiro setting; remove with: npx agent-control-tower-g2 uninstall`;
  return {
    version: 'v1',
    hooks: [
      {
        name: HOOK_NAMES.permission,
        trigger: 'PermissionRequest',
        matcher: '*',
        action: { type: 'command', command },
        timeout: 130,
        enabled: true,
        description: description('Offers Kiro permission prompts on your Even G2 glasses; Kiro still shows its own prompt otherwise.'),
      },
      {
        name: HOOK_NAMES.stop,
        trigger: 'Stop',
        action: { type: 'command', command },
        timeout: 10,
        enabled: true,
        description: description('Tells your glasses that a Kiro turn finished.'),
      },
    ],
  };
}
// Other Hooks (read-only scan) that also react to PermissionRequest.
function otherPermissionHooks(p) {
  const found = [];
  let files = [];
  try {
    files = fs.readdirSync(p.kiroHooksDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return found;
  }
  for (const f of files) {
    const full = path.join(p.kiroHooksDir, f);
    if (full === p.hookFile) continue;
    const doc = U.readJson(full);
    const list = doc && Array.isArray(doc.hooks) ? doc.hooks : doc && typeof doc === 'object' && doc.trigger ? [doc] : [];
    for (const h of list) {
      if (h && typeof h.trigger === 'string' && h.trigger.toLowerCase() === 'permissionrequest' && h.enabled !== false) found.push(`${h.name || '(unnamed)'} (${f})`);
    }
  }
  return found;
}
// 'none' | 'ours' | 'foreign'
function hookFileState(p) {
  if (!U.exists(p.hookFile)) return 'none';
  return U.isOurHookDoc(U.readJson(p.hookFile)) ? 'ours' : 'foreign';
}

// ---- cloud ----
function netFail(e, what) {
  if (e && e.status === 0) {
    return new CliError('E_UNREACHABLE', `${what}: cannot reach the Agent Control Tower cloud.`, 'Check your internet connection or proxy, then re-run the same command.');
  }
  return new CliError('E_API', `${what}: the cloud answered unexpectedly (${e && (e.status || e.message)}${e && e.code ? ` ${e.code}` : ''}).`, 'Wait a minute and re-run the same command. If it keeps happening, report it at the project page.');
}
const status = (ctx, creds) => call(creds.api, 'GET', '/v1/pc/status', { token: creds.pc_token });

function showCode(ctx, code, label) {
  say(ctx);
  say(ctx, '  ┌──────────────────────────┐');
  say(ctx, `  │        ${code}         │`);
  say(ctx, '  └──────────────────────────┘');
  say(ctx);
  say(ctx, `  PC name: ${label}`);
  say(ctx, '  On your phone: Even Realities app → Agent Control Tower → Connect PC → enter the code.');
  say(ctx, `  Check that the phone shows the same name: ${label}`);
  say(ctx);
}
// Waits (poll every 2 s, up to maxMs) until `done(status)` is true. Returns the status, or null on timeout.
// Tolerates a few failed polls; `onTick(status)` lets the caller print progress.
async function pollStatus(ctx, creds, { maxMs, done, onTick }) {
  const deadline = ctx.now() + maxMs;
  let fails = 0;
  for (;;) {
    try {
      const st = await status(ctx, creds);
      fails = 0;
      if (onTick) onTick(st);
      if (done(st)) return st;
    } catch (e) {
      if (e && e.status === 401) throw new CliError('E_TOKEN', 'The cloud no longer accepts this PC\'s credentials.', `Run: ${rerun(ctx, 'setup')}`);
      if (++fails >= 5) throw netFail(e, 'Lost connection while waiting');
    }
    if (ctx.now() >= deadline) return null;
    await wait(ctx, 2000);
  }
}
async function waitForPairing(ctx, creds, code, label) {
  showCode(ctx, code, label);
  say(ctx, 'Waiting for pairing (up to 10 minutes). Press Ctrl+C to stop; nothing is lost.');
  const st = await pollStatus(ctx, creds, { maxMs: 10 * 60 * 1000, done: (s) => s.paired });
  if (!st) {
    throw new CliError('E_PAIR_TIMEOUT', 'Pairing was not completed within 10 minutes.', `Get a new code with: ${NPX} pair   (then run \`${NPX} setup\` again to finish the glasses test)`);
  }
  say(ctx, `✔ Phone connected (${label})`);
  return st;
}

module.exports = {
  stableNodePath, rerun, changedText, ask, isYes, consent, loadManifest, saveManifest, hookCommand, buildHookDoc, otherPermissionHooks, hookFileState, netFail, status, showCode, pollStatus, waitForPairing };
