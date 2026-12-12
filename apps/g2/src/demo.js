// デモ用クライアント（通信なし・メモリのみ）。実クライアントと同じインターフェースで、デモ用の要求を 1 件だけ作る。
// fetch・ストレージ・タイマーは使わない。ナンスと期限の扱いは実際の中継と同じ（allow は intent のナンスが必須、30 秒、1 回限り）。
import { ApiError } from './client.js';
export const DEMO_REQUEST_MS = 120000;
export const DEMO_NONCE_MS = 30000;
const hex = (n) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
export function createDemoClient({ now = () => performance.now() } = {}) {
  const startedAt = now();
  const id = `demo${hex(14)}`; // 32 文字
  const fp = hex(4);
  let nonce = null; // { value, until }
  let decided = null; // { decision, at }
  const elapsed = () => now() - startedAt;
  const remaining = () => DEMO_REQUEST_MS - elapsed();
  function check(rid, rfp) {
    if (rid !== id) throw new ApiError(404);
    if (rfp !== undefined && rfp !== fp) throw new ApiError(422);
    if (decided) throw new ApiError(409);
    if (remaining() <= 0) throw new ApiError(410);
  }
  return {
    mode: 'demo',
    hasSession: () => true,
    label: () => 'DEMO',
    async state() {
      if (decided) {
        return { pending_count: 0, current: null, last: { id, decision: decided.decision, status: 'consumed', ago_ms: Math.max(0, now() - decided.at) }, notices: [], label: 'DEMO', session_remaining_ms: 3600000, demo: true };
      }
      const left = remaining();
      if (left <= 0) return { pending_count: 0, current: null, last: { id, decision: null, status: 'expired', ago_ms: -left }, notices: [], label: 'DEMO', session_remaining_ms: 3600000, demo: true };
      return {
        pending_count: 1,
        current: { id, fp, tool_name: 'read_file', target: '~/demo/notes.txt', waited_ms: elapsed(), remaining_ms: left, test: false },
        last: null,
        notices: [],
        label: 'DEMO',
        session_remaining_ms: 3600000,
        demo: true,
      };
    },
    async intent(rid, rfp) {
      check(rid, rfp);
      nonce = { value: `demo${hex(30)}`, until: now() + Math.min(DEMO_NONCE_MS, remaining()) };
      return { nonce: nonce.value, expires_in_ms: nonce.until - now() };
    },
    async cancel(rid) {
      if (rid === id) nonce = null;
      return { ok: true };
    },
    async decide(rid, rfp, decision, given) {
      check(rid, rfp);
      if (decision !== 'allow' && decision !== 'deny') throw new ApiError(400);
      if (decision === 'allow') {
        const n = nonce;
        nonce = null; // 成否にかかわらず 1 回限り
        if (!n || typeof given !== 'string' || given !== n.value) throw new ApiError(403, 'confirmation_required');
        if (now() >= n.until) throw new ApiError(403, 'confirmation_expired');
      }
      decided = { decision, at: now() };
      nonce = null;
      return { id, status: 'consumed' };
    },
    async defer(rid, rfp) {
      check(rid, rfp);
      decided = { decision: 'defer', at: now() };
      nonce = null;
      return { ok: true };
    },
    clear: async () => {},
  };
}
