'use strict';
// テスト用ヘルパー。実際の ~/ や logs/ や state/ には触れず、一時ディレクトリのみを使う。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { getRelayConfig } = require('../config');

const HOOK = path.resolve(__dirname, '..', 'hook.js');
const SECRET = 'SECRET-CONTENT-DO-NOT-LOG';

// 一時ディレクトリに root / home / 専用テストファイルを作る。
function makeEnv(over = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kct-relay-')));
  const root = path.join(base, 'root');
  const home = path.join(base, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(home, 'kiro-control-tower-sandbox'), { recursive: true });
  process.env.KCT_PROBE_ROOT = root;
  process.env.KCT_PROBE_HOME = home;
  const cfg = getRelayConfig({ port: 0, ...over });
  fs.writeFileSync(cfg.target, SECRET + '\n');
  return { base, root, home, cfg, target: cfg.target };
}

// Hook 入力（IDE 1.5.49 の実測形）
function hookInput(target, over = {}) {
  return {
    hook_event_name: 'PermissionRequest',
    cwd: '/work',
    session_id: 'sess-test-1',
    tool_name: 'read_file',
    tool_input: { path: target, limit: null, offset: null },
    permission: { capability: 'fs_read', resource: target },
    ...over,
  };
}

// Host / Origin を制御できる HTTP クライアント（fetch は Host を変更できないため http を使う）
function request(port, method, urlPath, { token, body, raw, headers = {}, contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined;
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (payload !== undefined) {
      if (contentType) h['Content-Type'] = contentType;
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* 非 JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const payloadFor = (env, over = {}) => ({
  session_id: 'sess-test-1',
  tool_name: 'read_file',
  capability: 'fs_read',
  resource: env.target,
  ...over,
});

// Hook を子プロセスとして実行する。
function runHook(env, port, input, envOver = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: {
        ...process.env,
        KCT_PROBE_ROOT: env.root,
        KCT_PROBE_HOME: env.home,
        KCT_RELAY_PORT: String(port),
        KCT_RELAY_POLL_MS: '20',
        ...envOver,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const started = Date.now();
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pending が現れるまで管理 API を polling する。
async function waitPending(port, adminToken, n = 1, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    const r = await request(port, 'GET', '/api/requests', { token: adminToken });
    if (r.json && r.json.pending && r.json.pending.length >= n) return r.json.pending;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for pending request');
    await sleep(15);
  }
}

// 任意の応答を返すテスト用サーバー（不正な応答の検証用）
function fakeServer(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        /* 空 */
      }
      seen.push({ method: req.method, url: req.url });
      handler(req, res, body);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, port: server.address().port, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) }),
    ),
  );
}

module.exports = { HOOK, SECRET, makeEnv, hookInput, request, payloadFor, runHook, sleep, waitPending, fakeServer };
