'use strict';
// CLI entry: run(argv, { home, api, stdin, stdout, isTTY, now, sleep, signal, nodeVersion }) -> exit code.
// Everything that touches the outside world is injected so tests can use a temp HOME and a local cloud.
const { paths } = require('../paths');
const { validOrigin } = require('../api');
const { DEFAULT_API, NPX, VERSION } = require('./constants');
const U = require('./util');
const C = require('./common');
const { say, CliError, Interrupted } = U;

const COMMANDS = {
  setup: () => require('./setup').setup,
  pair: () => require('./pair').pair,
  doctor: () => require('./doctor').doctor,
  uninstall: () => require('./uninstall').uninstall,
};
const HELP = `Agent Control Tower: approve Kiro permission prompts from Even G2 glasses.

Usage: ${NPX} <command> [options]

Commands:
  setup       Install the Kiro Hook, create your anonymous account, pair your phone and test the glasses
  pair        Show a new pairing code (for another phone, or after Disconnect)
  doctor      Check the installation (read-only)
  uninstall   Remove everything setup created

Options:
  --yes               Consent without a prompt (required when not run in a terminal)
  --telemetry         Share anonymous setup timing (no content)
  --no-telemetry      Do not share it (default)
  --api <origin>      Cloud origin (development and tests only)
  --help, --version
`;

function parseArgs(argv) {
  const o = { cmd: null, yes: false, telemetry: undefined, api: null, help: false, version: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--telemetry') o.telemetry = true;
    else if (a === '--no-telemetry') o.telemetry = false;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--version' || a === '-v') o.version = true;
    else if (a === '--api' || a.startsWith('--api=')) {
      const v = a === '--api' ? argv[++i] : a.slice(6);
      if (!v || !validOrigin(v)) o.error = '--api needs an origin such as https://host or http://127.0.0.1:PORT';
      else o.api = v;
    } else if (a.startsWith('-')) o.error = `Unknown option: ${a}`;
    else if (!o.cmd) o.cmd = a;
    else o.error = `Unexpected argument: ${a}`;
  }
  return o;
}

async function run(argv, opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const o = parseArgs(argv);
  const ctx = {
    stdout,
    stdin: opts.stdin || process.stdin,
    isTTY: opts.isTTY !== undefined ? !!opts.isTTY : !!(process.stdin.isTTY && process.stdout.isTTY),
    now: opts.now || Date.now,
    sleep: opts.sleep || U.defaultSleep,
    signal: opts.signal,
    nodeVersion: opts.nodeVersion || process.versions.node,
    yes: o.yes,
    telemetry: o.telemetry,
    apiFlag: o.api,
    api: o.api || opts.api || DEFAULT_API,
    p: paths(opts.home),
    changed: [],
    reader: null,
  };
  if (o.version) return say(ctx, VERSION), 0;
  if (o.help) return say(ctx, HELP.trimEnd()), 0;
  if (o.error || !o.cmd || !COMMANDS[o.cmd]) {
    if (o.error) say(ctx, o.error);
    else if (o.cmd) say(ctx, `Unknown command: ${o.cmd}`);
    say(ctx, HELP.trimEnd());
    return o.cmd || o.error ? 2 : 0;
  }
  try {
    return await COMMANDS[o.cmd]()(ctx);
  } catch (e) {
    if (e instanceof Interrupted) {
      say(ctx, '');
      say(ctx, 'Interrupted.');
      say(ctx, `Changed so far: ${C.changedText(ctx)}`);
      say(ctx, `Nothing is half-written. To continue, re-run: ${C.rerun(ctx, o.cmd)}`);
      return 130;
    }
    say(ctx, '');
    if (e instanceof CliError) {
      say(ctx, `✖ ${e.what}`);
      say(ctx, `  Error code: ${e.code}`);
      say(ctx, `Changed so far: ${C.changedText(ctx)}`);
      say(ctx, `Fix: ${e.fix}`);
      say(ctx, `Re-run: ${C.rerun(ctx, o.cmd)}`);
    } else {
      say(ctx, `✖ Unexpected error: ${e && e.message}`);
      say(ctx, `Changed so far: ${C.changedText(ctx)}`);
      say(ctx, 'Fix: re-run the command; setup continues where it stopped. If it repeats, report it with the message above.');
      say(ctx, `Re-run: ${C.rerun(ctx, o.cmd)}`);
    }
    return 1;
  } finally {
    if (ctx.reader) ctx.reader.close();
  }
}
module.exports = { run, parseArgs, DEFAULT_API };
