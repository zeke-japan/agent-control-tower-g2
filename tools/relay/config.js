'use strict';
// Phase 2 中継サーバーの共有設定。外部ライブラリは使用しない。
// KCT_RELAY_* は自動テスト用の上書き。Kiro から起動される本番の Hook では設定されない前提。
const os = require('node:os');
const path = require('node:path');
const { getConfig } = require('../permission-probe/common');

function envInt(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

// G2 用の追加 Host（Tailscale serve の名前）。ホスト名のみ（ポート・スキーム・ワイルドカード不可）。
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function parseHosts(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  return [...new Set(raw.split(',').map((h) => h.trim().toLowerCase()).filter((h) => HOST_RE.test(h)))].slice(0, 4);
}
function parsePublicUrl(raw) {
  // https://<host> のみ許可（パス・ポート・認証情報なし）。不正なら無視する。
  const m = /^https:\/\/([a-z0-9.-]+)$/i.exec(typeof raw === 'string' ? raw : '');
  return m && HOST_RE.test(m[1].toLowerCase()) ? `https://${m[1].toLowerCase()}` : '';
}
function getRelayConfig(overrides = {}) {
  const base = getConfig(); // root / stateDir / logDir / target（Phase 1 と共通）
  const home = process.env.KCT_PROBE_HOME ? path.resolve(process.env.KCT_PROBE_HOME) : os.homedir();
  return {
    ...base,
    home,
    host: '127.0.0.1', // 固定。変更不可。
    port: envInt('KCT_RELAY_PORT', 47615, 0, 65535),
    // 暫定値: 承認要求の有効期限 120 秒 / Hook timeout 180 秒（Hook 定義側）/ Hook の自己待機上限 125 秒
    requestTtlMs: envInt('KCT_RELAY_TTL_MS', 120000, 100, 3600000),
    hookDeadlineMs: envInt('KCT_RELAY_HOOK_DEADLINE_MS', 125000, 100, 3600000),
    pollIntervalMs: envInt('KCT_RELAY_POLL_MS', 1000, 10, 60000),
    httpTimeoutMs: envInt('KCT_RELAY_HTTP_TIMEOUT_MS', 5000, 50, 60000),
    // リソース上限
    maxActive: 20, // pending + 未消費の決定済み
    maxFinished: 100, // 終了済み（consumed / expired）の保持件数
    retentionMs: 24 * 60 * 60 * 1000, // 終了済みの保持期間
    bodyMax: 4096,
    auditMaxBytes: 1024 * 1024, // 超えたら .1 へ退避（最大 2 ファイル）
    hookTokenFile: path.join(base.stateDir, 'relay-hook-token'),
    auditFile: path.join(base.logDir, 'relay-audit.jsonl'),
    // ---- Phase 3: G2 連携（既定で無効。KCT_G2=1 のときだけ有効）----
    // G2 専用のループバックリスナー。既存の 47615（Hook / admin 専用）とは別のポートで、Hook API と admin API を提供しない。
    g2Enabled: process.env.KCT_G2 === '1',
    g2Host: '127.0.0.1', // 固定。変更不可。
    g2Port: envInt('KCT_G2_PORT', 47616, 0, 65535),
    g2AllowedHosts: parseHosts(process.env.KCT_G2_ALLOWED_HOSTS), // 例: mac.tailnet-name.ts.net
    g2PublicUrl: parsePublicUrl(process.env.KCT_G2_PUBLIC_URL), // 例: https://mac.tailnet-name.ts.net
    g2PairTtlMs: 120000, // ペアリングコードの有効期限（1 回限り）
    g2SessionTtlMs: 4 * 60 * 60 * 1000, // G2 セッションの有効期限（メモリのみ）
    g2NonceTtlMs: 30000, // Allow ナンスの有効期限（承認要求の残り時間を超えない）
    g2MaxCodes: 3,
    g2MaxSessions: 3,
    g2PairFailLimit: 10, // 失敗回数の上限（g2PairFailWindowMs 内）
    g2PairFailWindowMs: 60000,
    g2DistDir: path.resolve(__dirname, '..', '..', 'apps', 'g2', 'dist'),
    g2MaxAssetBytes: 5 * 1024 * 1024,
    ...overrides,
  };
}

module.exports = { getRelayConfig };
