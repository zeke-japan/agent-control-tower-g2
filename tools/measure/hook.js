'use strict';
// Phase 4 実測モード: PermissionRequest の入力の「形」だけを記録する Hook。
//
// - 決定は一切出力しない（stdout 空・exit 0）。Kiro は常に通常の承認画面を表示する。
// - 記録するのは、キー名・型・文字数・真偽値の関係・既知の分類だけ。値（パス、コマンド、URL、内容、cwd、session_id）は記録しない。
// - probe Hook または relay Hook が有効なときは、何もせずに終了する（同時実行を避ける）。
// - 分類モジュール（tools/policy）を「影」で実行し、A / B / C の分類と理由コードを記録する（判定には使わない）。
const fs = require('node:fs');
const path = require('node:path');
const { getConfig } = require('../permission-probe/common');
const { classify, pathFlags, looksSecret } = require('../policy/policy');
const { loadPolicyConfig } = require('../policy/config');

const MAX_INPUT_BYTES = 256 * 1024;
const MAX_KEYS = 32;
const LOG_MAX_BYTES = 1024 * 1024; // 超えたら .1 へ退避（最大 2 ファイル）
const OTHER_HOOKS = ['permission-request-probe.json', 'permission-request-relay.json'];
// 先頭のプログラム名は、この一覧にあるものだけを記録する（それ以外は "other"）。
const KNOWN_PROGRAMS = new Set([
  'git', 'npm', 'npx', 'node', 'yarn', 'pnpm', 'bun', 'deno', 'python', 'python3', 'pip', 'pip3', 'uv', 'cargo', 'rustc', 'go', 'make',
  'docker', 'kubectl', 'aws', 'gh', 'curl', 'wget', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'sed', 'awk', 'wc', 'sort',
  'echo', 'printf', 'pwd', 'cd', 'mkdir', 'rm', 'mv', 'cp', 'touch', 'chmod', 'chown', 'ln', 'tar', 'zip', 'unzip', 'sudo', 'env',
  'export', 'source', 'bash', 'sh', 'zsh', 'open', 'kill', 'pkill', 'ps', 'lsof', 'which', 'tsc', 'jest', 'vitest', 'eslint',
  'prettier', 'evenhub', 'evenhub-simulator', 'tailscale', 'brew', 'diff', 'xargs', 'tee', 'date', 'sleep', 'test', 'true', 'false',
]);
const KNOWN_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'add', 'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'branch', 'merge', 'rebase', 'reset', 'stash',
  'tag', 'show', 'remote', 'clone', 'init', 'restore', 'rm', 'mv', 'install', 'ci', 'run', 'test', 'build', 'start', 'exec', 'publish',
  'audit', 'outdated', 'update', 'uninstall', 'ls', 'view', 'list', '--test', '--version', '-v', '-e', '-c', '-m', 'version',
]);

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (c) => {
      size += c.length;
      if (size > MAX_INPUT_BYTES) {
        reject(new Error('too_large'));
        process.stdin.destroy();
        return;
      }
      chunks.push(c);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const safeKey = (k) => (/^[A-Za-z0-9_.-]{1,40}$/.test(k) ? k : '<other>');
const safeName = (s) => (typeof s === 'string' && /^[A-Za-z0-9_.@/:-]{1,64}$/.test(s) ? s : typeof s === 'string' ? '<other>' : null);
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
// オブジェクトの形: { key: { type, len?, items? } }。値は記録しない。入れ子は 1 段の型だけ。
function shapeOf(o) {
  if (!isObj(o)) return { _type: typeOf(o) };
  const out = {};
  const keys = Object.keys(o).sort();
  for (const k of keys.slice(0, MAX_KEYS)) {
    const v = o[k];
    const d = { type: typeOf(v) };
    if (typeof v === 'string') d.len = v.length;
    if (Array.isArray(v)) {
      d.len = v.length;
      d.items = [...new Set(v.slice(0, 16).map(typeOf))];
    }
    if (isObj(v)) d.keys = Object.keys(v).length;
    out[safeKey(k)] = d;
  }
  if (keys.length > MAX_KEYS) out['<more>'] = { type: 'count', len: keys.length - MAX_KEYS };
  return out;
}
// パス文字列の性質（値は記録しない）
function pathFeatures(p, cwd, home) {
  if (typeof p !== 'string') return null;
  const f = { absolute: path.isAbsolute(p), normalized: path.isAbsolute(p) && path.normalize(p) === p, has_dotdot: p.split(/[\\/]/).includes('..'), tilde: p.startsWith('~') };
  if (typeof cwd === 'string' && path.isAbsolute(cwd) && f.absolute) f.inside_cwd = p === cwd || p.startsWith(cwd + path.sep);
  const flags = pathFlags(p, home);
  f.secret_name = flags.secret;
  f.protected = flags.protected;
  if (f.absolute) {
    try {
      const st = fs.lstatSync(p);
      f.exists = true;
      f.kind = st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
      try {
        f.canonical = fs.realpathSync.native(p) === p;
      } catch {
        f.canonical = false;
      }
    } catch {
      f.exists = false;
    }
  }
  return f;
}
// シェルコマンドの性質（コマンド文字列そのものは記録しない）
function shellFeatures(cmd) {
  if (typeof cmd !== 'string') return null;
  const words = cmd.trim().split(/\s+/);
  const head = words[0] ? path.basename(words[0]) : '';
  const sub = words[1];
  return {
    len: cmd.length,
    lines: cmd.split('\n').length,
    printable: /^[\x20-\x7e]*$/.test(cmd),
    secret_like: looksSecret(cmd),
    ops: {
      and: cmd.includes('&&'),
      or: cmd.includes('||'),
      semicolon: cmd.includes(';'),
      pipe: /(^|[^|])\|([^|]|$)/.test(cmd),
      redirect: /[<>]/.test(cmd),
      subst: cmd.includes('$(') || cmd.includes('`'),
      var: /\$[A-Za-z_{]/.test(cmd),
      background: /(^|[^&])&(\s*$|\s+[^&])/.test(cmd),
      heredoc: cmd.includes('<<'),
      env_assign: /^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(cmd),
      glob: /[*?]/.test(cmd),
      quote: /["']/.test(cmd),
    },
    head: KNOWN_PROGRAMS.has(head) ? head : head ? 'other' : null,
    sub: KNOWN_PROGRAMS.has(head) && sub ? (KNOWN_SUBCOMMANDS.has(sub) ? sub : 'other') : null,
    words: words.length,
  };
}
function urlFeatures(u) {
  if (typeof u !== 'string') return null;
  try {
    const x = new URL(u);
    const host = x.hostname;
    return {
      scheme: x.protocol.replace(':', ''),
      has_query: x.search.length > 1,
      has_fragment: x.hash.length > 1,
      has_userinfo: !!(x.username || x.password),
      host_kind: host === 'localhost' || host.endsWith('.localhost') ? 'localhost' : /^[\d.]+$/.test(host) || host.includes(':') ? 'ip' : 'domain',
      len: u.length,
      secret_like: looksSecret(u),
    };
  } catch {
    return { parse: false, len: u.length };
  }
}
// 1 件分の記録（値を含まない）
function record(input, cfg, policyCtx) {
  const ti = isObj(input.tool_input) ? input.tool_input : null;
  const perm = isObj(input.permission) ? input.permission : null;
  const rec = {
    ts: new Date().toISOString(),
    event: safeName(input.hook_event_name),
    tool: safeName(input.tool_name),
    capability: perm ? safeName(perm.capability) : null,
    tool_input: shapeOf(input.tool_input),
    permission: shapeOf(input.permission),
    cwd_present: typeof input.cwd === 'string',
    session_present: typeof input.session_id === 'string',
    rel: {},
  };
  if (ti && perm) {
    // 比較相手のキーが tool_input にある場合だけ記録する（無いキーとの比較を「不一致」と誤記録しない）
    if ('resource' in perm && 'path' in ti) rec.rel.resource_eq_path = perm.resource === ti.path;
    if ('command' in perm && 'command' in ti) rec.rel.command_eq_command = perm.command === ti.command;
    if ('command' in perm && !('command' in ti)) rec.rel.command_without_input_command = true;
    if (Array.isArray(perm.paths) && 'path' in ti) rec.rel.paths_eq_path = perm.paths.length === 1 && perm.paths[0] === ti.path;
    if (Array.isArray(perm.paths)) rec.rel.paths_count = perm.paths.length;
    if ('resource' in perm && typeof perm.resource === 'string' && 'url' in ti) rec.rel.resource_eq_url = perm.resource === ti.url;
  }
  // 代表的な値の性質
  const pathLike = ti && typeof ti.path === 'string' ? ti.path : perm && typeof perm.resource === 'string' && !/^[a-z]+:\/\//i.test(perm.resource) ? perm.resource : null;
  if (pathLike !== null) rec.path = pathFeatures(pathLike, input.cwd, cfg.home);
  if (ti && typeof ti.command === 'string') rec.shell = shellFeatures(ti.command);
  const urlLike = ti && typeof ti.url === 'string' ? ti.url : perm && typeof perm.resource === 'string' && /^[a-z]+:\/\//i.test(perm.resource) ? perm.resource : null;
  if (urlLike !== null) rec.url = urlFeatures(urlLike);
  if (ti && typeof ti.query === 'string') rec.query = { len: ti.query.length, secret_like: looksSecret(ti.query) };
  // 分類（影で実行。Kiro への応答には使わない）
  const c = classify(input, policyCtx);
  rec.policy = { tier: c.tier, kind: c.kind, reasons: c.reasons, config_ok: policyCtx.configOk, config_errors: policyCtx.configErrors };
  return rec;
}
function otherHooksEnabled(root) {
  for (const f of OTHER_HOOKS) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, '.kiro', 'hooks', f), 'utf8'));
      if (Array.isArray(j.hooks) && j.hooks.some((h) => h && h.enabled !== false)) return true;
    } catch {
      /* 定義が無い・読めない場合は無効とみなす */
    }
  }
  return false;
}
function appendLog(cfg, rec) {
  fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(cfg.measureLog).size >= LOG_MAX_BYTES) fs.renameSync(cfg.measureLog, cfg.measureLog + '.1');
  } catch {
    /* 未作成 */
  }
  fs.appendFileSync(cfg.measureLog, JSON.stringify(rec) + '\n', { mode: 0o600 });
}
function measureConfig() {
  const base = getConfig();
  const home = process.env.KCT_PROBE_HOME ? path.resolve(process.env.KCT_PROBE_HOME) : require('node:os').homedir();
  return { ...base, home, measureLog: path.join(base.logDir, 'permission-measure.jsonl') };
}
async function main() {
  const cfg = measureConfig();
  if (otherHooksEnabled(cfg.root)) return; // probe / relay と同時に動かさない
  let input;
  let raw;
  try {
    raw = await readStdin();
    input = JSON.parse(raw);
  } catch (e) {
    appendLog(cfg, { ts: new Date().toISOString(), error: e && e.message === 'too_large' ? 'input_too_large' : 'input_not_json' });
    return;
  }
  if (!isObj(input)) {
    appendLog(cfg, { ts: new Date().toISOString(), error: 'input_not_object' });
    return;
  }
  const loaded = loadPolicyConfig({
    file: process.env.KCT_POLICY_FILE || undefined,
    home: cfg.home,
    workspaceRoots: [cfg.root, typeof input.cwd === 'string' ? input.cwd : null].filter(Boolean),
  });
  const policyCtx = { home: cfg.home, builtinTarget: cfg.target, allowRoots: loaded.allowRoots, configOk: loaded.ok, configErrors: loaded.errors };
  appendLog(cfg, record(input, cfg, policyCtx));
}
module.exports = { record, shapeOf, shellFeatures, urlFeatures, pathFeatures, otherHooksEnabled };
if (require.main === module) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0)); // 何も出力しない = 通常の承認画面
}
