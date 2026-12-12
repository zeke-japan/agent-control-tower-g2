# Agent Control Tower cloud relay — API v1 (contract)

All requests and responses are JSON (`Content-Type: application/json`), max request body 4 KB.
Auth: `Authorization: Bearer <token>`. Tokens are opaque strings with a scope prefix:
`actpc_` (PC / Hook / setup CLI), `actg2_` (G2 Plugin WebView), `actwk_` (Widget data request only).
The server stores only SHA-256 of tokens. Account identity is always derived from the token, never from input.
Errors: `{ "error": "<code>" }` with HTTP status. CORS: `Access-Control-Allow-Origin: *` (no cookies are used).
Times are relative durations in ms (`*_ms`, `*_in_ms`), never absolute clocks, except `ts` fields used only for display ordering.

## Setup / pairing (PC)
| Method | Path | Auth | Body | 2xx response |
|---|---|---|---|---|
| POST | `/v1/setup` | none (rate limited per IP) | `{ "client": { "version": "x.y.z", "os": "darwin" }, "telemetry": bool }` | 201 `{ account_id, pc_token, pairing_code, pairing_expires_in_ms, label }` |
| POST | `/v1/pc/pairing-code` | pc | `{}` | 201 `{ pairing_code, pairing_expires_in_ms, label }` |
| GET | `/v1/pc/status` | pc | — | 200 `{ paired, g2_last_seen_ms_ago, g2_active, widget_bound, notify_seen_ms_ago, pending_count, label }` |
| POST | `/v1/pc/test-notification` | pc | `{}` | 201 `{ id }` — queues a generic test notification for the glasses |
| DELETE | `/v1/account` | pc | — | 200 `{ deleted: true }` (all account data removed immediately) |

`pairing_code` is 8 chars Crockford base32 shown as `XXXX-XXXX`; 10 min, single use. `label` (e.g. `blue-otter`) is shown on both PC and phone.

## Pairing (phone)
| POST | `/v1/pair` | none (rate limited per IP) | `{ "code": "K7Q4-9MZD" }` | 200 `{ g2_token, widget_key, label }` |

## Hook (PC)
| Method | Path | Body | 2xx response |
|---|---|---|---|
| POST | `/v1/requests` | `{ identity: <64 hex>, tier: "A"\|"B", claim: { kind: "read"\|"shell"\|"write"\|"test", display: "<≤100 printable ASCII>" , ...extra }, reasons: [..], session_tag: <8 hex>\|null, test?: bool }` | 201 `{ id, fp, tier, expires_in_ms, g2_active }` (`fp` = identity; `tier` = server-verified, never higher) |
| POST | `/v1/requests/:id/poll` | `{ fp }` | 200 `{ status: "pending", approver_active: bool }` (since 0.2.0; `approver_active` = an app on G2 or the phone read state within 10 s; the Hook hands over to the PC when it stays false) or `{ status: "consumed", decision: "allow"\|"deny", id, fp }` (once) or `{ status: "deferred" }`; 410 `expired`; 409 `already_consumed`; 422 `fingerprint_mismatch` |
| POST | `/v1/requests/:id/withdraw` | `{ fp }` | 200 `{ ok: true }` |
| POST | `/v1/notices` | `{ tier: "A"\|"B"\|"C", kind, tool, capability, reasons, display?: (B only), session_tag }` | 201 `{ id }` — "approval waiting on PC"; also queues a glasses notification |
| POST | `/v1/events/turn-end` | `{ session_tag }` | 200 `{ ok: true }` — marks that session's notices past; queues "turn finished" notification |

Each poll refreshes the request's liveness. A request whose Hook has not polled for 5 s is "not waiting": it is hidden from G2 and cannot be decided (410 `not_waiting`).
`g2_active` = a G2 session called `/v1/g2/state` within the last 10 s. The Hook passes the request to the PC immediately when it is false.

## G2 Plugin (phone WebView) — same shapes as the local relay `/g2-api/*`
| Method | Path | Body | 2xx response |
|---|---|---|---|
| GET | `/v1/g2/state` | — | `{ pending_count, current: { id, fp(8 hex), tool_name, target, waited_ms, remaining_ms, test } \| null, last: { id, decision, status, ago_ms } \| null, notices: [ { id, kind, display?, age_ms, state: "waiting_on_pc"\|"past" } ], label, session_remaining_ms }` |
| POST | `/v1/g2/requests/:id/allow-intent` | `{ fp }` | `{ nonce, expires_in_ms }` (≤ 30 s, ≤ request remaining) |
| POST | `/v1/g2/requests/:id/allow-cancel` | `{}` | `{ ok: true }` |
| POST | `/v1/g2/requests/:id/decision` | `{ fp, decision: "allow"\|"deny", nonce? }` | `{ id, status }`; 403 `confirmation_expired` / `confirmation_required`; 409 `already_decided`; 410 `expired` / `not_waiting` |
| POST | `/v1/g2/requests/:id/defer` | `{ fp }` | `{ ok: true }` — "Use PC": the Hook ends at once and Kiro shows its prompt |
| POST | `/v1/g2/disconnect` | `{}` | `{ ok: true }` — revokes this phone's g2 token and widget key |

## Even App (native) — Widget and notifications
| Method | Path | Auth | Body | 2xx response |
|---|---|---|---|---|
| GET | `/v1/widget?key=actwk_...` | widget key in the query (the Even App maps `config.key` from local storage) + `X-EvenHub-Recipient-Id` header (optional) | — | `{ summary, detail }` (display-ready strings) — binds the recipient ID to the account. POST with `{ "key": ... }` in the body is also accepted. Access logs never record query strings. |
| POST | `/v1/notify` | `X-EvenHub-Recipient-Id` header | `{ "receivedIds": [...] }` | `{ notification: { available, id, title, description } }` or `{ notification: null }` — `Cache-Control: no-store` |

Notification texts are generic and never contain paths or commands.
