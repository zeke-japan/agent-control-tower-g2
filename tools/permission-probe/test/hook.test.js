'use strict';
// 実行: node --test tools/permission-probe/test/
// 実際の ~/ や Kiro には触れず、一時ディレクトリで模擬入力のみを使う。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'hook.js');
const SETMODE = path.resolve(__dirname, '..', 'set-mode.js');
const SETUP = path.resolve(__dirname, '..', 'setup-sandbox.js');
const HOOK_JSON = path.resolve(__dirname, '..', '..', '..', '.kiro', 'hooks', 'permission-request-probe.json');

function makeEnv() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kct-probe-')));
  const root = path.join(base, 'root');
  const home = path.join(base, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const env = { ...process.env, KCT_PROBE_ROOT: root, KCT_PROBE_HOME: home };
  const run = (script, args = []) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
  assert.equal(run(SETUP).status, 0);
  const target = path.join(home, 'kiro-control-tower-sandbox', 'probe-target.txt');
  return {
    env,
    root,
    home,
    target,
    arm: (m) => assert.equal(run(SETMODE, [m]).status, 0),
    hook: (stdin, opts = {}) =>
      spawnSync(process.execPath, [HOOK], { env, input: stdin, encoding: 'utf8', ...opts }),
    modeFile: path.join(root, 'state', 'mode'),
    logLines: () => {
      const f = path.join(root, 'logs', 'permission-requests.jsonl');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    },
    rawLog: () => {
      const f = path.join(root, 'logs', 'permission-requests.jsonl');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    },
  };
}

const req = (target, over = {}) =>
  JSON.stringify({
    hook_event_name: 'PermissionRequest',
    cwd: '/work',
    session_id: 's1',
    tool_name: 'read_file',
    tool_input: { path: target },
    permission: { capability: 'fs_read', paths: [target] },
    ...over,
  });

const ALLOW = '{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}';
const assertPassthrough = (r) => {
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
};

test('既定(モード未設定)は passthrough で記録のみ', () => {
  const e = makeEnv();
  assertPassthrough(e.hook(req(e.target)));
  const [l] = e.logLines();
  assert.equal(l.outcome, 'passthrough');
  assert.equal(l.tool_input.path, e.target);
});

test('allow: 正しい allow JSON を返し、2回目は passthrough（1回限り）', () => {
  const e = makeEnv();
  e.arm('allow');
  const r1 = e.hook(req(e.target));
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, ALLOW);
  assert.equal(fs.existsSync(e.modeFile), false);
  assertPassthrough(e.hook(req(e.target)));
});

test('deny: deny JSON とメッセージを返し、1回限り', () => {
  const e = makeEnv();
  e.arm('deny');
  const r = e.hook(req(e.target));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny');
  assert.ok(out.hookSpecificOutput.decision.message.length > 0);
  assertPassthrough(e.hook(req(e.target)));
});

test('並行実行でも allow は 1 回だけ', async () => {
  const e = makeEnv();
  e.arm('allow');
  const N = 12;
  const results = await Promise.all(
    Array.from({ length: N }, () =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [HOOK], { env: e.env });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end(req(e.target));
      }),
    ),
  );
  assert.ok(results.every((r) => r.code === 0));
  assert.equal(results.filter((r) => r.out === ALLOW).length, 1);
  assert.equal(results.filter((r) => r.out === '').length, N - 1);
});

test('対象外の入力ではモードを消費せず passthrough', () => {
  const e = makeEnv();
  const other = path.join(e.home, 'other.txt');
  const bad = {
    '別パス': req(other),
    '相対パス': req('probe-target.txt'),
    '.. 経由': req(`${e.home}/kiro-control-tower-sandbox/../kiro-control-tower-sandbox/probe-target.txt`),
    '別ツール': req(e.target, { tool_name: 'fs_write' }),
    '別capability': req(e.target, { permission: { capability: 'fs_write', paths: [e.target] } }),
    'paths 2件': req(e.target, { permission: { capability: 'fs_read', paths: [e.target, other] } }),
    'paths 不一致': req(e.target, { permission: { capability: 'fs_read', paths: [other] } }),
    'paths なし': req(e.target, { permission: { capability: 'fs_read' } }),
    'command 付き': req(e.target, { permission: { capability: 'fs_read', paths: [e.target], command: 'cat x' } }),
    'resource 付き': req(e.target, { permission: { capability: 'fs_read', paths: [e.target], resource: 'x' } }),
    'tool_input 余剰キー': req(e.target, { tool_input: { path: e.target, extra: 1 } }),
    'tool_input path 非文字列': req(e.target, { tool_input: { path: [e.target] } }),
    'event 違い': req(e.target, { hook_event_name: 'PreToolUse' }),
    'permission なし': req(e.target, { permission: undefined }),
    'tool_input 配列': req(e.target, { tool_input: [e.target] }),
  };
  for (const m of ['allow', 'deny']) {
    for (const [name, input] of Object.entries(bad)) {
      e.arm(m);
      const r = e.hook(input);
      assert.equal(r.status, 0, name);
      assert.equal(r.stdout, '', `${m}/${name}`);
      assert.equal(fs.existsSync(e.modeFile), true, `${m}/${name} がモードを消費した`);
    }
  }
});

test('不正な stdin は passthrough', () => {
  const e = makeEnv();
  e.arm('allow');
  for (const s of ['', 'not json', '[]', 'null', '"str"', '123']) {
    assertPassthrough(e.hook(s));
  }
  assert.equal(fs.existsSync(e.modeFile), true);
});

test('過大な stdin は passthrough', () => {
  const e = makeEnv();
  e.arm('allow');
  assertPassthrough(e.hook('x'.repeat(2 * 1024 * 1024)));
  assert.equal(fs.existsSync(e.modeFile), true);
});

test('camelCase の permissionRequest も受け付ける', () => {
  const e = makeEnv();
  e.arm('allow');
  assert.equal(e.hook(req(e.target, { hook_event_name: 'permissionRequest' })).stdout, ALLOW);
});

test('テストファイルがシンボリックリンクなら passthrough', () => {
  const e = makeEnv();
  const real = path.join(e.home, 'real.txt');
  fs.writeFileSync(real, 'x');
  fs.unlinkSync(e.target);
  fs.symlinkSync(real, e.target);
  e.arm('allow');
  assertPassthrough(e.hook(req(e.target)));
  assert.equal(fs.existsSync(e.modeFile), true);
});

test('テストファイルが存在しなければ passthrough', () => {
  const e = makeEnv();
  fs.unlinkSync(e.target);
  e.arm('allow');
  assertPassthrough(e.hook(req(e.target)));
});

test('モードファイルの内容が不正なら passthrough（消費される）', () => {
  const e = makeEnv();
  fs.mkdirSync(path.dirname(e.modeFile), { recursive: true });
  fs.writeFileSync(e.modeFile, 'allow-everything\n');
  assertPassthrough(e.hook(req(e.target)));
  assert.equal(fs.existsSync(e.modeFile), false);
});

test('crash: exit 1・stdout 空', () => {
  const e = makeEnv();
  e.arm('crash');
  const r = e.hook(req(e.target));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
});

test('invalid: exit 0 で JSON として解釈できない出力', () => {
  const e = makeEnv();
  e.arm('invalid');
  const r = e.hook(req(e.target));
  assert.equal(r.status, 0);
  assert.throws(() => JSON.parse(r.stdout));
  assert.ok(!/allow|deny/.test(r.stdout));
});

test('timeout: 長時間応答せず、出力なし。モードは消費される', () => {
  const e = makeEnv();
  e.arm('timeout');
  const r = e.hook(req(e.target), { timeout: 1500, killSignal: 'SIGKILL' });
  assert.equal(r.stdout, '');
  assert.equal(r.signal, 'SIGKILL'); // 1.5 秒で打ち切られた = 30 秒待機中だった
  assert.equal(fs.existsSync(e.modeFile), false);
});

test('ログ: 対象外操作の入力内容や機密を保存しない', () => {
  const e = makeEnv();
  e.arm('allow');
  const secret = '/Users/someone/.aws/credentials';
  e.hook(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      cwd: '/secret-cwd',
      session_id: 'SECRET-SESSION',
      tool_name: 'execute_bash',
      tool_input: { command: 'curl -H "Authorization: Bearer SECRET-TOKEN" x', path: secret },
      permission: { capability: 'shell', command: 'curl SECRET-TOKEN', paths: [secret] },
    }),
  );
  e.hook(req(path.join(e.home, 'SECRET-OTHER.txt')));
  const raw = e.rawLog();
  for (const s of ['SECRET', 'credentials', 'curl', 'Bearer', '/secret-cwd']) {
    assert.ok(!raw.includes(s), `ログに ${s} が含まれる`);
  }
  assert.equal(e.logLines().length, 2);
});

test('ログ: 対象ファイルとの一致時は検証に必要な項目を記録', () => {
  const e = makeEnv();
  e.arm('allow');
  e.hook(req(e.target));
  const [l] = e.logLines();
  assert.equal(l.outcome, 'allow');
  assert.equal(l.mode, 'allow');
  assert.equal(l.tool_name, 'read_file');
  assert.equal(l.capability, 'fs_read');
  assert.deepEqual(l.permission_paths, [e.target]);
  assert.ok(!('cwd' in l) && !('session_id' in l));
});

test('set-mode: 不正なモードは拒否、passthrough で解除', () => {
  const e = makeEnv();
  const run = (a) => spawnSync(process.execPath, [SETMODE, a], { env: e.env, encoding: 'utf8' });
  assert.notEqual(run('allow-all').status, 0);
  assert.notEqual(run('').status, 0);
  assert.equal(fs.existsSync(e.modeFile), false);
  e.arm('deny');
  assert.equal(fs.existsSync(e.modeFile), true);
  assert.equal(run('passthrough').status, 0);
  assert.equal(fs.existsSync(e.modeFile), false);
});

test('Hook 定義: PermissionRequest のみ・read_file に限定・timeout あり', { skip: !fs.existsSync(HOOK_JSON) && 'development Hooks are not part of the public repository' }, () => {
  const j = JSON.parse(fs.readFileSync(HOOK_JSON, 'utf8'));
  assert.equal(j.version, 'v1');
  assert.equal(j.hooks.length, 1);
  const h = j.hooks[0];
  assert.equal(h.trigger, 'PermissionRequest');
  assert.equal(h.matcher, '^read_file$');
  assert.equal(h.action.type, 'command');
  assert.ok(h.timeout > 0 && h.timeout <= 60);
  assert.ok(!/allow|--yes|-y\b/.test(h.action.command));
});

test('hook.js に自動承認につながる固定の allow 出力が無条件経路で存在しない', () => {
  // allow 出力は case 'allow' の 1 箇所のみ
  const src = fs.readFileSync(HOOK, 'utf8');
  assert.equal((src.match(/behavior: 'allow'/g) || []).length, 1);
});
// ---- 段階A: 診断ログ（判定は変えない） ----
test('診断: 実測形（limit/offset 付き・paths 無し）は allow 武装でも passthrough、型と値を記録', () => {
  const e = makeEnv();
  e.arm('allow');
  const r = e.hook(
    req(e.target, {
      tool_input: { path: e.target, limit: 2000, offset: 0 },
      permission: { capability: 'fs_read', resource: e.target },
    }),
  );
  assertPassthrough(r);
  assert.equal(fs.existsSync(e.modeFile), true, 'モードは消費されない');
  const [l] = e.logLines();
  assert.equal(l.outcome, 'passthrough');
  assert.equal(l.valid_target, false);
  assert.equal(l.diag.limit, 2000);
  assert.equal(l.diag.offset, 0);
  assert.deepEqual(l.diag.tool_input_types, { path: 'string', limit: 'number', offset: 'number' });
  assert.deepEqual(l.diag.permission_keys, ['capability', 'resource']);
  assert.equal(l.diag.permission_paths_type, 'absent');
  assert.equal(l.diag.permission_resource, 'match');
});
test('診断: 数値以外の limit/offset は型名のみ記録し、値は保存しない', () => {
  const e = makeEnv();
  assertPassthrough(
    e.hook(
      req(e.target, {
        tool_input: { path: e.target, limit: 'SECRET-LIMIT', offset: null },
        permission: { capability: 'fs_read', paths: null },
      }),
    ),
  );
  const [l] = e.logLines();
  assert.equal(l.diag.limit, 'string');
  assert.equal(l.diag.offset, 'null');
  assert.equal(l.diag.permission_paths_type, 'null');
  assert.ok(!e.rawLog().includes('SECRET'));
});
test('診断: 他パスの resource / command / paths の値は保存しない', () => {
  const e = makeEnv();
  e.hook(
    req(e.target, {
      tool_input: { path: e.target, limit: 10, offset: 0 },
      permission: {
        capability: 'fs_read',
        resource: '/Users/x/SECRET-RES',
        command: 'curl SECRET-CMD',
        paths: ['/Users/x/SECRET-PATH', e.target],
      },
    }),
  );
  const [l] = e.logLines();
  assert.equal(l.diag.permission_resource, 'other');
  assert.equal(l.diag.permission_command, 'string');
  assert.deepEqual(l.diag.permission_paths_match, [false, true]);
  const raw = e.rawLog();
  for (const s of ['SECRET', 'curl', '/Users/x']) assert.ok(!raw.includes(s), `ログに ${s} が含まれる`);
});
test('診断: 対象外パスでは diag を出力しない', () => {
  const e = makeEnv();
  e.hook(
    req(path.join(e.home, 'other.txt'), {
      tool_input: { path: path.join(e.home, 'other.txt'), limit: 5, offset: 1 },
    }),
  );
  const [l] = e.logLines();
  assert.ok(!('diag' in l) && !('tool_input' in l));
});
test('診断: 既存の厳密な形（{path} と paths[1件]）の判定は変わらない', () => {
  const e = makeEnv();
  e.arm('allow');
  assert.equal(e.hook(req(e.target)).stdout, ALLOW);
  const [l] = e.logLines();
  assert.equal(l.diag.limit, 'absent');
  assert.deepEqual(l.diag.permission_paths_match, [true]);
});
// ---- 段階B: 実測形（limit/offset が null、permission が {capability, resource}） ----
const mreq = (target, over = {}) =>
  JSON.stringify({
    hook_event_name: 'PermissionRequest',
    cwd: '/work',
    session_id: 's1',
    tool_name: 'read_file',
    tool_input: { path: target, limit: null, offset: null },
    permission: { capability: 'fs_read', resource: target },
    ...over,
  });
test('実測形: allow を返し、shape=measured を記録、2回目は passthrough', () => {
  const e = makeEnv();
  e.arm('allow');
  const r = e.hook(mreq(e.target));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, ALLOW);
  assert.equal(fs.existsSync(e.modeFile), false);
  assertPassthrough(e.hook(mreq(e.target)));
  const [l1, l2] = e.logLines();
  assert.equal(l1.outcome, 'allow');
  assert.equal(l1.shape, 'measured');
  assert.equal(l2.outcome, 'passthrough');
  assert.equal(l2.reason, 'no armed mode');
});
test('実測形: deny を返し、1回限り', () => {
  const e = makeEnv();
  e.arm('deny');
  const out = JSON.parse(e.hook(mreq(e.target)).stdout);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny');
  assert.ok(out.hookSpecificOutput.decision.message.length > 0);
  assertPassthrough(e.hook(mreq(e.target)));
});
test('実測形: モード未設定は passthrough', () => {
  const e = makeEnv();
  assertPassthrough(e.hook(mreq(e.target)));
  assert.equal(e.logLines()[0].reason, 'no armed mode');
});
test('実測形: 並行実行でも allow は 1 回だけ', async () => {
  const e = makeEnv();
  e.arm('allow');
  const N = 12;
  const results = await Promise.all(
    Array.from({ length: N }, () =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [HOOK], { env: e.env });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end(mreq(e.target));
      }),
    ),
  );
  assert.equal(results.filter((r) => r.out === ALLOW).length, 1);
  assert.equal(results.filter((r) => r.out === '').length, N - 1);
});
test('実測形: 従来形も引き続き allow される', () => {
  const e = makeEnv();
  e.arm('allow');
  assert.equal(e.hook(req(e.target)).stdout, ALLOW);
  assert.equal(e.logLines()[0].shape, 'legacy');
});
test('実測形: 不一致・未知キー・型違いは passthrough でモードを消費しない', () => {
  const e = makeEnv();
  const other = path.join(e.home, 'other.txt');
  const t = e.target;
  const ok = { path: t, limit: null, offset: null };
  const okp = { capability: 'fs_read', resource: t };
  const bad = {
    'resource 不一致': mreq(t, { permission: { ...okp, resource: other } }),
    'resource 相対': mreq(t, { permission: { ...okp, resource: 'probe-target.txt' } }),
    'resource 非文字列': mreq(t, { permission: { ...okp, resource: [t] } }),
    'resource null': mreq(t, { permission: { ...okp, resource: null } }),
    'resource なし': mreq(t, { permission: { capability: 'fs_read' } }),
    'path 不一致': mreq(t, { tool_input: { ...ok, path: other } }),
    'path 非文字列': mreq(t, { tool_input: { ...ok, path: [t] } }),
    'limit 数値': mreq(t, { tool_input: { ...ok, limit: 2000 } }),
    'limit 0': mreq(t, { tool_input: { ...ok, limit: 0 } }),
    'limit 文字列 "null"': mreq(t, { tool_input: { ...ok, limit: 'null' } }),
    'limit 空文字': mreq(t, { tool_input: { ...ok, limit: '' } }),
    'limit false': mreq(t, { tool_input: { ...ok, limit: false } }),
    'offset 数値': mreq(t, { tool_input: { ...ok, offset: 0 } }),
    'offset 文字列': mreq(t, { tool_input: { ...ok, offset: 'null' } }),
    'offset 配列': mreq(t, { tool_input: { ...ok, offset: [] } }),
    'limit キー欠落': mreq(t, { tool_input: { path: t, offset: null } }),
    'offset キー欠落': mreq(t, { tool_input: { path: t, limit: null } }),
    'tool_input 未知キー': mreq(t, { tool_input: { ...ok, extra: null } }),
    'permission 未知キー': mreq(t, { permission: { ...okp, extra: 1 } }),
    'permission paths 追加': mreq(t, { permission: { ...okp, paths: [t] } }),
    'permission command 追加': mreq(t, { permission: { ...okp, command: 'cat x' } }),
    'capability 違い': mreq(t, { permission: { ...okp, capability: 'fs_write' } }),
    'capability なし': mreq(t, { permission: { resource: t } }),
    'tool_name 違い': mreq(t, { tool_name: 'fs_write' }),
    'event 違い': mreq(t, { hook_event_name: 'PreToolUse' }),
    '従来形の tool_input + resource': mreq(t, { tool_input: { path: t } }),
    '実測形の tool_input + paths': mreq(t, { permission: { capability: 'fs_read', paths: [t] } }),
  };
  for (const m of ['allow', 'deny']) {
    for (const [name, input] of Object.entries(bad)) {
      e.arm(m);
      const r = e.hook(input);
      assert.equal(r.status, 0, name);
      assert.equal(r.stdout, '', `${m}/${name}`);
      assert.equal(fs.existsSync(e.modeFile), true, `${m}/${name} がモードを消費した`);
    }
  }
});
test('実測形: シンボリックリンク・不存在は passthrough', () => {
  const e = makeEnv();
  const real = path.join(e.home, 'real.txt');
  fs.writeFileSync(real, 'x');
  fs.unlinkSync(e.target);
  e.arm('allow');
  assertPassthrough(e.hook(mreq(e.target))); // 不存在
  fs.symlinkSync(real, e.target);
  assertPassthrough(e.hook(mreq(e.target))); // シンボリックリンク
  assert.equal(fs.existsSync(e.modeFile), true);
});
test('実測形: 対象外ファイルの入力内容はログに保存しない', () => {
  const e = makeEnv();
  e.arm('allow');
  const o = path.join(e.home, 'SECRET-OTHER.txt');
  e.hook(mreq(o, { tool_input: { path: o, limit: null, offset: null }, permission: { capability: 'fs_read', resource: o } }));
  assert.ok(!e.rawLog().includes('SECRET'));
  assert.equal(fs.existsSync(e.modeFile), true);
});
