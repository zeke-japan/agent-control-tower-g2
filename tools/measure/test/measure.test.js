'use strict';
// 実測 Hook のテスト。一時ディレクトリを root / home として子プロセスで実行する（実際の logs/ や Kiro には触れない）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { summarize, print } = require('../summarize');
const { shellFeatures, urlFeatures } = require('../hook');

const HOOK = path.resolve(__dirname, '..', 'hook.js');
const REPO_HOOKS = path.resolve(__dirname, '..', '..', '..', '.kiro', 'hooks');
const SECRETS = ['SECRET-CMD-VALUE', 'SECRET-PATH-NAME', 'SECRET-CWD', 'SECRET-SESSION', 'SECRET-DESCRIPTION', 'secret-host.example', 'SECRET-OLD', 'SECRET-NEW', 'SECRET-QUERY'];

function env({ probe = false, relay = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kct-measure-')));
  const root = path.join(base, 'root');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(root, '.kiro', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(home, 'kiro-control-tower-sandbox'), { recursive: true });
  fs.writeFileSync(path.join(home, 'kiro-control-tower-sandbox', 'probe-target.txt'), 'x');
  const def = (name, enabled) => ({ version: 'v1', hooks: [{ name, trigger: 'PermissionRequest', enabled }] });
  fs.writeFileSync(path.join(root, '.kiro', 'hooks', 'permission-request-probe.json'), JSON.stringify(def('permission-request-probe', probe)));
  fs.writeFileSync(path.join(root, '.kiro', 'hooks', 'permission-request-relay.json'), JSON.stringify(def('permission-request-relay', relay)));
  const log = path.join(root, 'logs', 'permission-measure.jsonl');
  return { base, root, home, log, target: path.join(home, 'kiro-control-tower-sandbox', 'probe-target.txt') };
}
function run(e, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: { ...process.env, KCT_PROBE_ROOT: e.root, KCT_PROBE_HOME: e.home, KCT_POLICY_FILE: path.join(e.home, '.config', 'kiro-control-tower', 'policy.json') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
const readLog = (e) => (fs.existsSync(e.log) ? fs.readFileSync(e.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const shellReq = (command) => ({
  hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: 'execute_bash',
  tool_input: { command, description: 'SECRET-DESCRIPTION', run_in_background: false }, permission: { capability: 'shell', command },
});

test('決定を出力しない: stdout は常に空、exit 0（不正な入力・大きすぎる入力でも）', async () => {
  const e = env();
  for (const stdin of [JSON.stringify(shellReq('npm test')), '{bad', '[]', '"x"', '', 'x'.repeat(300 * 1024)]) {
    const r = await run(e, stdin);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '', '決定を返さない（通常の承認画面になる）');
  }
  const errs = readLog(e).filter((x) => x.error).map((x) => x.error);
  assert.deepEqual(errs.sort(), ['input_not_json', 'input_not_json', 'input_not_object', 'input_not_object', 'input_too_large'].sort());
});
test('値を記録しない: コマンド・パス・cwd・session・description・URL・内容・検索語', async () => {
  const e = env();
  const inputs = [
    shellReq('curl https://secret-host.example/SECRET-CMD-VALUE?token=abc && echo SECRET-CMD-VALUE'),
    { hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: 'read_file', tool_input: { path: '/x/SECRET-PATH-NAME.txt', limit: null, offset: null }, permission: { capability: 'fs_read', resource: '/x/SECRET-PATH-NAME.txt' } },
    { hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: 'str_replace', tool_input: { path: '/w/SECRET-PATH-NAME.js', oldStr: 'SECRET-OLD', newStr: 'SECRET-NEW', replace_all: false }, permission: { capability: 'fs_write', resource: '/w/SECRET-PATH-NAME.js' } },
    { hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: 'web_fetch', tool_input: { url: 'https://secret-host.example/a?SECRET-QUERY=1' }, permission: { capability: 'web_fetch', resource: 'https://secret-host.example/a?SECRET-QUERY=1' } },
    { hook_event_name: 'PermissionRequest', cwd: '/w/SECRET-CWD', session_id: 'SECRET-SESSION', tool_name: 'remote_web_search', tool_input: { query: 'SECRET-QUERY' }, permission: { capability: 'web_search' } },
    { hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's', tool_name: 'SECRET-CMD-VALUE tool', tool_input: { 'SECRET-PATH-NAME key with space': 1 }, permission: { capability: 'mcp' } },
  ];
  for (const i of inputs) await run(e, JSON.stringify(i));
  const text = fs.readFileSync(e.log, 'utf8');
  for (const s of SECRETS) assert.ok(!text.includes(s), `記録に値が含まれない: ${s}`);
  assert.ok(!text.includes('token=abc'));
  assert.equal(readLog(e).length, inputs.length);
  assert.equal((fs.statSync(e.log).mode & 0o777).toString(8), '600');
});
test('記録の内容: キー名・型・文字数・関係・性質・影の分類', async () => {
  const e = env();
  const cmd = 'git status && npm test | tee out.txt';
  await run(e, JSON.stringify(shellReq(cmd)));
  await run(e, JSON.stringify({ hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's', tool_name: 'read_file', tool_input: { path: e.target, limit: null, offset: null }, permission: { capability: 'fs_read', resource: e.target } }));
  await run(e, JSON.stringify({ hook_event_name: 'PermissionRequest', cwd: '/w', session_id: 's', tool_name: 'web_fetch', tool_input: { url: 'https://example.com/a?b=1' }, permission: { capability: 'web_fetch', resource: 'https://example.com/a?b=1' } }));
  const [sh, rd, wf] = readLog(e);
  assert.equal(sh.tool, 'execute_bash');
  assert.equal(sh.capability, 'shell');
  assert.deepEqual(sh.tool_input, { command: { type: 'string', len: cmd.length }, description: { type: 'string', len: 'SECRET-DESCRIPTION'.length }, run_in_background: { type: 'boolean' } });
  assert.deepEqual(sh.permission, { capability: { type: 'string', len: 5 }, command: { type: 'string', len: cmd.length } });
  assert.deepEqual(sh.rel, { command_eq_command: true });
  assert.equal(sh.shell.head, 'git');
  assert.equal(sh.shell.sub, 'status');
  assert.equal(sh.shell.ops.and, true);
  assert.equal(sh.shell.ops.pipe, true);
  assert.equal(sh.shell.ops.or, false);
  assert.deepEqual(sh.policy.tier, 'B');
  assert.deepEqual(sh.policy.reasons, ['shell_not_remote_allowable']);
  assert.equal(sh.cwd_present, true);
  assert.equal(rd.policy.tier, 'A', '影の分類: 専用テストファイル');
  assert.deepEqual(rd.rel, { resource_eq_path: true });
  assert.equal(rd.path.absolute, true);
  assert.equal(rd.path.kind, 'file');
  assert.equal(rd.path.canonical, true);
  assert.equal(rd.path.inside_cwd, false);
  assert.equal(wf.url.scheme, 'https');
  assert.equal(wf.url.has_query, true);
  assert.equal(wf.url.host_kind, 'domain');
  assert.deepEqual(wf.rel, { resource_eq_url: true });
  assert.equal(wf.policy.tier, 'C');
  assert.deepEqual(wf.policy.reasons, ['unmeasured_shape']);
});
test('probe または relay が有効なときは記録しない（同時実行を避ける）', async () => {
  for (const opts of [{ probe: true }, { relay: true }, { probe: true, relay: true }]) {
    const e = env(opts);
    const r = await run(e, JSON.stringify(shellReq('npm test')));
    assert.equal(r.stdout, '');
    assert.equal(r.code, 0);
    assert.equal(fs.existsSync(e.log), false, JSON.stringify(opts));
  }
});
test('ログの大きさの上限（1 MB で .1 に退避）', async () => {
  const e = env();
  fs.mkdirSync(path.dirname(e.log), { recursive: true });
  fs.writeFileSync(e.log, 'x'.repeat(1024 * 1024));
  await run(e, JSON.stringify(shellReq('ls')));
  assert.ok(fs.existsSync(e.log + '.1'));
  assert.equal(readLog(e).length, 1);
});
test('シェルの性質: 既知のプログラム名だけを記録し、それ以外は other', () => {
  assert.equal(shellFeatures('./my-secret-script.sh --flag').head, 'other');
  assert.equal(shellFeatures('/usr/bin/git push origin main').head, 'git');
  assert.equal(shellFeatures('/usr/bin/git push origin main').sub, 'push');
  assert.equal(shellFeatures('git my-alias').sub, 'other');
  assert.equal(shellFeatures('FOO=1 npm test').ops.env_assign, true);
  assert.equal(shellFeatures('cat <<EOF\nx\nEOF').ops.heredoc, true);
  assert.equal(shellFeatures('cat <<EOF\nx\nEOF').lines, 3);
  assert.equal(shellFeatures('sleep 5 &').ops.background, true);
  assert.equal(shellFeatures('a && b').ops.background, false);
  assert.equal(shellFeatures('echo $(date)').ops.subst, true);
  assert.equal(urlFeatures('http://user:pw@127.0.0.1:8080/').has_userinfo, true);
  assert.equal(urlFeatures('http://user:pw@127.0.0.1:8080/').host_kind, 'ip');
  assert.equal(urlFeatures('not a url').parse, false);
});
test('集計: 遠隔 Allow（A）・遠隔 Deny（A+B）・認識できる割合（A+B+C）を別々に出す', () => {
  const rec = (tier, tool = 'execute_bash') => JSON.stringify({ tool, capability: 'shell', tool_input: { command: { type: 'string' } }, permission: {}, rel: {}, policy: { tier, kind: 'shell', reasons: ['x'] } });
  const lines = [rec('A', 'read_file'), rec('B'), rec('B'), rec('C'), JSON.stringify({ error: 'input_not_json' }), ''];
  const s = summarize(lines);
  assert.equal(s.total, 4);
  assert.equal(s.errors, 1);
  assert.deepEqual(s.tiers, { A: 1, B: 2, C: 1 });
  assert.equal(s.remote_allow_pct, 25);
  assert.equal(s.remote_deny_pct, 75);
  assert.equal(s.recognizable_pct, 100);
  const out = print(s);
  assert.match(out, /remote Allow possible \(A\):\s+25%/);
  assert.match(out, /pending recognizable \(A\+B\+C\):\s+100%/);
});
test('Hook 定義: measure は無効で提供。3 つの Hook のうち有効なのは probe だけ（同時に有効にしない）', { skip: !fs.existsSync(REPO_HOOKS) && 'development Hooks are not part of the public repository' }, () => {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(REPO_HOOKS, f), 'utf8')).hooks[0];
  const m = read('permission-request-measure.json');
  assert.equal(m.name, 'permission-request-measure');
  assert.equal(m.enabled, false);
  assert.equal(m.trigger, 'PermissionRequest');
  assert.equal(m.matcher, '*');
  assert.equal(m.timeout, 10);
  assert.equal(m.action.type, 'command');
  assert.match(m.action.command, /tools\/measure\/hook\.js$/);
  const enabled = ['permission-request-probe.json', 'permission-request-relay.json', 'permission-request-measure.json'].filter((f) => read(f).enabled !== false);
  assert.deepEqual(enabled, ['permission-request-probe.json'], '初期状態は probe だけが有効');
});
