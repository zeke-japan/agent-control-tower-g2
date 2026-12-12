# Product analytics and feedback: inventory (before the first public release)

No telemetry is added for 0.2.0. This file records what exists, what can be learned from it, and what is planned for later.

## 1. Telemetry that exists today (opt-in only)

| Item | Value |
|---|---|
| Consent | Asked once during `setup`: `Share anonymous setup timing (no content) to improve onboarding? [y/N]`. Only `y`/`yes` counts; empty input, no terminal, or `--no-telemetry` mean no. `--telemetry` / `--no-telemetry` set it without the prompt |
| Where | The account's `META` item in the relay's DynamoDB table (AWS ap-northeast-1) |
| Fields | Timestamps only, each written once: `setup_at`, `paired_at`, `first_request_at` (not counting the setup test), `first_decision_at`, `first_allow_at`, `widget_at`, `first_notification_ack_at` |
| Not collected | Tool input, file contents, paths, commands, display texts, working directory, session IDs, IP addresses, device or OS identifiers |
| Retention | Until the account is deleted (`uninstall`). Unpaired accounts are removed after 24 hours |
| Changing consent | Not possible after setup without a new account (`uninstall`, then `setup`). Documented in the privacy policy |
| Access | No reporting tool exists. The deploy identity cannot read table items; reading requires an administrator |

## 2. What can be learned now without new collection

| Question | Source | Granularity |
|---|---|---|
| New setups, pairings, uninstalls per day | API access log (`route`, `status`), 14 days | Counts only: `POST /v1/setup` 201, `POST /v1/pair` 200, `DELETE /v1/account` 200 |
| Approval traffic | Access log | Counts of `allow-intent`, `decision`, `defer` routes and their status codes. Allow vs Deny is not visible |
| Timeouts and errors | Access log, Lambda metrics | 410 / 409 / 5xx counts, latency, invocations |
| Onboarding funnel (opted-in accounts only) | Telemetry timestamps | Per-account times between setup, pairing, first request, first decision, Widget, first notification |
| Notifications reaching the Even app | `POST /v1/notify` counts | Counts only |

Not knowable today: G2 vs phone usage (same token and routes), Allow vs Deny ratio, approval time per request, fallbacks to the PC, retention per user.

## 3. Feedback channels

- GitHub Issues with templates: `.github/ISSUE_TEMPLATE/bug_report.md`, `feature_request.md` (the repository is not public yet).
- In the app: a "Feedback and bug reports" line on the phone screen shows the Issues URL as text (`CONFIG.feedbackUrl` in `apps/g2/src/config.js`; empty = hidden). It is text, not a link, because opening external links from the Even app WebView is not documented. Set it when the repository exists.

## 4. Later (needs a design review, privacy-policy update and new consent)

- Onboarding funnel dashboard from the opted-in timestamps.
- Counts by decision type (Allow / Deny / Use PC / timeout / fallback) and by device (glasses / phone), and approval time, aggregated per day without account IDs.
- Retention (accounts active in week N).
- A dashboard (for example CloudWatch dashboards over access-log metric filters).
Rules: opt-in only, no content, aggregate where possible, documented retention, removable with `uninstall`.
