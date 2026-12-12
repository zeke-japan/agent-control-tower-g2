'use strict';
// Business logic of the cloud relay. Storage-agnostic (MemoryStore for tests / local server, DynamoStore on AWS).
// Single table. Every item of an account lives under pk = ACC#<accountId>; the account is always taken from the
// authenticated token, never from input. Every state change is one conditional write or one atomic transaction,
// so "first valid decision wins" holds between the PC (Hook / Kiro prompt) and G2, and the nonce is used once.
const { ConditionFailed } = require('./conditions');
const T = require('./tokens');
const { reverifyClaimRemote } = require('./vendor/policy');

const C = {
  REQ_TTL_MS: 120000, // approval request lifetime (not extended)
  NONCE_TTL_MS: 30000, // Allow confirmation window (never beyond the request)
  LIVE_MS: 5000, // a request whose Hook stopped polling for this long is "not waiting"
  G2_ACTIVE_MS: 10000, // G2 counts as active if it read state this recently
  CODE_TTL_MS: 10 * 60 * 1000,
  UNPAIRED_ACCOUNT_TTL_S: 24 * 3600,
  G2_TOKEN_TTL_MS: 90 * 24 * 3600 * 1000,
  MAX_ACTIVE: 20,
  NOTICE_TTL_MS: 30 * 60 * 1000,
  NOTIFY_TTL_MS: 30 * 60 * 1000, // longest lifetime of a queued glasses notification (approval, test)
  // Per kind: a turn-end notification is only useful shortly after the turn (it replaces older ones, see queueNotification).
  NOTIFY_TTL_BY_KIND_MS: { approval: 10 * 60 * 1000, turn: 5 * 60 * 1000, test: 30 * 60 * 1000 },
  RECIPIENT_TTL_S: 90 * 24 * 3600,
  RETAIN_S: 600, // finished requests are deleted by TTL after 10 min
  SETUP_PER_IP_HOUR: 5,
  PAIR_FAIL_PER_IP_MIN: 10,
  PC_WRITES_PER_MIN: 120, // per account: register / notice / turn-end / test notification / new pairing code
  G2_TOKEN_EXTEND_BELOW_MS: 60 * 24 * 3600 * 1000, // slide the 90-day phone token when it gets this old
  MAX_NOTIFY_QUEUE: 20,
  MAX_RECIPIENTS: 3,
};
class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const TAG = /^[0-9a-f]{8}$/;
const acc = (a) => `ACC#${a}`;
const sec = (ms) => Math.floor(ms / 1000);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const safeName = (s) => (typeof s === 'string' && /^[A-Za-z0-9_.@/:-]{1,64}$/.test(s) ? s : 'unknown');
const safeReasons = (r) => (Array.isArray(r) ? r.filter((x) => typeof x === 'string' && /^[a-z_]{1,40}$/.test(x)).slice(0, 4) : []);
const KINDS = new Set(['read', 'shell', 'write', 'test', 'list', 'fetch', 'search', 'mcp', 'subagent', 'skill', 'power', 'unknown']);

function createDomain({ store, now = Date.now }) {
  // ---- helpers ----
  async function counterLimit(pk, limit, ttlS) {
    try {
      await store.update(pk, 'N', { add: { n: 1 }, setIfNotExists: { ttl: sec(now()) + ttlS } }, [['n', '<', limit]]);
    } catch (e) {
      if (e instanceof ConditionFailed) {
        // attribute absent counts as below the limit only on first write; retry once without the condition race
        const cur = await store.get(pk, 'N');
        if (!cur) {
          await store.update(pk, 'N', { add: { n: 1 }, setIfNotExists: { ttl: sec(now()) + ttlS } });
          return;
        }
        throw new ApiError(429, 'too_many_requests');
      }
      throw e;
    }
  }
  async function auth(token, scope) {
    if (T.tokenScope(token) !== scope) throw new ApiError(401, 'unauthorized');
    const n = now();
    const t = await store.get(`TOK#${T.sha256(token)}`, 'TOK');
    // Past its hard expiry or its storage TTL (DynamoDB deletes expired items only some time later) → unusable now.
    if (!t || t.scope !== scope || (t.expires && t.expires <= n) || !ttlLive(t, n)) throw new ApiError(401, 'unauthorized');
    // A token is only valid while its account exists (an expired unpaired or deleted account leaves no usable token).
    if (!ttlLive(await store.get(acc(t.account), 'META'), n)) throw new ApiError(401, 'unauthorized');
    return t; // { pk, account, scope, device, expires }
  }
  // ttlMs: hard expiry (auth fails after it). cleanupS: only a storage TTL for unpaired accounts (removed on pairing).
  async function putToken(scope, account, device, ttlMs, cleanupS) {
    const token = T.newToken(scope);
    const item = { pk: `TOK#${T.sha256(token)}`, sk: 'TOK', account, scope, device, created: now() };
    const dev = { pk: acc(account), sk: `DEV#${scope}#${device}`, token_hash: T.sha256(token), scope, created: now() };
    if (ttlMs) {
      item.expires = now() + ttlMs;
      item.ttl = sec(item.expires);
    } else if (cleanupS) {
      item.ttl = sec(now()) + cleanupS;
      dev.ttl = item.ttl;
    }
    await store.put(item, [['pk', 'not_exists']]);
    await store.put(dev);
    return token;
  }
  // Remove a global recipient binding only if it still belongs to this account (a phone may have moved to another one).
  async function delOwnRecipient(account, rh, extra = []) {
    await store.del(`RCPT#${rh}`, 'RCPT', [['account', '=', account], ...extra]).catch(ignoreConflict);
  }
  function ignoreConflict(e) {
    if (!(e instanceof ConditionFailed)) throw e;
  }
  // ---- pairing state, derived from live tokens (never from stored flags, never waiting for the DynamoDB TTL) ----
  // A phone is paired while its phone token exists, belongs to the account and has not reached its hard expiry.
  const liveTok = (tk, account, n) => !!(tk && tk.account === account && tk.scope === 'g2' && (!tk.expires || tk.expires > n));
  const ttlLive = (it, n) => !!it && (!it.ttl || it.ttl > sec(n));
  async function deviceLive(account, device, n = now()) {
    const d = await store.get(acc(account), `DEV#g2#${device}`);
    return !!(d && d.token_hash) && liveTok(await store.get(`TOK#${d.token_hash}`, 'TOK'), account, n);
  }
  async function liveDevices(account, n = now()) {
    const out = new Set();
    for (const d of await store.query(acc(account), 'DEV#g2#')) {
      if (d.token_hash && liveTok(await store.get(`TOK#${d.token_hash}`, 'TOK'), account, n)) out.add(d.sk.slice('DEV#g2#'.length));
    }
    return out;
  }
  // A global recipient binding delivers only while it is unexpired and its phone is still paired. Bindings carry the
  // device of the Widget key that wrote them; bindings written before 0.2.2 carry none and count while the account
  // still has any paired phone (they gain a device on the phone's next Widget load).
  async function bindingLive(rc, n = now(), devices = null) {
    if (!ttlLive(rc, n)) return false;
    if (rc.device) return devices ? devices.has(rc.device) : deviceLive(rc.account, rc.device, n);
    return (devices || (await liveDevices(rc.account, n))).size > 0;
  }
  async function accountWriteLimit(account) {
    await counterLimit(`RATE#acct#${T.sha256(`rate:${account}`)}#${Math.floor(now() / 60000)}`, C.PC_WRITES_PER_MIN, 120); // hashed: no account id left after deletion
  }
  async function newCode(account) {
    const code = T.newPairingCode();
    const norm = T.normalizeCode(code);
    await store.put({ pk: `CODE#${T.sha256(norm)}`, sk: 'CODE', account, expires: now() + C.CODE_TTL_MS, ttl: sec(now() + C.CODE_TTL_MS) });
    return code;
  }
  async function meta(account) {
    return store.get(acc(account), 'META');
  }
  async function telemetry(account, field) {
    // Funnel timestamps only, only with consent (META.telemetry). No content.
    const m = await meta(account);
    if (m && m.telemetry) await store.update(acc(account), 'META', { setIfNotExists: { [field]: now() } });
  }
  // Glasses notifications (Even App notify protocol).
  //  - Texts are fixed and generic. No title: the glasses already show the app name as the source.
  //  - A queued notification is "offered" when /v1/notify returns it, and "acknowledged" when its id comes back in
  //    receivedIds; only acknowledgment (or expiry, or the rules below) removes it. Offering alone changes nothing.
  //  - Only the newest turn-end notification is kept (a new turn end replaces unacknowledged older ones), and it lives
  //    5 minutes. Approval notifications of a session are removed when that session's turn ends (the approval was
  //    resolved on the PC), whether or not they were offered.
  //  - Every removal deletes exact keys read just before; removing an item that an acknowledgment already removed is a
  //    no-op, so concurrent acknowledgments never cause another notification to be deleted.
  // An approval waiting on the PC is resolved there; ACT cannot observe the PC decision itself (no Hook runs after
  // Kiro's own prompt). It uses only signals it does observe: the session's next permission request (Kiro asks one
  // at a time, so the previous prompt was answered), the session's turn end, and expiry (10 minutes).
  async function resolveSessionApprovals(account, tag) {
    if (!tag) return;
    for (const nt of await store.query(acc(account), 'NTC#')) {
      if (nt.state === 'waiting_on_pc' && nt.session_tag === tag) await store.update(nt.pk, nt.sk, { set: { state: 'past' } }).catch(() => {});
    }
    for (const q of await store.query(acc(account), 'NTF#')) if (q.kind === 'approval' && q.session_tag === tag) await store.del(q.pk, q.sk);
  }
  const NOTIFY_TEXT = { approval: 'Kiro: Approval needed', turn: 'Kiro: Turn ended', test: 'ACT: Test notification' };
  const notifyTtl = (kind) => C.NOTIFY_TTL_BY_KIND_MS[kind] || C.NOTIFY_TTL_MS;
  async function queueNotification(account, kind, session_tag) {
    const id = `${kind}-${T.newId().slice(0, 12)}`;
    if (kind === 'turn') {
      for (const old of await store.query(acc(account), 'NTF#')) if (old.kind === 'turn') await store.del(old.pk, old.sk);
    }
    const n = now();
    await store.put({
      pk: acc(account), sk: `NTF#${String(n).padStart(15, '0')}#${id}`, id, kind, description: NOTIFY_TEXT[kind],
      session_tag: session_tag || null, created: n, ttl: sec(n + notifyTtl(kind)),
    });
    const q = await store.query(acc(account), 'NTF#'); // oldest first
    for (const old of q.slice(0, Math.max(0, q.length - C.MAX_NOTIFY_QUEUE))) await store.del(old.pk, old.sk);
    return id;
  }
  const liveReq = (r, t) => r.status === 'pending' && r.expires_at > t && r.last_seen > t - C.LIVE_MS;

  // ---- setup / pairing ----
  async function setup({ ip, body }) {
    await counterLimit(`RATE#setup#${T.sha256(ip || '-')}#${Math.floor(now() / 3600000)}`, C.SETUP_PER_IP_HOUR, 3600);
    const account = T.newId();
    const label = T.labelFor(account);
    const telemetryOk = !!(isObj(body) && body.telemetry === true);
    await store.put({ pk: acc(account), sk: 'META', created: now(), label, paired: false, telemetry: telemetryOk, ttl: sec(now()) + C.UNPAIRED_ACCOUNT_TTL_S }, [['pk', 'not_exists']]);
    const pc_token = await putToken('pc', account, 'pc1', null, C.UNPAIRED_ACCOUNT_TTL_S);
    const pairing_code = await newCode(account);
    await telemetry(account, 'setup_at');
    return { status: 201, body: { account_id: account, pc_token, pairing_code, pairing_expires_in_ms: C.CODE_TTL_MS, label } };
  }
  async function pcPairingCode({ token }) {
    const t = await auth(token, 'pc');
    await accountWriteLimit(t.account);
    const m = await meta(t.account);
    return { status: 201, body: { pairing_code: await newCode(t.account), pairing_expires_in_ms: C.CODE_TTL_MS, label: m.label } };
  }
  async function pair({ ip, body }) {
    const norm = T.normalizeCode(isObj(body) ? body.code : null);
    const failKey = `RATE#pairfail#${T.sha256(ip || '-')}#${Math.floor(now() / 60000)}`;
    const fails = await store.get(failKey, 'N');
    if (fails && fails.n >= C.PAIR_FAIL_PER_IP_MIN) throw new ApiError(429, 'too_many_attempts');
    const fail = async () => {
      await store.update(failKey, 'N', { add: { n: 1 }, setIfNotExists: { ttl: sec(now()) + 120 } });
      throw new ApiError(401, 'bad_pairing_code');
    };
    if (!norm) return fail();
    let code;
    try {
      code = await store.del(`CODE#${T.sha256(norm)}`, 'CODE', [['pk', 'exists'], ['expires', '>', now()]]); // single use
    } catch (e) {
      if (e instanceof ConditionFailed) return fail();
      throw e;
    }
    const account = code.account;
    const device = T.newId().slice(0, 8);
    const g2_token = await putToken('g2', account, device, C.G2_TOKEN_TTL_MS);
    const widget_key = await putToken('wk', account, device, C.G2_TOKEN_TTL_MS);
    const m = await store.update(acc(account), 'META', { set: { paired: true }, remove: ['ttl'] }, [['pk', 'exists']]);
    // The account is now in use: its PC token and device records no longer expire with the unpaired account.
    for (const d of await store.query(acc(account), 'DEV#pc#')) {
      if (d.ttl) {
        await store.update(d.pk, d.sk, { remove: ['ttl'] });
        await store.update(`TOK#${d.token_hash}`, 'TOK', { remove: ['ttl'] }, [['pk', 'exists']]).catch(() => {});
      }
    }
    await telemetry(account, 'paired_at');
    return { status: 200, body: { g2_token, widget_key, label: m.label } };
  }
  async function pcStatus({ token }) {
    const t = await auth(token, 'pc');
    const m = await meta(t.account);
    const reqs = await store.query(acc(t.account), 'REQ#');
    const n = now();
    // Derived from live tokens and bindings (META.paired / META.widget_bound are history only: Disconnect leaves them).
    const devices = await liveDevices(t.account, n);
    let widgetBound = false;
    if (devices.size) {
      for (const r of await store.query(acc(t.account), 'RCPT#')) {
        if (!ttlLive(r, n)) continue;
        const g = await store.get(`RCPT#${r.sk.slice(5)}`, 'RCPT');
        if (g && g.account === t.account && (await bindingLive(g, n, devices))) {
          widgetBound = true;
          break;
        }
      }
    }
    return {
      status: 200,
      body: {
        paired: devices.size > 0,
        g2_last_seen_ms_ago: m.g2_seen ? n - m.g2_seen : null,
        g2_active: !!(m.g2_seen && n - m.g2_seen < C.G2_ACTIVE_MS),
        widget_bound: widgetBound,
        notify_seen_ms_ago: m.notify_seen ? n - m.notify_seen : null,
        pending_count: reqs.filter((r) => liveReq(r, n)).length,
        label: m.label,
      },
    };
  }
  async function deleteAccount({ token }) {
    const t = await auth(token, 'pc');
    const items = await store.query(acc(t.account));
    for (const it of items) {
      if (it.sk.startsWith('DEV#') && it.token_hash) await store.del(`TOK#${it.token_hash}`, 'TOK');
      if (it.sk.startsWith('RCPT#')) await delOwnRecipient(t.account, it.sk.slice(5));
    }
    for (const it of items) await store.del(it.pk, it.sk);
    return { status: 200, body: { deleted: true } };
  }

  // ---- Hook ----
  async function register({ token, body }) {
    const t = await auth(token, 'pc');
    await accountWriteLimit(t.account);
    if (!isObj(body) || !HEX64.test(body.identity || '') || !['A', 'B'].includes(body.tier)) throw new ApiError(400, 'bad_request');
    const v = reverifyClaimRemote(body.tier, body.claim); // never raises the tier
    if (v.tier === 'C') throw new ApiError(422, 'claim_rejected');
    const test = body.test === true;
    if (test !== (body.claim.kind === 'test')) throw new ApiError(400, 'bad_request');
    const session_tag = TAG.test(body.session_tag || '') ? body.session_tag : null;
    const n = now();
    const existing = await store.query(acc(t.account), 'REQ#');
    if (existing.filter((r) => r.status === 'pending' && r.expires_at > n).length >= C.MAX_ACTIVE) throw new ApiError(429, 'too_many_pending');
    const id = T.newId();
    const item = {
      pk: acc(t.account), sk: `REQ#${id}`, id, fp: body.identity, tier: v.tier, kind: body.claim.kind, display: body.claim.display,
      test, session_tag, status: 'pending', created: n, expires_at: n + C.REQ_TTL_MS, last_seen: n, ttl: sec(n + C.REQ_TTL_MS) + C.RETAIN_S,
    };
    await store.put(item, [['pk', 'not_exists']]);
    if (!test) await resolveSessionApprovals(t.account, session_tag); // the session's previous prompt was answered
    const m = await meta(t.account);
    if (!test) await telemetry(t.account, 'first_request_at');
    return { status: 201, body: { id, fp: item.fp, tier: v.tier, expires_in_ms: C.REQ_TTL_MS, g2_active: !!(m.g2_seen && n - m.g2_seen < C.G2_ACTIVE_MS) } };
  }
  async function getReqFor(account, id, fp) {
    if (!HEX32.test(id || '')) throw new ApiError(400, 'bad_id');
    const r = await store.get(acc(account), `REQ#${id}`);
    if (!r) throw new ApiError(404, 'not_found');
    if (typeof fp !== 'string' || fp !== r.fp) throw new ApiError(422, 'fingerprint_mismatch');
    return r;
  }
  async function poll({ token, id, body }) {
    const t = await auth(token, 'pc');
    const r = await getReqFor(t.account, id, isObj(body) ? body.fp : null);
    const n = now();
    if (r.status === 'consumed') throw new ApiError(409, 'already_consumed');
    if (r.expires_at <= n || r.status === 'withdrawn') throw new ApiError(410, 'expired');
    if (r.status === 'deferred') return { status: 200, body: { status: 'deferred' } };
    if (r.status === 'pending') {
      try {
        await store.update(acc(t.account), r.sk, { set: { last_seen: n } }, [['status', '=', 'pending']]);
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
        return poll({ token, id, body }); // decided meanwhile: re-read
      }
      // approver_active: an approving device (the app on G2 or on the phone) read state within G2_ACTIVE_MS.
      // The Hook hands the request to the PC when it stays false (app closed, backgrounded or offline).
      const m = await store.get(acc(t.account), 'META');
      return { status: 200, body: { status: 'pending', approver_active: !!(m && m.g2_seen && n - m.g2_seen < C.G2_ACTIVE_MS) } };
    }
    // allowed / denied → consume once
    try {
      await store.update(acc(t.account), r.sk, { set: { status: 'consumed', consumed_at: n } }, [['status', 'in', ['allowed', 'denied']], ['fp', '=', r.fp]]);
    } catch (e) {
      if (e instanceof ConditionFailed) throw new ApiError(409, 'already_consumed');
      throw e;
    }
    if (!r.test) await telemetry(t.account, r.decision === 'allow' ? 'first_allow_at' : 'first_decision_at');
    return { status: 200, body: { status: 'consumed', decision: r.decision, id: r.id, fp: r.fp } };
  }
  async function withdraw({ token, id, body }) {
    const t = await auth(token, 'pc');
    const r = await getReqFor(t.account, id, isObj(body) ? body.fp : null);
    try {
      await store.update(acc(t.account), r.sk, { set: { status: 'withdrawn' } }, [['status', 'in', ['pending', 'deferred']]]);
    } catch (e) {
      if (!(e instanceof ConditionFailed)) throw e;
    }
    return { status: 200, body: { ok: true } };
  }
  async function notice({ token, body }) {
    const t = await auth(token, 'pc');
    await accountWriteLimit(t.account);
    if (!isObj(body) || !['A', 'B', 'C'].includes(body.tier)) throw new ApiError(400, 'bad_request');
    let display = null;
    if (body.tier !== 'C' && typeof body.display === 'string') {
      const v = reverifyClaimRemote(body.tier, { kind: KINDS.has(body.kind) && ['read', 'shell', 'write'].includes(body.kind) ? body.kind : 'unknown', display: body.display });
      if (v.tier !== 'C') display = body.display;
    }
    const sessionTag = TAG.test(body.session_tag || '') ? body.session_tag : null;
    await resolveSessionApprovals(t.account, sessionTag); // a new prompt in this session: the previous one was answered
    const id = T.newId();
    const n = now();
    await store.put({
      pk: acc(t.account), sk: `NTC#${String(n).padStart(15, '0')}#${id}`, id, kind: KINDS.has(body.kind) ? body.kind : 'unknown',
      tool: safeName(body.tool), reasons: safeReasons(body.reasons), display, state: 'waiting_on_pc',
      session_tag: TAG.test(body.session_tag || '') ? body.session_tag : null, created: n, ttl: sec(n + C.NOTICE_TTL_MS),
    });
    await queueNotification(t.account, 'approval', sessionTag);
    return { status: 201, body: { id } };
  }
  async function turnEnd({ token, body }) {
    const t = await auth(token, 'pc');
    await accountWriteLimit(t.account);
    const tag = isObj(body) && TAG.test(body.session_tag || '') ? body.session_tag : null;
    for (const nt of await store.query(acc(t.account), 'NTC#')) {
      if (nt.state === 'waiting_on_pc' && (!tag || nt.session_tag === tag)) await store.update(nt.pk, nt.sk, { set: { state: 'past' } });
    }
    // The session's turn ended, so its approvals were resolved on the PC: drop their notifications (offered or not).
    for (const q of await store.query(acc(t.account), 'NTF#')) {
      if (q.kind === 'approval' && (!tag || q.session_tag === tag)) await store.del(q.pk, q.sk);
    }
    await queueNotification(t.account, 'turn', tag);
    return { status: 200, body: { ok: true } };
  }

  // ---- G2 ----
  async function g2Session(t) {
    // Refresh liveness (for g2_active) at most every 2 s to limit writes; extend the token when it gets old.
    const n = now();
    const m = await meta(t.account);
    if (!m.g2_seen || n - m.g2_seen > 2000) await store.update(acc(t.account), 'META', { set: { g2_seen: n } });
    if (t.expires && t.expires - n < C.G2_TOKEN_EXTEND_BELOW_MS) {
      // Sliding expiry: a phone in regular use never has to pair again.
      const expires = n + C.G2_TOKEN_TTL_MS;
      await store.update(t.pk, 'TOK', { set: { expires, ttl: sec(expires) } }, [['pk', 'exists']]).catch(() => {});
    }
    return m;
  }
  async function g2State({ token }) {
    const t = await auth(token, 'g2');
    const m = await g2Session(t);
    const n = now();
    const reqs = (await store.query(acc(t.account), 'REQ#')).sort((a, b) => a.created - b.created);
    const live = reqs.filter((r) => liveReq(r, n));
    const first = live[0];
    const mine = reqs.filter((r) => r.decided_by === t.device).sort((a, b) => (b.decided_at || 0) - (a.decided_at || 0))[0];
    const notices = (await store.query(acc(t.account), 'NTC#'))
      .filter((x) => n - x.created < C.NOTICE_TTL_MS)
      .sort((a, b) => b.created - a.created)
      .slice(0, 5)
      .map((x) => ({ id: x.id, kind: x.kind, display: x.display || undefined, age_ms: n - x.created, state: x.state }));
    return {
      status: 200,
      body: {
        pending_count: live.length,
        current: first
          ? { id: first.id, fp: first.fp.slice(0, 8), tool_name: first.kind === 'test' ? 'test' : first.kind === 'read' ? 'read_file' : first.kind, target: first.display, waited_ms: n - first.created, remaining_ms: Math.max(0, first.expires_at - n), test: first.test }
          : null,
        last: mine ? { id: mine.id, decision: mine.decision, status: mine.status === 'pending' ? 'unknown' : mine.status, expired: mine.expires_at <= n, ago_ms: n - mine.decided_at } : null,
        notices,
        label: m.label,
        session_remaining_ms: t.expires ? t.expires - n : null,
      },
    };
  }
  async function liveReqFor(t, id, fp8) {
    if (!HEX32.test(id || '')) throw new ApiError(400, 'bad_id');
    const r = await store.get(acc(t.account), `REQ#${id}`);
    if (!r) throw new ApiError(404, 'not_found');
    if (typeof fp8 !== 'string' || !/^[0-9a-f]{8}$/.test(fp8) || fp8 !== r.fp.slice(0, 8)) throw new ApiError(422, 'fingerprint_mismatch');
    const n = now();
    if (r.expires_at <= n || r.status === 'withdrawn') throw new ApiError(410, 'expired');
    if (r.status !== 'pending') throw new ApiError(409, 'already_decided');
    if (r.last_seen <= n - C.LIVE_MS) throw new ApiError(410, 'not_waiting');
    return r;
  }
  const decideConds = (r, n) => [['status', '=', 'pending'], ['expires_at', '>', n], ['last_seen', '>', n - C.LIVE_MS], ['fp', '=', r.fp]];
  async function explainFailure(t, id) {
    const r = await store.get(acc(t.account), `REQ#${id}`);
    const n = now();
    if (!r) return new ApiError(404, 'not_found');
    if (r.expires_at <= n || r.status === 'withdrawn') return new ApiError(410, 'expired');
    if (r.status !== 'pending') return new ApiError(409, 'already_decided');
    if (r.last_seen <= n - C.LIVE_MS) return new ApiError(410, 'not_waiting');
    return new ApiError(409, 'conflict');
  }
  const g2Key = (t) => ({ pk: acc(t.account), sk: `G2#${t.device}` });
  async function intent({ token, id, body }) {
    const t = await auth(token, 'g2');
    const r = await liveReqFor(t, id, isObj(body) ? body.fp : null);
    if (r.tier !== 'A') throw new ApiError(403, 'not_remote_allowable');
    const ttl = Math.min(C.NONCE_TTL_MS, r.expires_at - now());
    if (ttl <= 0) throw new ApiError(410, 'expired');
    const nonce = require('node:crypto').randomBytes(32).toString('hex');
    const k = g2Key(t);
    const cur = await store.get(k.pk, k.sk);
    const retired = ((cur && cur.retired) || []).concat(cur && cur.nonce_hash ? [{ h: cur.nonce_hash, s: cur.nonce_exp <= now() ? 'expired' : 'replaced' }] : []).slice(-8);
    await store.put({ ...k, nonce_hash: T.sha256(nonce), nonce_req: r.id, nonce_fp: r.fp, nonce_exp: now() + ttl, retired });
    return { status: 200, body: { nonce, expires_in_ms: ttl } };
  }
  async function cancel({ token }) {
    const t = await auth(token, 'g2');
    const k = g2Key(t);
    const cur = await store.get(k.pk, k.sk);
    if (cur && cur.nonce_hash) {
      const retired = (cur.retired || []).concat([{ h: cur.nonce_hash, s: 'cancelled' }]).slice(-8);
      await store.put({ ...k, retired });
    }
    return { status: 200, body: { ok: true } };
  }
  async function decide({ token, id, body }) {
    const t = await auth(token, 'g2');
    const b = isObj(body) ? body : {};
    const r = await liveReqFor(t, id, b.fp);
    const n = now();
    const k = g2Key(t);
    const set = (decision) => ({ set: { status: decision === 'allow' ? 'allowed' : 'denied', decision, decided_by: t.device, decided_at: n } });
    if (b.decision === 'deny') {
      try {
        await store.transact([
          { type: 'update', pk: r.pk, sk: r.sk, spec: set('deny'), conds: decideConds(r, n) },
        ]);
      } catch (e) {
        if (e instanceof ConditionFailed) throw await explainFailure(t, id);
        throw e;
      }
      await cancel({ token });
      return { status: 200, body: { id: r.id, status: 'denied' } };
    }
    if (b.decision !== 'allow') throw new ApiError(400, 'bad_decision');
    if (r.tier !== 'A') throw new ApiError(403, 'not_remote_allowable');
    if (typeof b.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(b.nonce)) throw new ApiError(403, 'confirmation_required');
    const h = T.sha256(b.nonce);
    const sess = await store.get(k.pk, k.sk);
    if (!sess || sess.nonce_hash !== h) {
      const old = sess && (sess.retired || []).find((x) => x.h === h);
      throw new ApiError(403, old && old.s === 'expired' ? 'confirmation_expired' : 'confirmation_required');
    }
    if (sess.nonce_exp <= n) throw new ApiError(403, 'confirmation_expired');
    if (sess.nonce_req !== r.id || sess.nonce_fp !== r.fp) {
      await store.put({ ...k, retired: (sess.retired || []).concat([{ h, s: 'burned' }]).slice(-8) });
      throw new ApiError(403, 'confirmation_required');
    }
    // Atomic: consume the nonce AND decide. Either both happen or neither.
    try {
      await store.transact([
        { type: 'update', pk: k.pk, sk: k.sk, spec: { remove: ['nonce_hash', 'nonce_req', 'nonce_fp', 'nonce_exp'], set: { retired: (sess.retired || []).concat([{ h, s: 'used' }]).slice(-8) } }, conds: [['nonce_hash', '=', h], ['nonce_exp', '>', n]] },
        { type: 'update', pk: r.pk, sk: r.sk, spec: set('allow'), conds: decideConds(r, n) },
      ]);
    } catch (e) {
      if (e instanceof ConditionFailed) throw e.index === 0 ? new ApiError(403, 'confirmation_expired') : await explainFailure(t, id);
      throw e;
    }
    return { status: 200, body: { id: r.id, status: 'allowed' } };
  }
  async function defer({ token, id, body }) {
    const t = await auth(token, 'g2');
    const r = await liveReqFor(t, id, isObj(body) ? body.fp : null);
    try {
      await store.update(r.pk, r.sk, { set: { status: 'deferred', decided_by: t.device, decided_at: now() } }, [['status', '=', 'pending']]);
    } catch (e) {
      if (e instanceof ConditionFailed) throw await explainFailure(t, id);
      throw e;
    }
    await cancel({ token });
    return { status: 200, body: { ok: true } };
  }
  async function disconnect({ token }) {
    const t = await auth(token, 'g2');
    for (const it of await store.query(acc(t.account), 'DEV#')) {
      if ((it.scope === 'g2' || it.scope === 'wk') && it.sk.endsWith(`#${t.device}`)) {
        await store.del(`TOK#${it.token_hash}`, 'TOK');
        await store.del(it.pk, it.sk);
      }
    }
    await store.del(acc(t.account), `G2#${t.device}`);
    // Recipient bindings of this phone (BUG-04). Widget writes are conditional on the Widget key deleted above, so no
    // binding for this device can be written after this point. Pre-0.2.2 bindings without a device are removed when
    // no paired phone is left; a binding re-written meanwhile by another device (re-pairing) is kept by the conditions.
    const remaining = await liveDevices(t.account);
    for (const r of await store.query(acc(t.account), 'RCPT#')) {
      const legacy = r.device === undefined;
      if (r.device !== t.device && !(legacy && remaining.size === 0)) continue;
      const dev = legacy ? ['device', 'not_exists'] : ['device', '=', t.device];
      await delOwnRecipient(t.account, r.sk.slice(5), [dev]);
      await store.del(r.pk, r.sk, [dev]).catch(ignoreConflict);
    }
    return { status: 200, body: { ok: true } };
  }

  // ---- Even App native requests: Widget and notifications ----
  function clip(s, n = 120) {
    return Buffer.byteLength(s) <= n ? s : s.slice(0, n - 1) + '…';
  }
  const notConnected = () => ({ status: 200, body: { summary: 'Not connected', detail: 'Open Agent Control Tower settings and connect your PC.' } });
  async function widget({ body, query, recipient }) {
    const key = (query && query.key) || (isObj(body) ? body.key : null); // GET (manifest) or POST
    const t = await auth(key, 'wk').catch(() => null);
    if (!t) return notConnected();
    const n = now();
    if (typeof recipient === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(recipient)) {
      const rh = T.sha256(recipient);
      const mine = await store.get(acc(t.account), `RCPT#${rh}`);
      if (!mine) {
        // At most MAX_RECIPIENTS bound phones per account; the oldest binding is replaced.
        const bound = (await store.query(acc(t.account), 'RCPT#')).sort((a, b) => a.created - b.created);
        for (const old of bound.slice(0, Math.max(0, bound.length - C.MAX_RECIPIENTS + 1))) {
          await delOwnRecipient(t.account, old.sk.slice(5));
          await store.del(old.pk, old.sk);
        }
      }
      // A recipient ID already bound to another account is re-bound only by that phone's own widget key (this call).
      // Written only while this Widget key still exists: a Disconnect that revoked it meanwhile cannot be undone by a
      // Widget load that was already in flight (BUG-04). The binding records the key's device for Disconnect.
      const ttl = sec(n) + C.RECIPIENT_TTL_S;
      try {
        await store.transact([
          { type: 'check', pk: t.pk, sk: 'TOK', conds: [['pk', 'exists']] },
          { type: 'put', item: { pk: `RCPT#${rh}`, sk: 'RCPT', account: t.account, device: t.device, ttl } },
          { type: 'put', item: { pk: acc(t.account), sk: `RCPT#${rh}`, device: t.device, created: mine ? mine.created : n, ttl } },
        ]);
      } catch (e) {
        if (e instanceof ConditionFailed) return notConnected();
        throw e;
      }
      const m = await meta(t.account);
      if (!m.widget_bound) await store.update(acc(t.account), 'META', { set: { widget_bound: true } });
      await telemetry(t.account, 'widget_at');
    }
    const reqs = (await store.query(acc(t.account), 'REQ#')).filter((r) => liveReq(r, n));
    const waiting = (await store.query(acc(t.account), 'NTC#')).filter((x) => x.state === 'waiting_on_pc' && n - x.created < C.NOTICE_TTL_MS);
    const turns = (await store.query(acc(t.account), 'NTF#')).filter((q) => q.kind === 'turn');
    const lastTurn = turns.length ? turns[turns.length - 1].created : null;
    const ago = (ms) => (ms < 60000 ? 'just now' : `${Math.round(ms / 60000)}m ago`);
    const summary = reqs.length ? `${reqs.length} approval${reqs.length > 1 ? 's' : ''} on glasses` : waiting.length ? `${waiting.length} waiting on PC` : 'All clear';
    const detail = [summary, lastTurn ? `Last turn finished ${ago(n - lastTurn)}` : 'No finished turns yet'].join('\n');
    return { status: 200, body: { summary: clip(summary, 120), detail: clip(detail, 480) } };
  }
  async function notify({ body, recipient }) {
    if (typeof recipient !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(recipient)) return { status: 200, body: { notification: null } };
    const rc = await store.get(`RCPT#${T.sha256(recipient)}`, 'RCPT');
    // Nothing for an expired binding (before the DynamoDB TTL deletes it) or one whose phone was disconnected.
    if (!rc || !(await bindingLive(rc))) return { status: 200, body: { notification: null } };
    const ids = isObj(body) && Array.isArray(body.receivedIds) ? body.receivedIds.filter((x) => typeof x === 'string').slice(0, 64) : [];
    const q = await store.query(acc(rc.account), 'NTF#');
    for (const it of q) if (ids.includes(it.id)) await store.del(it.pk, it.sk); // idempotent acknowledgment
    await store.update(acc(rc.account), 'META', { set: { notify_seen: now() } }, [['pk', 'exists']]).catch(() => {});
    if (ids.length) await telemetry(rc.account, 'first_notification_ack_at');
    const n = now();
    // Offer one notification: approvals first (oldest first), then the turn end, then the test notification.
    const open = q.filter((it) => !ids.includes(it.id) && n - it.created < notifyTtl(it.kind));
    const rank = (it) => (it.kind === 'approval' ? 0 : it.kind === 'turn' ? 1 : 2);
    const head = open.sort((a, b) => rank(a) - rank(b) || a.created - b.created)[0];
    if (!head) return { status: 200, body: { notification: null } };
    if (!head.offered_at) await store.update(head.pk, head.sk, { set: { offered_at: n } }, [['pk', 'exists']]).catch(() => {}); // informational only
    return { status: 200, body: { notification: { available: true, id: head.id, description: head.description || NOTIFY_TEXT[head.kind] } } };
  }
  // Setup's end-to-end check: a glasses notification without any approval semantics.
  async function testNotification({ token }) {
    const t = await auth(token, 'pc');
    await accountWriteLimit(t.account);
    const id = await queueNotification(t.account, 'test', null);
    return { status: 201, body: { id } };
  }

  return {
    C, setup, pcPairingCode, pair, pcStatus, deleteAccount, register, poll, withdraw, notice, turnEnd,
    g2State, intent, cancel, decide, defer, disconnect, widget, notify, testNotification,
  };
}
module.exports = { createDomain, ApiError, C };
