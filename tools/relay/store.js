'use strict';
// 承認要求の状態管理。HTTP には依存しない。時計は注入できる。
//
// 状態遷移:
//   pending -> allowed | denied -> consumed
//   pending | allowed | denied -> expired（expires_at 到達時。延長しない）
// 状態の確認と更新は 1 つの同期処理内で行う（Node は単一スレッドのため、二重承認・二重消費は起きない）。
// 終了済み（consumed / expired）は保持件数と保持期間の上限で削除する。削除後の ID は not_found になる。
const crypto = require('node:crypto');

class RelayError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const ID_RE = /^[0-9a-f]{32}$/;
const FP_RE = /^[0-9a-f]{64}$/;
const SESSION_RE = /^[\x21-\x7e]{1,128}$/;
const ACTIVE = new Set(['pending', 'allowed', 'denied']);

// 要求内容に結び付く指紋。登録時に Hook とサーバーの双方が同じ式で計算する。
function fingerprintOf({ session_id, tool_name, capability, resource }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([session_id, tool_name, capability, resource]))
    .digest('hex');
}

function sameHex(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

class Store {
  constructor(opts) {
    this.now = opts.now || Date.now;
    this.ttlMs = opts.ttlMs;
    this.maxActive = opts.maxActive;
    this.maxFinished = opts.maxFinished;
    this.retentionMs = opts.retentionMs;
    this.target = opts.target; // 承認できる唯一の対象（専用テストファイルの絶対パス）
    this.onEvent = opts.onEvent || (() => {});
    this.map = new Map();
  }

  _emit(type, rec) {
    try {
      this.onEvent(type, { id: rec.id, status: rec.status, decision: rec.decision });
    } catch {
      /* 監査ログの失敗で状態遷移を止めない */
    }
  }

  _finish(rec, status, t) {
    rec.status = status;
    rec.finished_at = t;
  }

  _sweep() {
    const t = this.now();
    let finished = 0;
    for (const rec of this.map.values()) {
      if (ACTIVE.has(rec.status) && t >= rec.expires_at) {
        this._finish(rec, 'expired', t);
        this._emit('expired', rec);
      }
    }
    for (const [id, rec] of this.map) {
      if (rec.finished_at !== undefined && t - rec.finished_at >= this.retentionMs) this.map.delete(id);
    }
    for (const rec of this.map.values()) if (rec.finished_at !== undefined) finished++;
    if (finished > this.maxFinished) {
      for (const [id, rec] of this.map) {
        if (finished <= this.maxFinished) break;
        if (rec.finished_at !== undefined) {
          this.map.delete(id);
          finished--;
        }
      }
    }
  }

  _get(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new RelayError(400, 'bad_id');
    const rec = this.map.get(id);
    if (!rec) throw new RelayError(404, 'not_found');
    return rec;
  }

  register(p) {
    this._sweep();
    // 承認可能な操作は、専用テストファイルに対する read_file(fs_read) のみ。
    if (
      !p ||
      typeof p.session_id !== 'string' ||
      !SESSION_RE.test(p.session_id) ||
      p.tool_name !== 'read_file' ||
      p.capability !== 'fs_read' ||
      typeof p.resource !== 'string' ||
      p.resource !== this.target
    ) {
      throw new RelayError(422, 'unsupported_operation');
    }
    let active = 0;
    for (const r of this.map.values()) if (ACTIVE.has(r.status)) active++;
    if (active >= this.maxActive) throw new RelayError(429, 'too_many_pending');
    const t = this.now();
    const rec = {
      id: crypto.randomBytes(16).toString('hex'),
      session_id: p.session_id,
      tool_name: p.tool_name,
      capability: p.capability,
      resource: p.resource,
      fingerprint: fingerprintOf(p),
      created_at: t,
      expires_at: t + this.ttlMs,
      status: 'pending',
      decision: null,
    };
    this.map.set(rec.id, rec);
    this._emit('registered', rec);
    return { id: rec.id, fingerprint: rec.fingerprint, expires_at: rec.expires_at };
  }

  decide(id, decision) {
    this._sweep();
    const rec = this._get(id);
    if (decision !== 'allow' && decision !== 'deny') throw new RelayError(400, 'bad_decision');
    if (rec.status === 'expired') throw new RelayError(410, 'expired');
    if (rec.status !== 'pending') throw new RelayError(409, 'already_decided');
    rec.status = decision === 'allow' ? 'allowed' : 'denied';
    rec.decision = decision;
    rec.decided_at = this.now();
    this._emit('decided', rec);
    return { id: rec.id, status: rec.status };
  }

  // Hook 用。決定済みなら 1 回だけ決定を返し、consumed にする。
  poll(id, fingerprint) {
    this._sweep();
    const rec = this._get(id);
    if (typeof fingerprint !== 'string' || !FP_RE.test(fingerprint) || !sameHex(fingerprint, rec.fingerprint)) {
      throw new RelayError(422, 'fingerprint_mismatch');
    }
    if (rec.status === 'expired') throw new RelayError(410, 'expired');
    if (rec.status === 'consumed') throw new RelayError(409, 'already_consumed');
    if (rec.status === 'pending') return { status: 'pending' };
    this._finish(rec, 'consumed', this.now());
    this._emit('consumed', rec);
    return { status: 'consumed', decision: rec.decision, id: rec.id, fingerprint: rec.fingerprint };
  }

  // 管理画面用。表示してよい項目だけを返す（ファイル内容は保持しない）。
  view(displayTarget = (r) => r) {
    this._sweep();
    const item = (r) => ({
      id: r.id,
      session: r.session_id.slice(0, 12),
      tool_name: r.tool_name,
      capability: r.capability,
      target: displayTarget(r.resource),
      created_at: r.created_at,
      expires_at: r.expires_at,
      status: r.status,
      decision: r.decision,
    });
    const all = [...this.map.values()];
    const pending = all.filter((r) => r.status === 'pending').map(item);
    const recent = all
      .filter((r) => r.status !== 'pending')
      .sort((a, b) => (b.finished_at || b.decided_at || b.created_at) - (a.finished_at || a.decided_at || a.created_at))
      .slice(0, 20)
      .map(item);
    return { now: this.now(), pending_count: pending.length, pending, recent };
  }

  // ---- Phase 3: G2 用の最小ビュー ----
  // G2 に返すのは、表示に必要な項目だけ（完全な fingerprint、session_id の全体、絶対パスは返さない）。
  // current は最も古い pending 1 件。G2 側はこの ID と fp に固定して操作する。
  g2View(displayTarget = (r) => r) {
    this._sweep();
    const pending = [...this.map.values()].filter((r) => r.status === 'pending').sort((a, b) => a.created_at - b.created_at);
    const t = this.now();
    const first = pending[0];
    return {
      now: t,
      pending_count: pending.length,
      current: first
        ? {
            id: first.id,
            fp: first.fingerprint.slice(0, 8),
            tool_name: first.tool_name,
            target: displayTarget(first.resource),
            waited_ms: Math.max(0, t - first.created_at),
            remaining_ms: Math.max(0, first.expires_at - t),
          }
        : null,
    };
  }
  // G2 が自分で決定した要求の現在の状態。allowed / denied = 中継が受付済み（Hook は未取得）、
  // consumed = Hook が決定を取得済み、expired = 期限切れ、unknown = 削除済みなど。
  // Kiro 側で処理が成功したかどうかは、ここからは分からない。
  statusOf(id) {
    this._sweep();
    const rec = typeof id === 'string' ? this.map.get(id) : undefined;
    return rec ? rec.status : 'unknown';
  }
  // G2 の操作対象の確認。pending で、fp（fingerprint 先頭 8 桁）が一致するときだけ rec を返す。
  g2Check(id, fp) {
    this._sweep();
    const rec = this._get(id);
    if (typeof fp !== 'string' || !/^[0-9a-f]{8}$/.test(fp) || fp !== rec.fingerprint.slice(0, 8)) {
      throw new RelayError(422, 'fingerprint_mismatch');
    }
    if (rec.status === 'expired') throw new RelayError(410, 'expired');
    if (rec.status !== 'pending') throw new RelayError(409, 'already_decided');
    return { id: rec.id, fingerprint: rec.fingerprint, expires_at: rec.expires_at };
  }
  size() {
    return this.map.size;
  }
}

module.exports = { Store, RelayError, fingerprintOf, ID_RE, FP_RE, SESSION_RE };
