# Agent Control Tower (ACT): privacy policy

Effective date: December 12, 2026
Operator: Takahiro Fujita, an individual developer ("we")
Contact: zeke.labs.contact@gmail.com
Published at: https://zeke-japan.github.io/agent-control-tower-g2/privacy-policy.html (source: `docs/privacy-policy.md` in https://github.com/zeke-japan/agent-control-tower-g2)

Agent Control Tower is free. It consists of an Even Hub app for Even G2 glasses and the phone, a command-line tool and Kiro Hook on your PC (npm package `agent-control-tower-g2`), and a relay server that we operate on Amazon Web Services (AWS) in the Tokyo region (ap-northeast-1). This policy explains what the relay receives and keeps. The app and the PC tool send data only to this relay.

## Summary

- No name, email address, password or other account details are asked for. Each PC gets an anonymous account.
- The relay never receives the full tool input of a Kiro request, file contents, your working directory or your Kiro session ID. From a request it receives only a short display text (a file path, or the command for shell requests; at most 100 characters; screened for secrets).
- Approval data is deleted shortly after use (see the retention table).
- Setup timing statistics are collected only if you say yes during setup.
- `uninstall` deletes your account and all data that belongs to it.

## What the relay receives and keeps

| Data | Where it comes from | Why | How long it is kept |
|---|---|---|---|
| Anonymous account ID and a random PC name (for example `blue-otter`) | Created by the relay at setup | To connect your PC and your phone, and to let you check that both show the same name | Until you uninstall. An account that is never paired stops working after 24 hours and is then deleted (see below) |
| Access tokens for the PC, the phone app and the Widget | Created by the relay | Authentication. Only SHA-256 hashes are stored | PC: until you uninstall. Phone and Widget: 90 days, renewed while in use; ended by Disconnect or uninstall |
| Pairing code | Created by the relay | One-time pairing (stored as a hash) | Until used, at most 10 minutes |
| Approval request: a short display text (for example `~/agent-control-tower-sandbox/hello.txt`, at most 100 characters), the request kind (read, write, shell, ...), short reason codes, a hash that identifies the request, a keyed tag that groups requests of one Kiro session, times and your decision (Allow, Deny or Use PC) | Your PC (Hook) and the app (glasses or phone screen) | To show the request on your glasses or phone and return your decision to the PC | The request lives 120 seconds; the record is deleted 10 minutes after it expires |
| "Approval waiting on PC" notice: kind, tool name, permission category, reason codes, session tag and, for shell commands and writes, the display text | Your PC (Hook) | To show on the glasses that an approval waits on the PC | 30 minutes |
| Queued glasses notifications (fixed texts: "Kiro: Approval needed", "Kiro: Turn ended", "ACT: Test notification") | Created by the relay | Delivery to the Even Realities app | Until the Even Realities app acknowledges them, or the approval is resolved (the same Kiro session asks again or ends its turn); at most 10 minutes for approvals, 5 minutes for the turn end (only the latest is kept) and 30 minutes for the test notification |
| Recipient ID from the Even Realities app (stored as a SHA-256 hash) | The Even Realities app, when it loads the Widget | To deliver notifications to your glasses | 90 days, renewed while in use; deleted by Disconnect or uninstall |
| Last-seen times of the app (glasses or phone screen), the Widget and notifications | The relay | Status for `doctor`, and for handing a request to the PC when no app is open | Until you uninstall |
| Hash of your IP address, together with a counter | The connection | Rate limits for setup and pairing (abuse prevention) | Up to 1 hour |
| Setup timing (only if you agreed): times of setup, pairing, first request, first decision, first Allow, Widget connection and first notification | The relay | To measure and improve onboarding | Until you uninstall |
| Server logs: request ID, route, status code, response time, error type | The relay | Operation and troubleshooting. Logs contain no tokens, query strings, IP addresses, request bodies or display texts | 14 days |

Display texts are checked on the PC and again on the relay. Paths and commands that look like secrets or point to protected locations (for example `.ssh`, `.aws`, `.git`, `.kiro`) are not sent as text; only a generic notice is sent.

Expired records stop being used immediately. The database then removes them through its time-to-live mechanism, which runs in the background, usually within a few days after expiry. Retention periods in the table are the time a record can be used, not the exact moment of physical deletion.

## What is stored on your devices

- **PC:** `~/.config/agent-control-tower/credentials.json` (your PC token and a random key for session tags, mode 0600), the app copy and install record under `~/.agent-control-tower/`, and a last-run record (time and outcome code only) used by `doctor`. Nothing is sent from these except as described above.
- **Phone:** the phone token, the Widget key and the PC name, in the Even Realities app's storage for this app.

## What we do not do

- We do not sell or share data, use it for advertising, or combine it with other data.
- We do not receive file contents, the full tool input, the working directory, the Kiro session ID, or anything you type in Kiro.
- The app uses no analytics or tracking SDKs.

## Service providers

The relay runs on AWS (Amazon Web Services, Inc.), which processes data on our behalf. AWS may process connection data, such as IP addresses, to operate its network services. The Even Realities app delivers the Widget data and notifications to your glasses under Even Realities' own privacy policy.

## Who can access the data

Only the operator, for operation and troubleshooting. While a request is pending (at most about 2 minutes, then up to 10 more minutes until deletion), the operator could technically read its display text.

## Your choices

- **Turn off temporarily:** `touch ~/.config/agent-control-tower/disabled`. The Hook then sends nothing.
- **Disconnect the phone:** Agent Control Tower → Disconnect in the Even Realities app. This revokes the phone token and the Widget key.
- **Setup timing statistics:** you choose during setup (default: no). To withdraw later, run `uninstall`; this deletes the account and its timing data. A new `setup` asks again.
- **Delete everything:** `npx agent-control-tower-g2 uninstall` immediately deletes the account and every record stored under it (requests, notices, notifications, tokens, phone and Widget bindings, timing data). Two short-lived items are not looked up and expire on their own: an unused pairing code (stored as a hash, at most 10 minutes) and rate-limit counters (hashes, at most 1 hour). Server logs, which contain no account data, expire after 14 days.
- **Questions or deletion requests:** contact us at the address above. Because accounts are anonymous, include your PC name (shown by `npx agent-control-tower-g2 doctor`).

## Children

The service is not directed at children under 13.

## Changes

We will post changes in this file in the GitHub repository (https://github.com/zeke-japan/agent-control-tower-g2) and update the effective date. Material changes will also be noted in the app's release notes.
