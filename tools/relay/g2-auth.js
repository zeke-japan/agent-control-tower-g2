'use strict';
// Phase 3: G2 用の認証状態（ペアリングコード、セッション、Allow ナンス）。メモリのみ。HTTP には依存しない。
//
// - ペアリングコード: 1 回限り・短命。件数上限あり。失敗回数にも上限（総当たり対策）。
// - セッション: コードと引き換えに発行。有効期限あり。件数上限あり。中継を再起動すると失効する。
// - Allow ナンス: セッション・request ID・要求の fingerprint・操作（allow）に紐付く 1 回限りの値。
//   「人間の操作の証明」ではなく、状態遷移の順序（intent → 確定）と再利用防止のための仕組み。
//   終了したナンスは、ハッシュと終了理由だけをセッションごとに短期間保持する（件数・期間に上限）。
//   これにより、Allow の拒否理由（期限切れ・使用済み・置換・取消・紐付け不一致・不明）を監査ログで区別できる。
// トークン類は SHA-256 のハッシュでのみ保持し、平文を保持・記録しない。
const crypto = require('node:crypto');
const { RelayError } = require('./store');
const HEX64 = /^[0-9a-f]{64}$/;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const NONCE_HISTORY_MAX = 8; // セッションごとに保持する終了済みナンスの件数
const NONCE_HISTORY_TTL_MS = 10 * 60 * 1000; // 終了済みナンスの保持期間
// 終了理由 → consumeNonce の戻り値
const HISTORY_REASON = { expired: 'nonce_expired', used: 'nonce_already_used', replaced: 'nonce_replaced', cancelled: 'nonce_cancelled', burned: 'nonce_binding_mismatch' };
class G2Auth {
  constructor(opts) {
    this.now = opts.now || Date.now;
    this.random = opts.random || ((n) => crypto.randomBytes(n).toString('hex'));
    this.pairTtlMs = opts.pairTtlMs;
    this.sessionTtlMs = opts.sessionTtlMs;
    this.nonceTtlMs = opts.nonceTtlMs;
    this.maxCodes = opts.maxCodes;
    this.maxSessions = opts.maxSessions;
    this.failLimit = opts.failLimit;
    this.failWindowMs = opts.failWindowMs;
    this.onEvent = opts.onEvent || (() => {});
    this.codes = new Map(); // codeHash -> { expires }
    this.sessions = new Map(); // tokenHash -> session
    this.fails = []; // 失敗時刻（窓内のみ）
  }
  _emit(ev, fields = {}) {
    try {
      this.onEvent(ev, fields);
    } catch {
      /* 監査の失敗で止めない */
    }
  }
  _sweep() {
    const t = this.now();
    for (const [h, c] of this.codes) if (t >= c.expires) this.codes.delete(h);
    for (const [h, s] of this.sessions) if (t >= s.expires) this.sessions.delete(h);
    for (const s of this.sessions.values()) {
      if (s.nonce && t >= s.nonce.expires) this._retire(s, 'expired', t); // 境界（ちょうど期限）は期限切れ
      s.history = s.history.filter((h) => t - h.at < NONCE_HISTORY_TTL_MS);
    }
    this.fails = this.fails.filter((f) => t - f < this.failWindowMs);
  }
  // 有効なナンスを終了させ、ハッシュと理由だけを履歴に残す。
  _retire(session, state, t = this.now()) {
    if (!session.nonce) return;
    session.history.push({ hash: session.nonce.hash, state, at: t });
    if (session.history.length > NONCE_HISTORY_MAX) session.history.splice(0, session.history.length - NONCE_HISTORY_MAX);
    session.nonce = null;
  }
  // admin 用。コードの平文はここでのみ返す。
  issuePairingCode() {
    this._sweep();
    const code = this.random(32);
    while (this.codes.size >= this.maxCodes) this.codes.delete(this.codes.keys().next().value); // 古いものから破棄
    const expires = this.now() + this.pairTtlMs;
    this.codes.set(sha(code), { expires });
    this._emit('g2_pair_issued');
    return { code, expires_at: expires };
  }
  // コードを 1 回だけ受け付ける。成功時はセッショントークン（平文）を返す。
  pair(code) {
    this._sweep();
    if (this.fails.length >= this.failLimit) throw new RelayError(429, 'too_many_attempts');
    const h = typeof code === 'string' && HEX64.test(code) ? sha(code) : null;
    const entry = h ? this.codes.get(h) : null;
    if (!entry) {
      this.fails.push(this.now());
      this._emit('g2_pair_failed');
      throw new RelayError(401, 'bad_pairing_code');
    }
    this.codes.delete(h); // 1 回限り
    while (this.sessions.size >= this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
    const token = this.random(32);
    const created = this.now();
    const session = { sid: sha(token).slice(0, 8), created, expires: created + this.sessionTtlMs, nonce: null, history: [], last: null };
    this.sessions.set(sha(token), session);
    this._emit('g2_paired', { sid: session.sid });
    return { token, session, expires_in_ms: this.sessionTtlMs };
  }
  authenticate(token) {
    this._sweep();
    if (typeof token !== 'string' || !HEX64.test(token)) return null;
    return this.sessions.get(sha(token)) || null;
  }
  // allow-intent。セッションごとに 1 つだけ保持する（新しい intent は古いものを置換する）。
  // 有効期限は nonceTtlMs と、承認要求の残り時間（ttlMs）の短い方。要求の期限を超えない。
  issueNonce(session, requestId, fingerprint, ttlMs) {
    this._sweep();
    const ttl = Math.min(this.nonceTtlMs, ttlMs);
    if (!(ttl > 0)) throw new RelayError(410, 'expired');
    this._retire(session, 'replaced');
    const nonce = this.random(32);
    const expires = this.now() + ttl;
    session.nonce = { hash: sha(nonce), requestId, fingerprint, expires };
    this._emit('g2_intent', { sid: session.sid, id: requestId, ttl_ms: ttl });
    return { nonce, expires_in_ms: ttl };
  }
  // ナンスの検証と消費（1 回限り）。戻り値は 'ok' または拒否理由:
  //   nonce_malformed / nonce_expired / nonce_already_used / nonce_replaced / nonce_cancelled /
  //   nonce_binding_mismatch（別の要求・fingerprint。そのナンスは破棄する）/ nonce_unknown
  // 当て推量（nonce_unknown）では、セッションの有効なナンスを壊さない。
  consumeNonce(session, nonce, requestId, fingerprint) {
    this._sweep(); // 期限に達したナンスはここで期限切れとして履歴へ移る
    if (typeof nonce !== 'string' || !HEX64.test(nonce)) return 'nonce_malformed';
    const h = sha(nonce);
    const n = session.nonce;
    if (n && sameHash(h, n.hash)) {
      if (n.requestId !== requestId || n.fingerprint !== fingerprint) {
        this._retire(session, 'burned');
        return 'nonce_binding_mismatch';
      }
      this._retire(session, 'used');
      return 'ok';
    }
    for (let i = session.history.length - 1; i >= 0; i--) {
      if (sameHash(h, session.history[i].hash)) return HISTORY_REASON[session.history[i].state] || 'nonce_unknown';
    }
    return 'nonce_unknown';
  }
  cancelNonce(session) {
    const had = !!session.nonce;
    this._retire(session, 'cancelled');
    return had;
  }
  revokeAll() {
    const n = this.sessions.size;
    this.sessions.clear();
    this.codes.clear();
    this._emit('g2_revoked');
    return n;
  }
  counts() {
    this._sweep();
    return { codes: this.codes.size, sessions: this.sessions.size };
  }
}
module.exports = { G2Auth };
