'use strict';
// 分類モジュールのテスト。一時ディレクトリのみを使う（実際の ~/ や Kiro には触れない）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify, reverifyClaim, identityOf, looksSecret, displayCheck, pathFlags, targetState, REASONS: R } = require('../policy');

function env() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kct-policy-')));
  const home = path.join(base, 'home');
  const sandbox = path.join(home, 'kiro-control-tower-sandbox');
  const allowed = path.join(home, 'refdocs'); // 参照用の資料フォルダ（ホーム配下。表示は ~/refdocs/...）
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(path.join(allowed, 'sub'), { recursive: true });
  const target = path.join(sandbox, 'probe-target.txt');
  fs.writeFileSync(target, 'x');
  fs.writeFileSync(path.join(allowed, 'sub', 'a.md'), 'x');
  fs.writeFileSync(path.join(home, 'outside.txt'), 'x');
  return { base, home, target, allowed, ctx: { home, builtinTarget: target, allowRoots: [allowed] } };
}
// 実測形の入力
const readInput = (p, over = {}) => ({
  hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 's1', tool_name: 'read_file',
  tool_input: { path: p, limit: null, offset: null }, permission: { capability: 'fs_read', resource: p }, ...over,
});
const shellInput = (command, over = {}) => ({
  hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 's1', tool_name: 'execute_bash',
  tool_input: { command, description: 'agent text', run_in_background: false }, permission: { capability: 'shell' }, ...over,
});
const writeInput = (p, over = {}) => ({
  hook_event_name: 'PermissionRequest', cwd: '/work', session_id: 's1', tool_name: 'str_replace',
  tool_input: { path: p, oldStr: 'SECRET-OLD', newStr: 'SECRET-NEW', replace_all: false }, permission: { capability: 'fs_write', resource: p }, ...over,
});

// ---- A: 専用テストファイルと明示的な許可範囲だけ ----
test('A: 専用テストファイルの read_file（実測形・従来形の permission）', () => {
  const e = env();
  const c = classify(readInput(e.target), e.ctx);
  assert.equal(c.tier, 'A');
  assert.deepEqual(c.reasons, [R.builtinTarget]);
  assert.deepEqual(c.claim, { kind: 'read', operand: e.target, display: '~/kiro-control-tower-sandbox/probe-target.txt' });
  const legacy = readInput(e.target, { permission: { capability: 'fs_read', paths: [e.target] } });
  assert.equal(classify(legacy, e.ctx).tier, 'A');
});
test('A: 設定の allow_roots の内側の通常ファイルだけ。外側・root 自体・未設定は B', () => {
  const e = env();
  const inside = path.join(e.allowed, 'sub', 'a.md');
  assert.equal(classify(readInput(inside), e.ctx).tier, 'A');
  assert.deepEqual(classify(readInput(inside), e.ctx).reasons, [R.allowRoot]);
  const out = path.join(e.home, 'outside.txt');
  assert.deepEqual([classify(readInput(out), e.ctx).tier, classify(readInput(out), e.ctx).reasons], ['B', [R.notAllowlisted]]);
  assert.equal(classify(readInput(e.allowed), e.ctx).tier, 'B', '許可範囲のディレクトリ自体は read_file の対象外');
  assert.equal(classify(readInput(inside), { ...e.ctx, allowRoots: [] }).tier, 'B', '設定がなければ A にならない');
  assert.equal(classify(readInput(e.target), { home: e.home }).tier, 'B', '専用テストファイルも ctx で明示しなければ A にならない');
  // 前方一致の罠: /refdocs-evil は /refdocs の内側ではない
  fs.mkdirSync(e.allowed + '-evil');
  fs.writeFileSync(path.join(e.allowed + '-evil', 'x.md'), 'x');
  assert.equal(classify(readInput(path.join(e.allowed + '-evil', 'x.md')), e.ctx).tier, 'B');
});
test('A にしない: シンボリックリンク（ファイル・途中のディレクトリ）、存在しない、ディレクトリ、非正規化パス', () => {
  const e = env();
  const link = path.join(e.allowed, 'link.md');
  fs.symlinkSync(path.join(e.home, 'outside.txt'), link);
  assert.deepEqual(classify(readInput(link), e.ctx).reasons, [R.symlink]);
  fs.symlinkSync(e.home, path.join(e.allowed, 'dirlink'));
  assert.deepEqual(classify(readInput(path.join(e.allowed, 'dirlink', 'outside.txt')), e.ctx).reasons, [R.symlink], '途中のディレクトリがリンク');
  assert.deepEqual(classify(readInput(path.join(e.allowed, 'none.md')), e.ctx).reasons, [R.missing]);
  assert.deepEqual(classify(readInput(path.join(e.allowed, 'sub')), e.ctx).reasons, [R.notRegularFile]);
  for (const p of [`${e.allowed}/sub/../sub/a.md`, `${e.allowed}//sub/a.md`, `${e.allowed}/./sub/a.md`]) {
    assert.deepEqual(classify(readInput(p), e.ctx).reasons, [R.pathNotNormalized], p);
  }
  assert.deepEqual(classify(readInput('sub/a.md'), e.ctx).reasons, [R.pathNotAbsolute]);
  assert.equal(classify(readInput('~/kiro-control-tower-sandbox/probe-target.txt'), e.ctx).tier, 'B');
});
test('C: 秘密情報らしいパス・保護パスは、許可範囲の内側でも C（パスを中継に送らない）', () => {
  const e = env();
  for (const name of ['.env', '.env.local', 'server.pem', 'tls.key', 'id_rsa', 'id_ed25519.pub', '.npmrc', 'credentials', 'secrets.yaml']) {
    const p = path.join(e.allowed, name);
    fs.writeFileSync(p, 'x');
    const c = classify(readInput(p), e.ctx);
    assert.equal(c.tier, 'C', name);
    assert.deepEqual(c.reasons, [R.secretPath]);
    assert.equal(c.claim, null);
    assert.ok(!JSON.stringify(c.notice).includes(name), '通知に値を含めない');
  }
  for (const seg of ['.git', '.vscode', '.kiro', '.ssh', '.aws']) {
    fs.mkdirSync(path.join(e.allowed, seg), { recursive: true });
    const p = path.join(e.allowed, seg, 'config');
    fs.writeFileSync(p, 'x');
    assert.deepEqual(classify(readInput(p), e.ctx).reasons, [R.protectedPath], seg);
  }
  const cfgFile = path.join(e.home, '.config', 'agent-control-tower', 'policy.json');
  assert.deepEqual(classify(readInput(cfgFile), e.ctx).reasons, [R.protectedPath], '分類設定ファイル自体');
  assert.equal(pathFlags('/x/a.code-workspace', e.home).protected, true);
});
test('表示の長さは G2 に表示する形（~ に置き換えた形）で判定する', () => {
  const e = env();
  const deep = path.join(e.allowed, 'd'.repeat(40), 'e'.repeat(40));
  fs.mkdirSync(deep, { recursive: true });
  const f = path.join(deep, 'a.md');
  fs.writeFileSync(f, 'x');
  const shown = '~' + f.slice(e.home.length);
  assert.equal(classify(readInput(f), e.ctx).tier, shown.length <= 100 ? 'A' : 'C', shown);
  const f2 = path.join(e.allowed, 'x'.repeat(95) + '.md');
  fs.writeFileSync(f2, 'x');
  assert.deepEqual(classify(readInput(f2), e.ctx).reasons, [R.tooLong], '~ の形でも 100 文字を超える');
});
test('C: 表示できないパス（制御文字・非 ASCII・双方向文字・長すぎる）', () => {
  const e = env();
  for (const p of [`${e.allowed}/a\u202eb.md`, `${e.allowed}/日本語.md`, `${e.allowed}/a\tb.md`, `${e.allowed}/${'x'.repeat(120)}.md`, `${e.allowed}/a\nb`]) {
    assert.equal(classify(readInput(p), e.ctx).tier, 'C', JSON.stringify(p));
  }
});
// ---- シェル: 今回は A にしない ----
test('シェル: 先頭部分が何であっても A にならない（B または C）', () => {
  const e = env();
  for (const cmd of ['npm test', 'node --test', 'git status', 'ls', 'cat /etc/hosts', 'pwd']) {
    const c = classify(shellInput(cmd), { ...e.ctx, allowRoots: ['/'] });
    assert.equal(c.tier, 'B', cmd);
    assert.deepEqual(c.reasons, [R.shellNeverA]);
    assert.deepEqual(c.claim, { kind: 'shell', operand: cmd, background: false });
  }
});
test('シェル: 秘密情報らしいもの・表示できないもの・長いもの・複数行は C（コマンドを送らない）', () => {
  const cases = [
    'curl -H "Authorization: Bearer abcdefghijklmnop" https://x', 'export AWS_SECRET_ACCESS_KEY=abc', 'echo AKIAABCDEFGHIJKLMNOP',
    'gh auth login --with-token ghp_abcdefghijklmnopqrstuvwxyz', 'mysql -u root --password=hunter2', 'echo ' + 'a'.repeat(64),
    'echo Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3', 'x'.repeat(101), 'echo a\necho b', 'echo \u202e', 'echo 日本語',
  ];
  for (const cmd of cases) {
    const c = classify(shellInput(cmd), {});
    assert.equal(c.tier, 'C', cmd);
    assert.equal(c.claim, null);
    assert.deepEqual(Object.keys(c.notice).sort(), ['capability', 'kind', 'reasons', 'tool'], '通知は種類・ツール名・理由だけ');
    assert.ok(!JSON.stringify(c.notice).includes(cmd), '通知にコマンドを含めない');
  }
});
test('シェル: description（エージェントの説明）は claim にも notice にも含めない', () => {
  const c = classify(shellInput('npm test', { tool_input: { command: 'npm test', description: 'SAFE-TRUST-ME', run_in_background: false } }), {});
  assert.ok(!JSON.stringify({ claim: c.claim, notice: c.notice }).includes('SAFE-TRUST-ME'));
});
test('シェル: permission との整合（command の不一致・未実測のキー）は C', () => {
  assert.equal(classify(shellInput('npm test', { permission: { capability: 'shell', command: 'npm test' } }), {}).tier, 'B');
  assert.deepEqual(classify(shellInput('npm test', { permission: { capability: 'shell', command: 'rm -rf /' } }), {}).reasons, [R.permissionInconsistent]);
  assert.deepEqual(classify(shellInput('npm test', { permission: { capability: 'shell', resource: '/x' } }), {}).reasons, [R.permissionShape]);
  assert.deepEqual(classify(shellInput('npm test', { permission: { capability: 'fs_read' } }), {}).reasons, [R.capabilityMismatch]);
  assert.deepEqual(classify(shellInput('npm test', { permission: { capability: 'shell', extra: 1 } }), {}).reasons, [R.permissionShape]);
});
// ---- 書き込み: B（内容は送らない）----
test('書き込み: B。内容は送らず、変更量だけ。保護パス・秘密情報らしいパスは C', () => {
  const e = env();
  const c = classify(writeInput('/work/src/a.js'), e.ctx);
  assert.equal(c.tier, 'B');
  assert.deepEqual(c.claim, { kind: 'write', operand: '/work/src/a.js', display: '/work/src/a.js', old_chars: 10, new_chars: 10, replace_all: false });
  assert.ok(!JSON.stringify(c).includes('SECRET-OLD') && !JSON.stringify(c).includes('SECRET-NEW'));
  for (const p of ['/work/.git/config', '/work/.vscode/settings.json', '/work/.kiro/hooks/x.json', '/work/.env', '/work/a.code-workspace']) {
    assert.equal(classify(writeInput(p), e.ctx).tier, 'C', p);
  }
});
// ---- 未知・未実測は C ----
test('未知のツール・未実測の形・MCP は C。通知は種類と理由だけ', () => {
  const base = { hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's' };
  const cases = [
    [{ ...base, tool_name: 'list_directory', tool_input: { path: '/x' }, permission: { capability: 'fs_read', resource: '/x' } }, 'list', R.unmeasuredShape],
    [{ ...base, tool_name: 'web_fetch', tool_input: { url: 'https://x' }, permission: { capability: 'web_fetch' } }, 'fetch', R.unmeasuredShape],
    [{ ...base, tool_name: 'remote_web_search', tool_input: { query: 'q' }, permission: { capability: 'web_search' } }, 'search', R.unmeasuredShape],
    [{ ...base, tool_name: '@postgres/query', tool_input: { sql: 'drop table' }, permission: { capability: 'mcp' } }, 'mcp', R.unknownTool],
    [{ ...base, tool_name: 'mystery', tool_input: {}, permission: {} }, 'unknown', R.unknownTool],
  ];
  for (const [input, kind, reason] of cases) {
    const c = classify(input, {});
    assert.equal(c.tier, 'C', input.tool_name);
    assert.equal(c.kind, kind);
    assert.deepEqual(c.reasons, [reason]);
    assert.equal(c.claim, null);
    assert.ok(!JSON.stringify(c.notice).match(/drop table|https:\/\/x|"q"/));
  }
});
test('形の不一致は C（キーの過不足、型、イベント名、オブジェクトでない入力）', () => {
  const e = env();
  const cases = [
    readInput(e.target, { tool_input: { path: e.target } }),
    readInput(e.target, { tool_input: { path: e.target, limit: null, offset: null, extra: 1 } }),
    readInput(e.target, { tool_input: { path: e.target, limit: 'x', offset: null } }),
    readInput(e.target, { tool_input: { path: e.target, limit: -1, offset: null } }),
    readInput(e.target, { permission: { capability: 'fs_read' } }),
    readInput(e.target, { permission: { capability: 'fs_read', resource: '/etc/hosts' } }),
    readInput(e.target, { permission: { capability: 'fs_read', paths: [e.target, '/etc/hosts'] } }),
    readInput(e.target, { permission: { capability: 'fs_write', resource: e.target } }),
    readInput(e.target, { permission: { capability: 'fs_read', resource: e.target, command: 'x' } }),
    readInput(e.target, { hook_event_name: 'PreToolUse' }),
    readInput(e.target, { tool_input: null }),
    readInput(e.target, { tool_input: [] }),
    readInput(123),
  ];
  for (const input of cases) assert.equal(classify(input, e.ctx).tier, 'C', JSON.stringify(input).slice(0, 120));
  for (const bad of [null, undefined, 'x', 5, []]) assert.equal(classify(bad, e.ctx).tier, 'C');
});
// ---- 同一性（fingerprint）と安全性の区別 ----
test('identity: 入力全体（cwd・session・tool_input・permission）の 1 文字の違いで変わる。キーの順序には依存しない', () => {
  const a = shellInput('npm test');
  const id = identityOf(a);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(identityOf(JSON.parse(JSON.stringify(a))), id);
  const reordered = { permission: a.permission, tool_input: { run_in_background: false, description: 'agent text', command: 'npm test' }, tool_name: a.tool_name, session_id: 's1', cwd: '/work', hook_event_name: 'PermissionRequest' };
  assert.equal(identityOf(reordered), id, 'キーの順序に依存しない');
  for (const variant of [
    shellInput('npm tes'), shellInput('npm test', { cwd: '/work2' }), shellInput('npm test', { session_id: 's2' }),
    shellInput('npm test', { tool_input: { command: 'npm test', description: 'agent text!', run_in_background: false } }),
    shellInput('npm test', { tool_input: { command: 'npm test', description: 'agent text', run_in_background: true } }),
    shellInput('npm test', { permission: { capability: 'shell', command: 'npm test' } }),
  ]) assert.notEqual(identityOf(variant), id);
});
test('identity は同じでも、実行対象の状態が変われば安全性の判定（A / B）は変わる', () => {
  const e = env();
  const p = path.join(e.allowed, 'sub', 'a.md');
  const input = readInput(p);
  const first = classify(input, e.ctx);
  assert.equal(first.tier, 'A');
  fs.rmSync(p);
  fs.symlinkSync(path.join(e.home, 'outside.txt'), p); // 同じパスをリンクに差し替え
  const second = classify(input, e.ctx);
  assert.equal(second.identity, first.identity, '同一性は同じ（同じ要求）');
  assert.equal(second.tier, 'B', '安全性の確認で A にならない');
  assert.deepEqual(second.reasons, [R.symlink]);
  assert.equal(targetState(p).ok, false);
});
// ---- サーバー側の再検証（tool_input 全体を受け取らない）----
test('reverifyClaim: 申告より上がらない。読み取りの A はサーバー側でも許可範囲とファイル状態を確認する', () => {
  const e = env();
  const p = path.join(e.allowed, 'sub', 'a.md');
  assert.equal(reverifyClaim('A', { kind: 'read', operand: p }, e.ctx).tier, 'A');
  assert.equal(reverifyClaim('B', { kind: 'read', operand: p }, e.ctx).tier, 'B', 'B の申告は A に上げない');
  assert.equal(reverifyClaim('A', { kind: 'read', operand: path.join(e.home, 'outside.txt') }, e.ctx).tier, 'B', '許可範囲外');
  assert.equal(reverifyClaim('A', { kind: 'read', operand: p }, { ...e.ctx, allowRoots: [] }).tier, 'B', 'サーバー側の設定で再判定');
  fs.rmSync(p);
  assert.equal(reverifyClaim('A', { kind: 'read', operand: p }, e.ctx).tier, 'B', '対象の消失');
  assert.equal(reverifyClaim('A', { kind: 'shell', operand: 'npm test' }, e.ctx).tier, 'B', 'シェルは A の申告でも B');
  assert.equal(reverifyClaim('A', { kind: 'shell', operand: 'echo AKIAABCDEFGHIJKLMNOP' }, e.ctx).tier, 'C');
  assert.equal(reverifyClaim('B', { kind: 'write', operand: '/w/.git/config' }, e.ctx).tier, 'C');
  for (const [t, cl] of [['C', { kind: 'read', operand: p }], ['A', null], ['A', { kind: 'read' }], ['A', { kind: 'mcp', operand: 'x' }], ['Z', { kind: 'read', operand: p }]]) {
    assert.equal(reverifyClaim(t, cl, e.ctx).tier, 'C', JSON.stringify([t, cl]));
  }
});
// ---- 補助関数 ----
test('looksSecret / displayCheck の境界', () => {
  assert.equal(looksSecret('git show 1234567890abcdef1234567890abcdef12345678'), false, 'git の SHA-1 は秘密扱いしない');
  assert.equal(looksSecret('npm run build -- --mode production'), false);
  assert.equal(looksSecret('token=abc'), true);
  assert.equal(looksSecret('ls aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3Ab3'), true, '2 つ目の長いトークンも確認する');
  assert.equal(displayCheck('x'.repeat(100)), null);
  assert.equal(displayCheck('x'.repeat(101)), R.tooLong);
  assert.equal(displayCheck(''), R.notDisplayable);
  assert.equal(displayCheck('a\u0007'), R.notDisplayable);
});
// ---- ランダム入力: A になるのは許可された読み取りだけ ----
test('ランダム: A になるのは、専用テストファイルまたは allow_roots 内の通常ファイルの read_file だけ', () => {
  const e = env();
  const okFile = path.join(e.allowed, 'sub', 'a.md');
  let seed = 7;
  const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  let aCount = 0;
  for (let k = 0; k < 5000; k++) {
    const p = pick([e.target, okFile, path.join(e.home, 'outside.txt'), e.allowed, '/etc/hosts', 'rel/a', `${okFile}/`, `${e.allowed}/../outside.txt`]);
    const input = {
      hook_event_name: pick(['PermissionRequest', 'PermissionRequest', 'PreToolUse']),
      cwd: '/w', session_id: 's',
      tool_name: pick(['read_file', 'read_file', 'execute_bash', 'str_replace', 'list_directory', 'x']),
      tool_input: pick([{ path: p, limit: null, offset: null }, { path: p }, { command: 'npm test', description: '', run_in_background: false }, { path: p, oldStr: '', newStr: '', replace_all: false }, null]),
      permission: pick([{ capability: 'fs_read', resource: p }, { capability: 'fs_read', paths: [p] }, { capability: 'shell' }, { capability: 'fs_write', resource: p }, { capability: 'fs_read' }, null]),
    };
    const c = classify(input, e.ctx);
    if (c.tier === 'A') {
      aCount++;
      assert.equal(input.hook_event_name, 'PermissionRequest');
      assert.equal(input.tool_name, 'read_file');
      assert.ok(p === e.target || p === okFile, p);
      assert.deepEqual(Object.keys(input.tool_input).sort(), ['limit', 'offset', 'path']);
      assert.equal(input.permission.capability, 'fs_read');
    }
    if (c.tier === 'C') assert.equal(c.claim, null);
    assert.ok(!JSON.stringify(c.notice).includes('/'), 'notice にパスを含めない');
  }
  assert.ok(aCount >= 10, `A が発生している（テストが空振りしていない）: ${aCount}`);
});
