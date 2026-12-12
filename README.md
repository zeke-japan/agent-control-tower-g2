<p align="center"><img src="docs/assets/act-icon-512.png" alt="Agent Control Tower icon" width="128" height="128"></p>

# Agent Control Tower (ACT)

**Control Kiro from your glasses.** Approve or deny Kiro permission prompts from your Even G2 glasses or your phone, and get a glasses notification when an approval is waiting on your PC or when Kiro finishes a turn.

ACT is an Even Hub app plus one Kiro Hook on your Mac. The two talk through a small cloud relay. There is no server to run on your PC and no VPN. No sign-up: an anonymous account is created for you. ACT is free.

> Status: 0.2.0. Works with **Kiro IDE on macOS**, Node.js 22 or newer, Even Realities app 2.5.0 or newer. Kiro CLI, other coding agents, Windows and Linux are not supported yet.

## What it does

| Kiro asks for permission to... | What you see | Where you decide |
|---|---|---|
| Read the sample file `~/agent-control-tower-sandbox/hello.txt`, or read a file under a folder you listed yourself in `policy.json` | The request with the file path and **Allow / Deny / Use PC**, on the glasses and on the app's phone screen | Glasses or phone (Allow, then **Confirm Allow**), or the PC |
| Run a shell command, or write a file | Notification: "Kiro: Approval needed" | PC (Kiro's normal prompt) |
| Anything else (MCP tools, unknown tools, secret-looking or protected paths) | Notification without details | PC (Kiro's normal prompt) |

Also:

- **Phone screen:** the same request and buttons on the app's phone page, for example when the glasses are charging or not connected.
- **Turn-end notification:** "Kiro: Turn ended" when Kiro stops. Only the latest one is kept and it expires after 5 minutes; when it reaches the glasses depends on the Even Realities app (it checks for notifications about once a minute) and on the phone and glasses connection.
- **Widget:** a Dashboard Widget with the number of waiting approvals and when the last turn finished.
- **Demo mode** in the app, which shows the screens with sample data and sends nothing.

ACT never approves anything by itself. If the app is not open, the network fails, a request expires, or you close the app while a request waits, the Hook steps aside and Kiro shows its normal prompt on the PC (within about 15 seconds after the app goes away).

## Set up (one command)

You need: an Even G2 with the Even Realities app 2.5.0 or newer, a Mac with Kiro IDE, and Node.js 22 or newer.

1. Install **Agent Control Tower** from Even Hub on your phone. When the app first asks about notifications, choose **Enable**.
2. On the Mac, run:

   ```sh
   npx agent-control-tower-g2 setup
   ```

3. Setup shows what it will change and asks you to type `yes`. Follow the prompts. Setup:
   - shows a pairing code and asks you to enter it on your phone;
   - sends a test request to your glasses and asks you to choose Allow (nothing runs);
   - sends a test notification and asks you to add the Widget and turn on notifications. Notifications are shown while the glasses app is closed, so close it to see the test notification (your pairing is kept).
4. Open a project folder in Kiro and trust it (Kiro runs Hooks only outside **Restricted Mode**; after trusting, quit Kiro with Command+Q and start it again). Start a new Kiro chat session, then ask Kiro to read `~/agent-control-tower-sandbox/hello.txt` and tap Allow, then Confirm Allow.

Pairing is needed once. You never start anything again: the Hook runs only when Kiro would show a permission prompt.

Step-by-step guide: [docs/install-guide.md](docs/install-guide.md).

## Commands

| Command | What it does |
|---|---|
| `npx agent-control-tower-g2 setup` | Set up, or repair (running it again continues where it stopped and never creates a second account) |
| `npx agent-control-tower-g2 pair` | New pairing code (for example, for a new phone) |
| `npx agent-control-tower-g2 doctor` | Read-only health check, with a fix for every problem it finds |
| `npx agent-control-tower-g2 uninstall` | Remove everything setup created and delete the cloud account |

Turn it off temporarily without uninstalling:

```sh
touch ~/.config/agent-control-tower/disabled   # off: Kiro shows its normal prompts
rm ~/.config/agent-control-tower/disabled      # on again
```

## Security

- **Only reads can be allowed remotely.** Out of the box only the harmless sample file. You can add folders for reading in `~/.config/agent-control-tower/policy.json`. Home folders, the root folder, workspaces and protected locations (`.ssh`, `.aws`, `.git`, `.kiro` and others) are refused. Shell commands and writes can never be allowed from the glasses or the phone.
- **Two-step Allow.** Allow opens a confirmation screen; only Confirm Allow approves. The confirmation is valid for 30 seconds and only for that one request. Requests expire after 120 seconds. On the glasses, stale, duplicate and double-tap events are ignored, and Allow / Confirm Allow are accepted only a moment after the screen is shown.
- **First decision wins.** If you answer on the glasses and the phone at once, exactly one decision is used.
- **Re-checked before it takes effect.** Right before the Hook tells Kiro "allow", it checks the file and request again. If anything changed, Kiro shows its normal prompt instead.
- **Your Kiro settings stay as they are.** Setup writes one Hook file, `~/.kiro/hooks/agent-control-tower.json`. It does not change `~/.kiro/settings/permissions.yaml`, other Kiro settings or other Hook files.
- **Minimal data.** The relay receives a short display text (for example `~/agent-control-tower-sandbox/hello.txt`), request kinds and hashes. It never receives the full tool input, file contents, the working directory or the Kiro session ID; the only part of a request it sees is that short display text (a file path, or for shell commands the command, up to 100 characters, screened for secrets). See the [privacy policy](docs/privacy-policy.md).
- **Separate credentials.** The PC, the phone app and the Widget each have their own scoped token. The server stores only their SHA-256 hashes. Every record belongs to one anonymous account, and the account always comes from the token.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Uninstall

```sh
npx agent-control-tower-g2 uninstall
```

This deletes your cloud account and its data, the Hook file, the app copy and the credentials. Then, on your phone: **Agent Control Tower → Disconnect**, and remove the app in Even Hub. Start a new Kiro session so Kiro stops loading the Hook.

If the cloud cannot be reached, uninstall removes the Hook but keeps the credentials file, so you can delete the account later by running `uninstall` again.

## Known limitations

- After Bluetooth reconnects, the glasses screen does not come back by itself; reopen the app (the phone screen keeps working meanwhile).
- ACT cannot see what you choose in Kiro's own prompt on the PC, so a "Kiro: Approval needed" notification can arrive after you already answered on the PC (at most 10 minutes).

Details: [docs/troubleshooting.md](docs/troubleshooting.md#known-limitations).

## Help and feedback

- Run `npx agent-control-tower-g2 doctor` first. Common problems and fixes: [docs/troubleshooting.md](docs/troubleshooting.md).
- Bugs and ideas: [GitHub Issues](https://github.com/zeke-japan/agent-control-tower-g2/issues).
- Other questions: zeke.labs.contact@gmail.com

## Repository layout

| Path | Contents |
|---|---|
| `packages/cli/` | The npm package `agent-control-tower-g2` (setup CLI and Hook). No dependencies. |
| `apps/g2/` | The Even Hub app (glasses screens, phone page, Widget, notifications). |
| `cloud/` | The relay: API Gateway HTTP API, one Lambda function, one DynamoDB table (AWS SAM template). See [cloud/README.md](cloud/README.md). |
| `tools/` | Development tools: classification policy, a local relay, measurement and probe Hooks. |
| `docs/` | Install guide, troubleshooting, privacy policy (also published with GitHub Pages), store listing, analytics inventory, icons. |

## Development

```sh
node --test tools/relay/test/*.test.js tools/permission-probe/test/hook.test.js
node --test tools/policy/test/*.test.js tools/measure/test/*.test.js
(cd cloud && npm test)
(cd packages/cli && npm test)
(cd apps/g2 && npm install && npm test)
```

## License

[MIT](LICENSE). Copyright (c) 2026 Takahiro Fujita.

Kiro, Even G2, R1 and Even Hub are trademarks of their respective owners. ACT is an independent project and is not affiliated with or endorsed by them.
