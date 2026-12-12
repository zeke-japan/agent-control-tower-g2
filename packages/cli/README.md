# agent-control-tower-g2

**Agent Control Tower (ACT): control Kiro from your glasses.** Approve or deny Kiro permission prompts from Even G2 glasses or your phone, and get a notification when Kiro needs you. This package sets everything up on your Mac: the setup CLI and one Kiro Hook. Install the ACT app from Even Hub on your phone first.

Free and open source (MIT): <https://github.com/zeke-japan/agent-control-tower-g2>. Requires Kiro IDE on macOS, Node.js 22 or newer and the Even Realities app 2.5.0 or newer.

## The one command

```
npx agent-control-tower-g2 setup
```

Setup checks your system, shows a plain-English plan, and asks `Proceed? Type "yes" to continue:`. Only `y` or `yes` counts. Anything else (including an empty line or end of input) changes nothing. Without a terminal it needs `--yes`.

It then installs a fixed copy of the Hook under `~/.agent-control-tower/`, creates an anonymous cloud account on the first run (no sign-up; credentials in `~/.config/agent-control-tower/credentials.json`, mode 0600), writes **one** Kiro Hook file `~/.kiro/hooks/agent-control-tower.json` (PermissionRequest + Stop), shows a pairing code for your phone, and tests the connection with a test request (Allow, then Confirm Allow) and the Widget. Re-running setup (for example after an update) keeps your account and pairing, continues where it stopped and never creates a second account.

It does not change `~/.kiro/settings/permissions.yaml`, any other Kiro setting, or any other Hook file. Out of the box your glasses and phone can Allow only reads of `~/agent-control-tower-sandbox/hello.txt`. Everything else sends a notification and you decide on the PC.

## Other commands

| Command | What it does |
|---|---|
| `pair` | New pairing code (for another phone) |
| `doctor` | Read-only health check with a fix for every problem |
| `uninstall` | Removes what setup created and deletes the cloud account (asks first) |
| `--help`, `--version` | |

Options: `--yes` (consent without a prompt), `--telemetry` / `--no-telemetry` (anonymous setup timing, no content; default off), `--api <origin>` (development only).

## What is sent to the cloud

The kind of request (read, write, shell ...), short reason codes, a short display text (the file path, or the command for shell requests; at most 100 characters; checked for secrets and protected paths), a hash that identifies the request, and a keyed tag that groups requests by Kiro session. Never the full tool input, file contents, the working directory or the session id. Details: [privacy policy](https://zeke-japan.github.io/agent-control-tower-g2/privacy-policy.html).

## Turn it off temporarily

```
touch ~/.config/agent-control-tower/disabled     # Hook does nothing; Kiro shows its normal prompts
rm ~/.config/agent-control-tower/disabled        # back on
```

## Uninstall

```
npx agent-control-tower-g2 uninstall
```

Deletes your cloud account, the Hook file (only if it is ours), the app copy, install record, state, backups, credentials and kill switch. The sample file is removed only if you did not edit it; your own `policy.json` is kept. If the cloud cannot be reached, the credentials file is kept so that a later `uninstall` can delete the account. Then, on your phone: Agent Control Tower → Disconnect, and remove the app in Even Hub.

No dependencies.

Help: [troubleshooting](https://github.com/zeke-japan/agent-control-tower-g2/blob/main/docs/troubleshooting.md), [issues](https://github.com/zeke-japan/agent-control-tower-g2/issues). Security: [SECURITY.md](https://github.com/zeke-japan/agent-control-tower-g2/blob/main/SECURITY.md).
