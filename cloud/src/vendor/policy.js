'use strict';
// Phase 4: PermissionRequest の分類モジュール（土台）。外部ライブラリなし。
//
// 分類:
//   A: G2 / ブラウザから Allow / Deny できる（2 段階確認）。明示的に許可された範囲だけ。
//   B: 通知と Deny だけ（Allow は Kiro 標準の承認画面で行う。ブラウザからも Allow しない）。
//   C: 通知だけ（秘密情報を含まないメタデータのみ）。Hook は待たずに Kiro 標準の承認画面へ戻す。
// 方針:
//   - 許可リスト方式。実測した入力の形（tool_name × capability × キー集合）と完全に一致しないものは C。
//   - シェルは今回 A にしない（先頭部分の一致だけで A にしない。間接的なコード実行を安全と仮定しない）。
//   - ワークスペース外の読み取りも、明示的に許可された範囲（設定の allow_roots）と専用テストファイルだけを A にする。
//   - 「同一性」（identity: 入力全体の fingerprint）と「安全性」（実行対象の状態: シンボリックリンク、種類、許可範囲）は別に確認する。
//   - 中継へ送ってよいのは claim（A / B の表示用の対象だけ）と notice（C も含むメタデータ）だけ。tool_input 全体は送らない。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---- 理由コード（ログ・通知に使う。値は含めない）----
const R = {
  notObject: 'input_not_object',
  badEvent: 'unexpected_event',
  unknownTool: 'unknown_tool',
  unmeasuredShape: 'unmeasured_shape',
  capabilityMismatch: 'capability_mismatch',
  inputShape: 'tool_input_shape_mismatch',
  permissionShape: 'permission_shape_mismatch',
  permissionInconsistent: 'permission_inconsistent',
  notDisplayable: 'not_displayable',
  tooLong: 'too_long',
  secretLike: 'secret_like',
  secretPath: 'secret_path',
  protectedPath: 'protected_path',
  pathNotAbsolute: 'path_not_absolute',
  pathNotNormalized: 'path_not_normalized',
  symlink: 'symlink_or_noncanonical', // realpath と一致しない（シンボリックリンク、大文字小文字の違いなど）
  notRegularFile: 'not_regular_file',
  missing: 'target_missing',
  notAllowlisted: 'not_allowlisted',
  shellNeverA: 'shell_not_remote_allowable',
  writeNeverA: 'write_not_remote_allowable',
  multiline: 'multiline',
  builtinTarget: 'builtin_test_target',
  allowRoot: 'explicit_allow_root',
};

// ---- 実測した入力の形（Phase 1 の probe ログ。値ではなくキー名から）----
// measured: 'full' = tool_input と permission の両方を実測済み。'input' = tool_input のキーのみ実測済み。
const SHAPES = {
  read_file: { capability: 'fs_read', kind: 'read', inputKeys: ['limit', 'offset', 'path'], measured: 'full' },
  execute_bash: { capability: 'shell', kind: 'shell', inputKeys: ['command', 'description', 'run_in_background'], measured: 'input' },
  str_replace: { capability: 'fs_write', kind: 'write', inputKeys: ['newStr', 'oldStr', 'path', 'replace_all'], measured: 'input' },
};
// 形が未実測の既知ツール（C として種類だけ通知する）。M2〜M5 の実測後に SHAPES へ移す。
const KNOWN_UNMEASURED = { list_directory: 'list', web_fetch: 'fetch', remote_web_search: 'search', fs_write: 'write', run_command: 'shell' };
const CAPABILITY_KIND = { fs_read: 'read', fs_write: 'write', shell: 'shell', web_fetch: 'fetch', web_search: 'search', mcp: 'mcp', subagent: 'subagent', skill: 'skill', power: 'power' };

// ---- 表示・秘密情報・保護パス ----
const MAX_OPERAND = 100; // G2 の 3 行（約 36 幅 × 3）に全文を収める上限
const PRINTABLE = /^[\x20-\x7e]*$/;
const SECRET_PATTERNS = [
  /\bAKIA[0-9A-Z]{16}\b/, /\bASIA[0-9A-Z]{16}\b/, // AWS アクセスキー
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub
  /\bsk-[A-Za-z0-9_-]{16,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // API キー、Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /(pass(word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)\s*[=:]\s*\S+/i,
  /\b(AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|NPM_TOKEN|OPENAI_API_KEY)\b/,
  /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/i, // 64 桁の 16 進（このプロジェクトのトークン形式を含む）
];
// 長い base64 風の文字列。英大文字・小文字・数字が混在するものだけを秘密情報らしいとみなす（すべての出現を確認する）。
const LONG_TOKEN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
function looksSecret(s) {
  if (typeof s !== 'string') return false;
  if (SECRET_PATTERNS.some((re) => re.test(s))) return true;
  for (const m of s.matchAll(LONG_TOKEN)) {
    const t = m[0];
    if (/[a-z]/.test(t) && /[A-Z]/.test(t) && /[0-9]/.test(t)) return true;
  }
  return false;
}
const SECRET_BASENAME = [
  /^\.env(\..*)?$/, /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i, /\.keystore$/i, /\.kdbx$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/, /^\.netrc$/, /^\.npmrc$/, /^\.pypirc$/, /^\.git-credentials$/,
  /^credentials(\.json)?$/, /^secrets?(\..*)?$/i,
];
const PROTECTED_SEGMENTS = new Set(['.git', '.vscode', '.kiro', '.ssh', '.aws', '.gnupg', '.kube']);
// ホーム相対の保護領域（設定ファイルの置き場所を含む）
const HOME_PROTECTED = ['.config/kiro-control-tower', '.config/agent-control-tower', '.agent-control-tower', '.docker', 'Library/Keychains'];
function pathFlags(p, home) {
  const segs = p.split(path.sep).filter(Boolean);
  const base = segs[segs.length - 1] || '';
  const secret = SECRET_BASENAME.some((re) => re.test(base));
  let prot = segs.some((s) => PROTECTED_SEGMENTS.has(s)) || /\.code-workspace$/.test(base);
  // ホームの実パスと、表示形（~/...）の両方で確認する（中継側は表示形しか受け取らない）
  for (const root of [home, '~']) {
    if (!root) continue;
    for (const h of HOME_PROTECTED) {
      const hp = path.join(root, h);
      if (p === hp || p.startsWith(hp + path.sep)) prot = true;
    }
  }
  return { secret, protected: prot };
}
// G2 に表示する形（ホーム配下は ~ に置き換える）。表示できるかの判定は、この形に対して行う。
function displayForm(p, home) {
  return typeof p === 'string' && home && p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p;
}
function displayCheck(s) {
  if (typeof s !== 'string' || s.length === 0) return R.notDisplayable;
  if (/[\r\n]/.test(s)) return R.multiline;
  if (!PRINTABLE.test(s)) return R.notDisplayable; // 制御文字・双方向文字・G2 のフォントにない文字
  if (s.length > MAX_OPERAND) return R.tooLong;
  return null;
}

// ---- 同一性: 入力全体の正規化 JSON の SHA-256（中継へは送らない内容も含むが、送るのはハッシュのみ）----
function canonical(v) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return 'null'; // JSON 由来の入力には現れない
}
function identityOf(input) {
  const o = input && typeof input === 'object' ? input : {};
  const body = canonical({
    hook_event_name: o.hook_event_name ?? null,
    cwd: o.cwd ?? null,
    session_id: o.session_id ?? null,
    tool_name: o.tool_name ?? null,
    tool_input: o.tool_input ?? null,
    permission: o.permission ?? null,
  });
  return crypto.createHash('sha256').update(body).digest('hex');
}

// ---- 安全性: 実行対象の状態（判定時点。適用直前にもう一度確認する）----
// 戻り値: { ok, reason, kind: 'file'|'dir'|null }
function targetState(p, fsImpl = fs) {
  try {
    const st = fsImpl.lstatSync(p);
    const real = fsImpl.realpathSync.native ? fsImpl.realpathSync.native(p) : fsImpl.realpathSync(p);
    if (real !== p) return { ok: false, reason: R.symlink, kind: null }; // 途中の要素を含め、シンボリックリンクを経由しない
    if (st.isSymbolicLink()) return { ok: false, reason: R.symlink, kind: null };
    if (st.isFile()) return { ok: true, reason: null, kind: 'file' };
    if (st.isDirectory()) return { ok: true, reason: null, kind: 'dir' };
    return { ok: false, reason: R.notRegularFile, kind: null };
  } catch {
    return { ok: false, reason: R.missing, kind: null };
  }
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameKeys = (o, keys) => isObj(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',');
const safeName = (s) => (typeof s === 'string' && /^[A-Za-z0-9_.@/:-]{1,64}$/.test(s) ? s : 'unknown');

// permission の形と、tool_input との整合（resource / command / paths は tool_input と一致すること）
function checkPermission(perm, shape, ti) {
  if (!isObj(perm)) return R.permissionShape;
  const allowed = new Set(['capability', 'resource', 'command', 'paths']);
  for (const k of Object.keys(perm)) if (!allowed.has(k)) return R.permissionShape;
  if (perm.capability !== shape.capability) return R.capabilityMismatch;
  if (shape.kind === 'read' || shape.kind === 'write') {
    if ('command' in perm) return R.permissionShape;
    if ('resource' in perm && perm.resource !== ti.path) return R.permissionInconsistent;
    if ('paths' in perm && !(Array.isArray(perm.paths) && perm.paths.length === 1 && perm.paths[0] === ti.path)) return R.permissionInconsistent;
    if (shape.measured === 'full' && !('resource' in perm) && !('paths' in perm)) return R.permissionShape;
  }
  if (shape.kind === 'shell') {
    if ('resource' in perm || 'paths' in perm) return R.permissionShape; // 未実測の組み合わせは受け付けない（M1）
    if ('command' in perm && perm.command !== ti.command) return R.permissionInconsistent;
  }
  return null;
}

// 判定の結果を作る
function result(tier, kind, reasons, input, extra = {}) {
  const o = isObj(input) ? input : {};
  const perm = isObj(o.permission) ? o.permission : {};
  return {
    tier,
    kind,
    reasons,
    identity: identityOf(input),
    // claim: A / B のときだけ。中継へ送ってよい表示用の対象（秘密情報・保護パスの確認済み）。
    claim: tier === 'C' ? null : { kind, operand: extra.operand, ...(extra.claimExtra || {}) },
    // notice: C を含むすべてで送ってよいメタデータ（値を含まない）。
    notice: { kind, tool: safeName(o.tool_name), capability: safeName(perm.capability), reasons },
  };
}

// 読み取り（read_file）の A 判定。builtinTarget（専用テストファイル）または allow_roots の内側だけ。
function readRule(p, ctx, kindWanted) {
  const flags = pathFlags(p, ctx.home);
  if (flags.secret) return { tier: 'C', reasons: [R.secretPath] };
  if (flags.protected) return { tier: 'C', reasons: [R.protectedPath] };
  const disp = displayCheck(displayForm(p, ctx.home));
  if (disp) return { tier: 'C', reasons: [disp] };
  if (!path.isAbsolute(p)) return { tier: 'B', reasons: [R.pathNotAbsolute] };
  if (path.normalize(p) !== p || (p.length > 1 && p.endsWith(path.sep))) return { tier: 'B', reasons: [R.pathNotNormalized] };
  const allowedBuiltin = ctx.builtinTarget && p === ctx.builtinTarget;
  const root = (ctx.allowRoots || []).find((r) => p.startsWith(r + path.sep));
  if (!allowedBuiltin && !root) return { tier: 'B', reasons: [R.notAllowlisted] };
  const st = targetState(p, ctx.fs);
  if (!st.ok) return { tier: 'B', reasons: [st.reason] };
  if (st.kind !== kindWanted) return { tier: 'B', reasons: [R.notRegularFile] };
  return { tier: 'A', reasons: [allowedBuiltin ? R.builtinTarget : R.allowRoot] };
}

// 分類本体。ctx: { home, builtinTarget, allowRoots: [realpath 済みの絶対パス], fs? }
function classify(input, ctx = {}) {
  if (!isObj(input)) return result('C', 'unknown', [R.notObject], input);
  if (input.hook_event_name !== 'PermissionRequest' && input.hook_event_name !== 'permissionRequest') {
    return result('C', 'unknown', [R.badEvent], input);
  }
  const tool = input.tool_name;
  const shape = Object.prototype.hasOwnProperty.call(SHAPES, tool) ? SHAPES[tool] : null;
  if (!shape) {
    const perm = isObj(input.permission) ? input.permission : {};
    const kind = KNOWN_UNMEASURED[tool] || CAPABILITY_KIND[perm.capability] || 'unknown';
    return result('C', kind, [KNOWN_UNMEASURED[tool] ? R.unmeasuredShape : R.unknownTool], input);
  }
  const ti = input.tool_input;
  if (!sameKeys(ti, shape.inputKeys)) return result('C', shape.kind, [R.inputShape], input);
  const permErr = checkPermission(input.permission, shape, ti);
  if (permErr) return result('C', shape.kind, [permErr], input);

  if (shape.kind === 'read') {
    if (typeof ti.path !== 'string') return result('C', 'read', [R.inputShape], input);
    for (const k of ['limit', 'offset']) {
      if (!(ti[k] === null || (Number.isInteger(ti[k]) && ti[k] >= 0))) return result('C', 'read', [R.inputShape], input);
    }
    const r = readRule(ti.path, ctx, 'file');
    if (r.tier === 'C') return result('C', 'read', r.reasons, input);
    return result(r.tier, 'read', r.reasons, input, { operand: ti.path, claimExtra: { display: displayForm(ti.path, ctx.home) } });
  }
  if (shape.kind === 'shell') {
    if (typeof ti.command !== 'string' || typeof ti.run_in_background !== 'boolean') return result('C', 'shell', [R.inputShape], input);
    // description はエージェントが書いた説明（信用しない）。表示にも送信にも使わない。
    if (looksSecret(ti.command)) return result('C', 'shell', [R.secretLike], input);
    const disp = displayCheck(ti.command);
    if (disp) return result('C', 'shell', [disp], input);
    return result('B', 'shell', [R.shellNeverA], input, { operand: ti.command, claimExtra: { background: ti.run_in_background } });
  }
  if (shape.kind === 'write') {
    if (typeof ti.path !== 'string' || typeof ti.oldStr !== 'string' || typeof ti.newStr !== 'string' || typeof ti.replace_all !== 'boolean') {
      return result('C', 'write', [R.inputShape], input);
    }
    const flags = pathFlags(ti.path, ctx.home);
    if (flags.secret) return result('C', 'write', [R.secretPath], input);
    if (flags.protected) return result('C', 'write', [R.protectedPath], input);
    const disp = displayCheck(displayForm(ti.path, ctx.home));
    if (disp) return result('C', 'write', [disp], input);
    // 書き込む内容は送らない。変更量（文字数）だけ。
    return result('B', 'write', [R.writeNeverA], input, {
      operand: ti.path,
      claimExtra: { display: displayForm(ti.path, ctx.home), old_chars: ti.oldStr.length, new_chars: ti.newStr.length, replace_all: ti.replace_all },
    });
  }
  return result('C', 'unknown', [R.unknownTool], input);
}

// ---- 中継（サーバー）側の再検証 ----
// サーバーは tool_input 全体を受け取らないため、入力の形の検証は Hook に任せ、受け取った claim（表示用の対象）について
// 同じ規則を独立に再適用する。結果は申告より上がらない（A → B、B → C への格下げのみ）。読み取りの A は、サーバー側でも
// 同じ設定とファイルシステムで、許可範囲とシンボリックリンクを確認し直す。
const ORDER = { A: 0, B: 1, C: 2 };
function reverifyClaim(claimedTier, claim, ctx = {}) {
  const worst = (a, b) => (ORDER[a] >= ORDER[b] ? a : b);
  if (!(claimedTier in ORDER) || claimedTier === 'C') return { tier: 'C', reasons: ['claim_not_eligible'] };
  if (!isObj(claim) || typeof claim.operand !== 'string') return { tier: 'C', reasons: ['claim_malformed'] };
  if (claim.kind === 'read') {
    const r = readRule(claim.operand, ctx, 'file');
    return { tier: worst(claimedTier, r.tier), reasons: r.reasons };
  }
  if (claim.kind === 'shell') {
    if (looksSecret(claim.operand)) return { tier: 'C', reasons: [R.secretLike] };
    const d = displayCheck(claim.operand);
    if (d) return { tier: 'C', reasons: [d] };
    return { tier: 'B', reasons: [R.shellNeverA] }; // A の申告でも B に下げる
  }
  if (claim.kind === 'write') {
    const flags = pathFlags(claim.operand, ctx.home);
    if (flags.secret || flags.protected) return { tier: 'C', reasons: [flags.secret ? R.secretPath : R.protectedPath] };
    const d = displayCheck(displayForm(claim.operand, ctx.home));
    if (d) return { tier: 'C', reasons: [d] };
    return { tier: 'B', reasons: [R.writeNeverA] };
  }
  return { tier: 'C', reasons: ['claim_unknown_kind'] };
}

// ---- クラウド中継側の再検証 ----
// クラウドは PC のファイルシステムも絶対パスも持たない。claim には表示形（display: ~/... など）だけが入る。
// 表示形に同じ規則（秘密情報・保護パス・表示可否）を適用し、申告より上げない。読み取りの許可範囲・リンク・種類の確認は
// PC 側の Hook が Allow を出す直前に行う（同一性 identity とは別に、安全性として確認する）。
function reverifyClaimRemote(claimedTier, claim) {
  if (!(claimedTier in ORDER) || claimedTier === 'C') return { tier: 'C', reasons: ['claim_not_eligible'] };
  if (!isObj(claim) || typeof claim.display !== 'string' || !['read', 'shell', 'write', 'test'].includes(claim.kind)) {
    return { tier: 'C', reasons: ['claim_malformed'] };
  }
  const d = displayCheck(claim.display);
  if (d) return { tier: 'C', reasons: [d] };
  if (looksSecret(claim.display)) return { tier: 'C', reasons: [R.secretLike] };
  if (claim.kind === 'read' || claim.kind === 'write') {
    const flags = pathFlags(claim.display, null);
    if (flags.secret || flags.protected) return { tier: 'C', reasons: [flags.secret ? R.secretPath : R.protectedPath] };
    if (claim.kind === 'write') return { tier: 'B', reasons: [R.writeNeverA] };
    return { tier: claimedTier, reasons: [] }; // A のまま（PC 側で安全性を確認済み・適用直前に再確認）
  }
  if (claim.kind === 'shell') return { tier: 'B', reasons: [R.shellNeverA] };
  return { tier: claimedTier, reasons: [] }; // test（セットアップの接続試験。Hook は消費しない）
}
module.exports = {
  reverifyClaimRemote,
  classify, reverifyClaim, identityOf, canonical, targetState, looksSecret, displayCheck, displayForm, pathFlags,
  REASONS: R, SHAPES, MAX_OPERAND,
};
