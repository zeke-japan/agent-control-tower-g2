'use strict';
// Kiro PermissionRequest Hook（Phase 1 検証用プローブ）。
//
// 方針:
//  - 応答（allow/deny）するのは、専用テストファイルの read_file だけ。
//  - allow/deny 等のモードは 1 回限り。応答前に rename で原子的に消費する。
//  - 少しでも想定外の入力・状態・エラーがあれば、何も出力せず exit 0（= 通常の承認プロンプト）。
//  - 対象外の操作の入力内容はログに保存しない。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MODES, getConfig } = require('./common');

const MAX_INPUT_BYTES = 256 * 1024;
const EVENT_NAMES = new Set(['PermissionRequest', 'permissionRequest']);
const TIMEOUT_MODE_SLEEP_MS = 30 * 1000; // Hook の timeout(10s) より十分長い

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sanitize = (v, max = 64) =>
  typeof v === 'string' ? v.replace(/[^\x20-\x7e]/g, '?').slice(0, max) : null;

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (c) => {
      size += c.length;
      if (size > MAX_INPUT_BYTES) {
        reject(new Error('input too large'));
        process.stdin.destroy();
        return;
      }
      chunks.push(c);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

// 診断用の型・値の要約。承認判定には一切使わない。
// 文字列の値は保存しない（resource は専用ファイルとの一致可否のみ、command は有無のみ）。
const MAX_DIAG_KEYS = 20;
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const keyTypes = (o) => {
  const out = {};
  for (const k of Object.keys(o).slice(0, MAX_DIAG_KEYS)) out[sanitize(k, 32)] = typeName(o[k]);
  return out;
};
const numOrType = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeName(v));
function buildDiag(ti, perm, cfg) {
  const d = {
    tool_input_types: keyTypes(ti),
    limit: 'absent',
    offset: 'absent',
    permission_keys: null,
    permission_types: null,
    permission_paths_type: 'absent',
    permission_paths_match: null,
    permission_resource: 'absent',
    permission_command: 'absent',
  };
  if ('limit' in ti) d.limit = numOrType(ti.limit);
  if ('offset' in ti) d.offset = numOrType(ti.offset);
  if (!isPlainObject(perm)) {
    d.permission_keys = typeName(perm);
    return d;
  }
  d.permission_keys = Object.keys(perm).slice(0, MAX_DIAG_KEYS).map((k) => sanitize(k, 32)).sort();
  d.permission_types = keyTypes(perm);
  if ('paths' in perm) {
    d.permission_paths_type = typeName(perm.paths);
    if (Array.isArray(perm.paths)) d.permission_paths_match = perm.paths.map((p) => p === cfg.target);
  }
  if ('resource' in perm) {
    d.permission_resource = typeof perm.resource === 'string' ? (perm.resource === cfg.target ? 'match' : 'other') : typeName(perm.resource);
  }
  if ('command' in perm) d.permission_command = typeof perm.command === 'string' ? 'string' : typeName(perm.command);
  return d;
}

// 入力が「専用テストファイルの読み取りのみ」であることを厳密に検証する。
// 既知の形と完全に一致しない場合は valid=false（= passthrough）。
function classify(input, cfg) {
  const info = {
    event: null,
    tool_name: null,
    capability: null,
    tool_input_keys: null,
    paths_count: null,
    target_match: false,
    valid: false,
    shape: null,
    reason: '',
    diag: null,
  };
  if (!isPlainObject(input)) {
    info.reason = 'input is not an object';
    return info;
  }
  info.event = sanitize(input.hook_event_name);
  info.tool_name = sanitize(input.tool_name);
  const ti = input.tool_input;
  const perm = input.permission;
  if (isPlainObject(ti)) info.tool_input_keys = Object.keys(ti).map((k) => sanitize(k, 32)).sort();
  if (isPlainObject(perm)) {
    info.capability = sanitize(perm.capability);
    if (Array.isArray(perm.paths)) info.paths_count = perm.paths.length;
  }
  if (isPlainObject(ti) && ti.path === cfg.target) info.target_match = true;
  // 診断情報（段階A）。判定には使わない。ログへは target_match のときだけ出力する。
  if (info.target_match) info.diag = buildDiag(ti, perm, cfg);

  if (!EVENT_NAMES.has(input.hook_event_name)) {
    info.reason = 'unexpected hook_event_name';
    return info;
  }
  if (input.tool_name !== 'read_file') {
    info.reason = 'tool_name is not read_file';
    return info;
  }
  if (!isPlainObject(ti) || !isPlainObject(perm)) {
    info.reason = 'tool_input or permission missing';
    return info;
  }
  // 既知の 2 つの形のみ許可。未知のキーや型があれば推測せず passthrough。
  //  - 従来形: tool_input={path}, permission={capability, paths:[1件]}
  //  - 実測形(段階B): tool_input={path, limit:null, offset:null}, permission={capability, resource}
  // permission に resource がある、または tool_input に limit/offset がある場合は実測形として検証する。
  const measured = 'resource' in perm || 'limit' in ti || 'offset' in ti;
  if (typeof ti.path !== 'string') {
    info.reason = 'tool_input.path is not a string';
    return info;
  }
  if (perm.capability !== 'fs_read') {
    info.reason = 'capability is not fs_read';
    return info;
  }
  if (measured) {
    const tiKeys = Object.keys(ti).sort().join(',');
    const pKeys = Object.keys(perm).sort().join(',');
    if (tiKeys !== 'limit,offset,path') {
      info.reason = 'tool_input shape not exactly {path, limit, offset}';
      return info;
    }
    if (ti.limit !== null || ti.offset !== null) {
      info.reason = 'limit/offset are not null';
      return info;
    }
    if (pKeys !== 'capability,resource' || typeof perm.resource !== 'string') {
      info.reason = 'permission shape not exactly {capability, resource}';
      return info;
    }
    // 文字列の完全一致のみ。
    if (!path.isAbsolute(ti.path) || ti.path !== cfg.target || perm.resource !== cfg.target) {
      info.reason = 'path is not the dedicated test file';
      return info;
    }
    info.shape = 'measured';
  } else {
    if (Object.keys(ti).length !== 1) {
      info.reason = 'tool_input shape not exactly {path}';
      return info;
    }
    if (!Object.keys(perm).every((k) => k === 'capability' || k === 'paths')) {
      info.reason = 'permission has unexpected keys';
      return info;
    }
    if (!Array.isArray(perm.paths) || perm.paths.length !== 1 || typeof perm.paths[0] !== 'string') {
      info.reason = 'permission.paths is not exactly one string';
      return info;
    }
    // 文字列の完全一致のみ（正規化や相対パス解決による推測はしない）。
    if (!path.isAbsolute(ti.path) || ti.path !== cfg.target || perm.paths[0] !== cfg.target) {
      info.reason = 'path is not the dedicated test file';
      return info;
    }
    info.shape = 'legacy';
  }
  // 対象が実在の通常ファイルで、シンボリックリンクを経由しないこと。
  try {
    const st = fs.lstatSync(cfg.target);
    if (!st.isFile() || fs.realpathSync(cfg.target) !== cfg.target) {
      info.reason = 'test file is not a plain regular file';
      return info;
    }
  } catch {
    info.reason = 'test file does not exist';
    return info;
  }
  info.valid = true;
  return info;
}

function writeLog(cfg, info, outcome, extra = {}, input) {
  const entry = {
    ts: new Date().toISOString(),
    event: info.event,
    tool_name: info.tool_name,
    capability: info.capability,
    tool_input_keys: info.tool_input_keys,
    paths_count: info.paths_count,
    target_match: info.target_match,
    valid_target: info.valid,
    shape: info.shape,
    outcome,
    ...extra,
  };
  // 入力内容を保存するのは、専用テストファイルと完全一致した場合のみ。
  if (info.target_match && isPlainObject(input)) {
    entry.tool_input = { path: input.tool_input.path };
    entry.permission_paths = Array.isArray(input.permission && input.permission.paths)
      ? input.permission.paths.filter((p) => p === cfg.target)
      : null;
    if (info.diag) entry.diag = info.diag;
  }
  fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(cfg.logFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

// モードを原子的に消費する。rename は同一ファイルに対して 1 プロセスしか成功しないため、
// 並行実行でも 1 回限りになる。消費できなければ null（= passthrough）。
function consumeMode(cfg) {
  const tmp = `${cfg.modeFile}.consumed.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(cfg.modeFile, tmp);
  } catch {
    return null;
  }
  try {
    const text = fs.readFileSync(tmp, 'utf8').trim();
    return MODES.includes(text) ? text : 'invalid-mode-file';
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

async function main() {
  const cfg = getConfig();
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    try {
      writeLog(cfg, classify(null, cfg), 'passthrough', { reason: 'unreadable or invalid stdin' });
    } catch {
      /* ignore */
    }
    return;
  }

  const info = classify(input, cfg);
  if (!info.valid) {
    writeLog(cfg, info, 'passthrough', { reason: info.reason }, input);
    return;
  }

  const mode = consumeMode(cfg);
  if (mode === null || mode === 'passthrough' || mode === 'invalid-mode-file') {
    writeLog(cfg, info, 'passthrough', { reason: mode === null ? 'no armed mode' : mode, mode }, input);
    return;
  }

  // 応答前にログを書く。書けなければ例外 -> 外側で passthrough になる。
  writeLog(cfg, info, mode, { mode }, input);

  switch (mode) {
    case 'allow':
      emit({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
      return;
    case 'deny':
      emit({
        hookSpecificOutput: {
          decision: { behavior: 'deny', message: 'Denied by kiro-control-tower probe (deny test).' },
        },
      });
      return;
    case 'invalid':
      process.stdout.write('{invalid-json');
      return;
    case 'crash':
      process.stderr.write('kiro-control-tower probe: intentional crash (exit 1)\n');
      process.exitCode = 1;
      return;
    case 'timeout':
      // Hook の timeout を超えて待つ。生き残った場合も出力なし・exit 0。
      await new Promise((r) => setTimeout(r, TIMEOUT_MODE_SLEEP_MS));
      return;
    default:
      return;
  }
}

// Phase 2 の relay Hook がバリデーションを再利用するための export。挙動は変えない。
module.exports = { classify };

if (require.main === module) {
  main().catch(() => {
    // 何が起きても allow/deny は出さない。stdout 空 + exit 0 = 通常の承認プロンプト。
    process.exitCode = 0;
  });
}
