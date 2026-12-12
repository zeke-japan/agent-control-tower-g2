import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const STORAGE_FILE = path.join(root, 'src', 'storage.js');
const generated = ['app.cloud.json', 'public/widget/manifest.json', 'public/widget/layout.json'].map((f) => path.join(root, f)).filter((f) => fs.existsSync(f));
test('ソースに認証情報・固定のホスト名・ブラウザのストレージ・Cookie が無い。ブリッジのストレージは storage.js だけ', () => {
  for (const f of walk(path.join(root, 'src')).concat([path.join(root, 'index.html'), path.join(root, 'app.json')], walk(path.join(root, 'scripts')), generated)) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/, f);
    assert.doesNotMatch(text, /ts\.net|47615|adminToken|hookToken|relay-hook-token/, f);
    if (!/[\\/]public[\\/]widget[\\/]/.test(f) && !/[\\/]scripts[\\/]/.test(f)) {
      // Widget のマニフェスト（source.localStorage）とビルドスクリプトは、アプリの実行コードではない。
      assert.doesNotMatch(text, /sessionStorage|document\.cookie|\blocalStorage\b/, f);
    }
    if (f !== STORAGE_FILE && f.startsWith(path.join(root, 'src'))) {
      assert.doesNotMatch(text, /setLocalStorage|getLocalStorage/, `${f}: ブリッジのストレージは src/storage.js だけ`);
    }
  }
  assert.match(fs.readFileSync(STORAGE_FILE, 'utf8'), /setLocalStorage/);
});
test('ソースに fetch の直接呼び出しは client.js だけ（デモ・状態機械は通信しない）', () => {
  for (const f of walk(path.join(root, 'src'))) {
    const text = fs.readFileSync(f, 'utf8');
    if (path.basename(f) === 'client.js') continue;
    assert.doesNotMatch(text.replace(/\/\/.*$/gm, ''), /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/, f);
  }
});
test('ビルド成果物（存在する場合）に 64 桁の 16 進文字列・Bearer の固定値が無い', { skip: !fs.existsSync(path.join(root, 'dist')) }, () => {
  const dist = path.join(root, 'dist');
  for (const f of walk(dist, []).concat(walk(path.join(dist, 'assets'), []))) {
    if (!/\.(js|html|css)$/.test(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/, f);
    assert.doesNotMatch(text, /Bearer [0-9a-f]/, f);
    assert.doesNotMatch(text, /ts\.net/, f);
    assert.doesNotMatch(text, /actg2_[A-Za-z0-9]|actpc_[A-Za-z0-9]|actwk_[A-Za-z0-9]/, `${f}: トークンの実値`);
  }
});
test('検証用フラグ（index のみの別ビルド）が残っていない: ビルドは 1 種類', () => {
  const files = walk(path.join(root, 'src')).concat([path.join(root, 'vite.config.js')]);
  const dist = path.join(root, 'dist');
  if (fs.existsSync(dist)) files.push(...walk(path.join(dist, 'assets'), []), path.join(dist, 'index.html'));
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /KCT_INDEX_ONLY|KCT_G2_INDEX_ONLY|requireItemName/, f);
  }
});
