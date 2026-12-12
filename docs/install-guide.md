# Agent Control Tower (ACT): install guide

ACT lets you control Kiro from your glasses. This guide sets it up on a Mac with Kiro IDE and an Even G2. ACT is free. You run one command on the Mac, type `yes` once, enter a code on your phone and press Allow once on the glasses.

## Before you start

| You need | How to check |
|---|---|
| Even G2 connected to the Even Realities app 2.5.0 or newer on your phone | The glasses show your Dashboard. Widgets and notifications need app 2.5.0+ |
| A Mac with Kiro IDE | Kiro opens and you can chat with it |
| A trusted Kiro workspace | Kiro runs Hooks only in a trusted workspace. Open a project folder (not your home folder) and trust it. If Kiro shows **Restricted Mode**, the folder is not trusted yet. After you trust a folder, quit Kiro completely (**Command+Q**) and start it again: a trust change takes effect only after a restart |
| Node.js 22 or newer | `node --version` prints `v22` or higher. If not, install the LTS version from <https://nodejs.org> |
| Internet access on the Mac and the phone | |

No sign-up: setup creates an anonymous account for you. You do not need an AWS account, an email address, a password, a VPN, or a server on your PC.

## 1. Install the app on your phone

In the Even Realities app, open Even Hub, find **Agent Control Tower** and install it.

When you first open the app's page on your phone, the Even Realities app asks whether to allow its notifications. Choose **Enable**.

## 2. Run setup on the Mac

Open Terminal and run:

```sh
npx agent-control-tower-g2 setup
```

`npx` may first ask `Ok to proceed? (y)` to download the package. Answer `y`.

Setup then prints a plan. The plan lists every file it will create:

| File | Purpose |
|---|---|
| `~/.agent-control-tower/app/<version>/` | A fixed copy of the tool. The Kiro Hook runs from here, not from npx |
| `~/.agent-control-tower/install.json` | A record of what setup created, so uninstall removes exactly that |
| `~/.config/agent-control-tower/credentials.json` | Your private token for the relay, readable only by you (mode 0600) |
| `~/agent-control-tower-sandbox/hello.txt` | A harmless sample file (created only if it does not exist) |
| `~/.kiro/hooks/agent-control-tower.json` | One global Kiro Hook file (PermissionRequest and Stop) |

Setup does not change `~/.kiro/settings/permissions.yaml`, other Kiro settings or other Hook files. If a file named `agent-control-tower.json` that setup did not create already exists, setup stops and leaves it alone.

Type `yes` and press Return. Only `y` or `yes` counts; an empty line cancels without changing anything.

Setup may also ask whether to share anonymous setup timing. The default is No. See the [privacy policy](privacy-policy.md) for what this means.

## 3. Pair your phone

Setup shows a code and a PC name, for example:

```
  ┌──────────────────────────┐
  │        K7Q4-9MZD         │
  └──────────────────────────┘

  PC name: blue-otter
```

On your phone, open **Agent Control Tower** in the Even Realities app, enter the code and tap **Connect**. Check that the phone shows the same PC name as the Mac.

The code works once and for 10 minutes. If it expires, run `npx agent-control-tower-g2 pair` for a new one.

## 4. Test with the glasses

Setup prints `Open Agent Control Tower on your glasses`. Open the app on the glasses.

A test request appears: `Setup test: press Allow (nothing will run)`. **Allow** is already selected: tap once, then tap **Confirm Allow** (also already selected) on the next screen. Use the R1 ring or the touch controls on the glasses. You can also answer on the phone screen of the app. Nothing runs on your PC; this only checks the connection.

## 5. Widget and notifications

Setup sends a test notification and waits up to 3 minutes for two things:

1. **Widget:** add the Agent Control Tower Widget to your glasses Dashboard. In the Even Realities app, open **Dashboard**, turn on **Widgets**, then on the **Widgets** card tap **Add widget** and choose **Agent Control Tower**. The Dashboard has five slots shared by built-in and other Widgets; if all five are in use, remove one first.
2. **Notifications:** in the Even Realities app, go to **Settings → General → Notifications → Glasses**: turn on **Glasses notifications**, then **Sources → Plugins → Agent Control Tower**, and **Display → Notification pop-ups**.
3. **See the test notification:** notifications are not shown while Agent Control Tower is open on the glasses. Close it on the glasses (double-tap, then confirm). Your pairing is kept; open the app again whenever you like.

The Even Realities app fetches Widget data and notifications on its own schedule (about once a minute), so they can take a minute or more to appear. Setup finishes this step when the Even Realities app has connected to the Widget data and checked for notifications; the pop-up itself appears once the app is closed on the glasses. `Widget connected` does not mean that the Widget is on the Dashboard: the Even Realities app also connects when notifications are on and the Widget is not placed. Check the Dashboard on the glasses. If you skip this step, setup still completes. You can check later with `npx agent-control-tower-g2 doctor`.

## 6. First real use

1. Make sure Kiro has a trusted folder open (no **Restricted Mode**). If you trusted it just now, quit Kiro completely (**Command+Q**) and start it again. Then start a **new** Kiro chat session. Kiro loads Hooks when a session starts, and does not run them in an untrusted workspace.
2. Open Agent Control Tower on the glasses again (you closed it to see the test notification).
3. Ask Kiro: `Read ~/agent-control-tower-sandbox/hello.txt`.
4. The request appears on the glasses and on the app's phone screen. Tap **Allow**, then **Confirm Allow** (on either). Kiro reads the file.

## How you will use it every day

- **The app is open (on the glasses or on the phone screen):** reads you allowed appear there. Choose Allow (then Confirm Allow), Deny, or Use PC (Kiro shows its normal prompt). If the glasses are not connected, use the phone screen.
- **You close the app or put the phone away while a request waits:** within about 15 seconds Kiro shows its normal prompt. Nothing is approved.
- **The glasses app is closed:** Kiro shows its normal prompt right away and your glasses get the notification "Kiro: Approval needed". Nothing waits for the glasses.
- **Shell commands and file writes:** your glasses get the notification "Kiro: Approval needed" (shown when the glasses app is closed). You approve them on the PC.
- **Other tools (MCP, unknown tools, secret-looking or protected paths):** the same notification, without details. You approve them on the PC.
- **Turn end:** "Kiro: Turn ended" when Kiro stops. Only the latest one is kept and it expires after 5 minutes; when it reaches the glasses depends on the Even Realities app (it checks for notifications about once a minute) and on the phone and glasses connection.

There is nothing to start each day.

## Allow more files for reading from the glasses (optional)

By default the glasses can allow only the sample file. To allow reads under folders you choose, create `~/.config/agent-control-tower/policy.json`:

```json
{ "version": 1, "fs_read": { "allow_roots": ["/Users/you/reference-docs"] } }
```

Rules (if any rule is broken, the whole file is ignored and only the sample file is allowed):

- Absolute, normalized paths to existing folders, without symbolic links. At most 16 folders.
- Not `/`, not your home folder and not a folder that contains it.
- Not inside or around a Kiro workspace, and not a protected or secret location (`.ssh`, `.aws`, `.git`, `.kiro`, `.gnupg`, `.kube`, `.docker`, `Library/Keychains` and others).
- The file must be yours, not writable by others, and not a symbolic link.

Shell commands and writes cannot be allowed from the glasses, whatever this file says.

## Turn it off for a while

```sh
touch ~/.config/agent-control-tower/disabled   # off
rm ~/.config/agent-control-tower/disabled      # on
```

## Uninstall

```sh
npx agent-control-tower-g2 uninstall
```

Type `yes` to confirm. Uninstall deletes:

- your cloud account and all its data;
- the Hook file, if setup created it;
- `~/.agent-control-tower/` (app copy, install record, state, backups);
- the credentials and the kill-switch file;
- the sample file, only if you did not change it.

It keeps your `policy.json`, if you created one.

Then:

1. On your phone: **Agent Control Tower → Disconnect**, and remove the app in Even Hub.
2. Start a new Kiro session.

If the Mac is offline, uninstall removes the Hook but keeps the credentials file, because the file is needed to delete the cloud account. Run `uninstall` again when you are online.

## Help

- Problems: [troubleshooting.md](troubleshooting.md), then [GitHub Issues](https://github.com/zeke-japan/agent-control-tower-g2/issues).
- Privacy: [privacy-policy.md](privacy-policy.md).
- Other questions: zeke.labs.contact@gmail.com
