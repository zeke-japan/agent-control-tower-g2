'use strict';
// 分類設定の読み込みのテスト（一時ディレクトリのみ）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPolicyConfig, defaultPolicyFile } = require('../config');

function env() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kct-pcfg-')));
  const home = path.join(base, 'home');
  const ws = path.join(base, 'workspace');
  const roots = path.join(base, 'refdocs');
  fs.mkdirSync(path.join(home, '.config', 'agent-control-tower'), { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(roots, { recursive: true });
  const file = defaultPolicyFile(home);
  const write = (obj, mode = 0o600, f = file) => {
    fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
    fs.chmodSync(f, mode);
  };
  return { base, home, ws, roots, file, write, load: (over = {}) => loadPolicyConfig({ home, workspaceRoots: [ws], ...over }) };
}
test('既定の置き場所は ~/.config/agent-control-tower/policy.json。無ければ許可範囲は空（ok）', () => {
  const e = env();
  assert.equal(e.file, path.join(e.home, '.config', 'agent-control-tower', 'policy.json'));
  assert.deepEqual(e.load(), { ok: true, allowRoots: [], errors: ['config_absent'] });
});
test('正しい設定: allow_roots を返す', () => {
  const e = env();
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } });
  assert.deepEqual(e.load(), { ok: true, allowRoots: [e.roots], errors: [] });
  e.write({ version: 1 });
  assert.deepEqual(e.load().allowRoots, []);
});
test('ファイルの条件: シンボリックリンク・権限・所有者・大きさ・ワークスペース内は設定全体を無効にする', () => {
  const e = env();
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } }, 0o620);
  assert.deepEqual(e.load(), { ok: false, allowRoots: [], errors: ['config_group_or_world_writable'] });
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } }, 0o602);
  assert.equal(e.load().errors[0], 'config_group_or_world_writable');
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } });
  assert.equal(e.load({ uid: 99999 }).errors[0], 'config_not_owned_by_user');
  const real = path.join(e.base, 'real.json');
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } }, 0o600, real);
  fs.rmSync(e.file);
  fs.symlinkSync(real, e.file);
  assert.equal(e.load().errors[0], 'config_is_symlink');
  fs.rmSync(e.file);
  e.write('x'.repeat(70 * 1024));
  assert.equal(e.load().errors[0], 'config_too_large');
  const inWs = path.join(e.ws, 'policy.json');
  e.write({ version: 1, fs_read: { allow_roots: [e.roots] } }, 0o600, inWs);
  assert.equal(e.load({ file: inWs }).errors[0], 'config_inside_workspace');
  assert.equal(e.load({ file: 'relative.json' }).errors[0], 'config_path_not_absolute');
});
test('内容の条件: 不正な JSON・未知のキー・シェルの規則・版・型は設定全体を無効にする', () => {
  const e = env();
  const cases = [
    ['{bad', 'config_bad_json'],
    [[], 'config_not_object'],
    [{ version: 1, extra: 1 }, 'config_unknown_key'],
    [{ version: 1, shell: { allow: ['npm test'] } }, 'shell_rules_unsupported'],
    [{ version: 2 }, 'config_bad_version'],
    [{ version: 1, fs_read: [] }, 'fs_read_not_object'],
    [{ version: 1, fs_read: { allow_roots: [], deny: [] } }, 'fs_read_unknown_key'],
    [{ version: 1, fs_read: { allow_roots: 'x' } }, 'allow_roots_bad'],
    [{ version: 1, fs_read: { allow_roots: Array(17).fill('/x') } }, 'allow_roots_bad'],
  ];
  for (const [obj, err] of cases) {
    e.write(obj);
    const r = e.load();
    assert.equal(r.ok, false, err);
    assert.deepEqual(r.allowRoots, []);
    assert.equal(r.errors[0], err);
  }
});
test('allow_roots の条件: 広すぎる・保護領域・ワークスペースと重なる・リンク・非正規化・存在しない', () => {
  const e = env();
  fs.mkdirSync(path.join(e.home, '.ssh'), { recursive: true });
  fs.symlinkSync(e.roots, path.join(e.base, 'rootlink'));
  const cases = [
    ['/', 'allow_root_too_broad'],
    [e.home, 'allow_root_too_broad'],
    [e.base, 'allow_root_too_broad'], // ホームを含む
    [path.join(e.home, '.ssh'), 'allow_root_protected_or_secret'],
    [e.ws, 'allow_root_overlaps_workspace'],
    [path.join(e.ws, 'docs'), 'allow_root_overlaps_workspace'],
    [path.join(e.home, '.config'), 'allow_root_contains_config'],
    [path.join(e.base, 'rootlink'), 'allow_root_not_directory'],
    [`${e.roots}/`, 'allow_root_not_normalized_absolute'],
    [`${e.roots}/../refdocs`, 'allow_root_not_normalized_absolute'],
    ['relative', 'allow_root_not_normalized_absolute'],
    [path.join(e.base, 'missing'), 'allow_root_missing'],
  ];
  for (const [root, err] of cases) {
    e.write({ version: 1, fs_read: { allow_roots: [e.roots, root] } });
    const r = e.load();
    assert.equal(r.ok, false, root);
    assert.deepEqual(r.allowRoots, [], '1 つでも不正なら全体を無効（正しい root も返さない）');
    assert.equal(r.errors[0], err, root);
  }
});
