'use strict';
// Kiro PermissionRequest Hook（Phase 2: 中継サーバー連携）。
//
// 方針:
//  - Phase 1 の classify() を再利用し、専用テストファイルの read_file 以外はサーバーへ送らず即 passthrough。
//  - 登録後は 1 秒ごとに poll し、人間の決定（allow / deny）を待つ。
//  - 通信エラー・不正な応答・期限切れ・待機上限超過・不一致は、何も出力せず exit 0（= 通常の承認プロンプト）。
//  - allow を出す直前に classify() を再実行し、id と fingerprint が登録時と一致することも確認する。
//  - トークン・ファイル内容は出力しない。
const fs = require('node:fs');
const { classify } = require('../permission-probe/hook');
const { getRelayConfig } = require('./config');
const { fingerprintOf, ID_RE, FP_RE, SESSION_RE } = require('./store');

const MAX_INPUT_BYTES = 256 * 1024;
const MAX_RESPONSE_CHARS = 4096;
const DENY_MESSAGE = 'Denied by Kiro Control Tower (human decision).';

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1 回の HTTP 呼び出し。個別タイムアウトは、残り待機時間を超えない。
async function call(cfg, token, urlPath, body, remainingMs) {
  if (remainingMs <= 0) throw new Error('deadline');
  const res = await fetch(`http://${cfg.host}:${cfg.port}${urlPath}`, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.min(cfg.httpTimeoutMs, remainingMs)),
  });
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) throw new Error('response too large');
  return { status: res.status, json: JSON.parse(text) };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 戻り値: 'allow' | 'deny' | null（null = passthrough）
async function decide(input, cfg, started = Date.now()) {
  // 1. Phase 1 の厳密な検証。対象外の操作はここで終了（サーバーへは何も送らない）。
  const info = classify(input, cfg);
  if (!info.valid) return null;
  if (typeof input.session_id !== 'string' || !SESSION_RE.test(input.session_id)) return null;
  let token;
  try {
    token = fs.readFileSync(cfg.hookTokenFile, 'utf8').trim();
  } catch {
    return null; // サーバー未起動
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return null;

  const payload = {
    session_id: input.session_id,
    tool_name: input.tool_name,
    capability: input.permission.capability,
    resource: cfg.target,
  };
  const expectedFp = fingerprintOf(payload);
  const deadline = started + cfg.hookDeadlineMs;

  try {
    // 2. 登録
    const reg = await call(cfg, token, '/api/hook/requests', payload, deadline - Date.now());
    if (reg.status !== 201 || !isObj(reg.json)) return null;
    const { id, fingerprint, expires_at: expiresAt } = reg.json;
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    if (typeof fingerprint !== 'string' || !FP_RE.test(fingerprint) || fingerprint !== expectedFp) return null;
    if (!Number.isFinite(expiresAt)) return null;
    const until = Math.min(deadline, expiresAt);

    // 3. 決定を待つ
    for (;;) {
      await sleep(Math.min(cfg.pollIntervalMs, Math.max(0, until - Date.now())));
      if (Date.now() >= until) return null; // 待機上限・期限切れ
      const r = await call(cfg, token, `/api/hook/requests/${id}/poll`, { fingerprint }, until - Date.now());
      if (r.status !== 200 || !isObj(r.json)) return null; // 410 expired 等も含む
      if (r.json.status === 'pending') continue;
      if (
        r.json.status !== 'consumed' ||
        r.json.id !== id ||
        r.json.fingerprint !== expectedFp ||
        (r.json.decision !== 'allow' && r.json.decision !== 'deny')
      ) {
        return null;
      }
      // 4. 適用直前に再検証（ファイルが差し替わっていないこと）
      if (r.json.decision === 'allow' && !classify(input, cfg).valid) return null;
      return r.json.decision;
    }
  } catch {
    return null; // 通信エラー・タイムアウト・不正な JSON
  }
}

function output(decision) {
  if (decision === 'allow') return { hookSpecificOutput: { decision: { behavior: 'allow' } } };
  if (decision === 'deny') return { hookSpecificOutput: { decision: { behavior: 'deny', message: DENY_MESSAGE } } };
  return null;
}

async function main() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return;
  }
  const d = await decide(input, getRelayConfig());
  const out = output(d);
  // 保留中の keep-alive 接続でプロセスが残らないよう、出力後に明示的に終了する。
  if (out) process.stdout.write(JSON.stringify(out), () => process.exit(0));
  else process.exit(0);
}

module.exports = { decide, output, DENY_MESSAGE };

if (require.main === module) {
  main().catch(() => {
    process.exitCode = 0; // stdout 空 + exit 0 = 通常の承認プロンプト
  });
}
