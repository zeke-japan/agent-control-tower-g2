'use strict';
// Phase 4: 利用者の分類設定（明示的な許可範囲）の読み込み。外部ライブラリなし。
//
// 置き場所: ワークスペースの外（既定 ~/.config/agent-control-tower/policy.json。CLI の Hook は常にこのパスを渡す）。
// 安全側に倒す（fail closed）: 次のいずれかに当たると設定全体を無効にし、許可範囲を空にする。
//   - ワークスペース（このリポジトリ、または Hook 入力の cwd）の内側にある
//   - シンボリックリンク、通常ファイルでない、他人の所有、グループ・他者が書き込める、64 KB を超える
//   - JSON として不正、未知のキー、型の不一致、条件を満たさない許可範囲
// 形式（version 1）:
//   { "version": 1, "fs_read": { "allow_roots": ["/Users/me/reference-docs"] } }
// シェルの許可規則は今回はサポートしない（書いた場合は設定全体を無効にする）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathFlags } = require('./policy');

const MAX_BYTES = 64 * 1024;
const MAX_ROOTS = 16;
function defaultPolicyFile(home = os.homedir()) {
  return path.join(home, '.config', 'agent-control-tower', 'policy.json');
}
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

// 戻り値: { ok, allowRoots: string[], errors: string[] }。ok が false のときも allowRoots は空（安全側）。
function loadPolicyConfig({ file, home = os.homedir(), workspaceRoots = [], fsImpl = fs, uid = process.getuid ? process.getuid() : null } = {}) {
  const fail = (...errors) => ({ ok: false, allowRoots: [], errors });
  const f = file || defaultPolicyFile(home);
  if (!path.isAbsolute(f)) return fail('config_path_not_absolute');
  let realF;
  try {
    const st = fsImpl.lstatSync(f);
    if (st.isSymbolicLink()) return fail('config_is_symlink');
    if (!st.isFile()) return fail('config_not_regular_file');
    if (st.size > MAX_BYTES) return fail('config_too_large');
    if (uid !== null && st.uid !== uid) return fail('config_not_owned_by_user');
    if ((st.mode & 0o022) !== 0) return fail('config_group_or_world_writable');
    realF = fsImpl.realpathSync(f);
  } catch (e) {
    return e && e.code === 'ENOENT' ? { ok: true, allowRoots: [], errors: ['config_absent'] } : fail('config_unreadable');
  }
  for (const w of workspaceRoots) {
    if (typeof w !== 'string' || !path.isAbsolute(w)) continue;
    let rw = w;
    try {
      rw = fsImpl.realpathSync(w);
    } catch {
      /* 存在しないワークスペースはそのまま比較 */
    }
    if (inside(realF, rw) || inside(f, w)) return fail('config_inside_workspace');
  }
  let cfg;
  try {
    cfg = JSON.parse(fsImpl.readFileSync(f, 'utf8'));
  } catch {
    return fail('config_bad_json');
  }
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) return fail('config_not_object');
  for (const k of Object.keys(cfg)) {
    if (k === 'shell') return fail('shell_rules_unsupported');
    if (k !== 'version' && k !== 'fs_read') return fail('config_unknown_key');
  }
  if (cfg.version !== 1) return fail('config_bad_version');
  if (cfg.fs_read === undefined) return { ok: true, allowRoots: [], errors: [] };
  const fr = cfg.fs_read;
  if (fr === null || typeof fr !== 'object' || Array.isArray(fr)) return fail('fs_read_not_object');
  for (const k of Object.keys(fr)) if (k !== 'allow_roots') return fail('fs_read_unknown_key');
  const roots = fr.allow_roots ?? [];
  if (!Array.isArray(roots) || roots.length > MAX_ROOTS) return fail('allow_roots_bad');
  const out = [];
  for (const r of roots) {
    if (typeof r !== 'string' || !path.isAbsolute(r) || path.normalize(r) !== r || (r.length > 1 && r.endsWith(path.sep))) return fail('allow_root_not_normalized_absolute');
    if (r === path.parse(r).root || r === home || inside(home, r)) return fail('allow_root_too_broad'); // ルート、ホーム、ホームを含む範囲は不可
    const flags = pathFlags(r, home);
    if (flags.secret || flags.protected) return fail('allow_root_protected_or_secret');
    for (const w of workspaceRoots) if (typeof w === 'string' && path.isAbsolute(w) && (inside(w, r) || inside(r, w))) return fail('allow_root_overlaps_workspace');
    if (inside(path.dirname(f), r) || inside(r, path.dirname(f))) return fail('allow_root_contains_config');
    try {
      const st = fsImpl.lstatSync(r);
      if (!st.isDirectory() || st.isSymbolicLink()) return fail('allow_root_not_directory');
      if (fsImpl.realpathSync(r) !== r) return fail('allow_root_not_canonical');
    } catch {
      return fail('allow_root_missing');
    }
    out.push(r);
  }
  return { ok: true, allowRoots: out, errors: [] };
}
module.exports = { loadPolicyConfig, defaultPolicyFile };
