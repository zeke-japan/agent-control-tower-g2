# Even Hub store listing

Final text for Even Hub. The description (between the markers) is also stored in `docs/store-description.txt` for `evenhub update --description-file`. Limits: name 1–20, tagline 1–50, description 1–2000 characters.

## Name

Agent Control Tower

## Tagline

Control Kiro from your glasses

## Category / track

Daily Utility Challenge, Routines track. Price: free.

## Description

<!-- description:start -->
Agent Control Tower (ACT) is for people who build with Kiro, the AI coding agent. Start Kiro on a task, step away, and ACT tells you when Kiro needs you.

What you can do today:

- Approve file reads from your glasses. When Kiro asks to read a file you allowed, the request appears with its path: choose Allow, Deny or Use PC. Allow always needs a second step, Confirm Allow.
- Answer on your phone: the same request and buttons are on the app's phone screen, for example while your glasses charge.
- Know when an approval waits on your PC: shell commands, writes and other tools are decided only there.
- Know when Kiro finished a turn, with a glasses notification.
- See waiting approvals and the last finished turn on a Dashboard Widget.
- Try every screen with sample data in Demo mode (sends nothing).

Set up with one command on your Mac: type yes, enter a code on your phone, then tap Allow and Confirm Allow for a test request:
npx agent-control-tower-g2 setup
No sign-up: an anonymous account is created for you (no email or password). Pair once; nothing to start each day.

Safety first:
- Only reads can be approved remotely: one harmless sample file out of the box, plus folders you list. Shell commands and writes are never approved from the glasses or phone.
- If the app is closed, the network fails or a request expires, Kiro shows its normal prompt on your PC. ACT never approves by itself.
- Your Kiro permission settings stay as they are. ACT never sends file contents, the full tool input or your working directory, only a short display text (file path or command, screened for secrets).
- npx agent-control-tower-g2 uninstall removes what setup installed and deletes your cloud account (files you created, like your folder list, are kept).

Requirements: Kiro IDE on macOS, Node.js 22+, Even Realities app 2.5.0+. Kiro CLI, other agents, Windows and Linux are not supported yet.

ACT is free and open source (MIT): github.com/zeke-japan/agent-control-tower-g2
<!-- description:end -->

## Why it is a daily routine

Developers who use Kiro start it on a task, then wait for it to finish or to ask for permission. ACT turns those two moments into glasses notifications and a quick Allow or Deny, so you can step away during every agent session and come back only when you are needed.

## Not available yet (do not advertise)

Kiro CLI, other coding agents, approving shell commands or writes remotely, Windows and Linux. These may come later; they are not part of 0.2.0.

## Permissions

| Permission | Reason shown to users |
|---|---|
| Network (relay origin only) | Sends approval requests between your PC and your glasses through the Agent Control Tower relay. |

## Links

- Privacy policy: https://zeke-japan.github.io/agent-control-tower-g2/privacy-policy.html
- Install guide: https://github.com/zeke-japan/agent-control-tower-g2/blob/main/docs/install-guide.md
- Support: https://github.com/zeke-japan/agent-control-tower-g2/issues
- Contact: zeke.labs.contact@gmail.com

## Icon

`docs/assets/act-icon-24.png` (Even Hub, 24×24 PNG) and `docs/assets/act-icon-512.png` (GitHub, README, articles).

## Screenshots (to capture on the device with 0.2.0)

1. Request on the glasses: `Allow / Deny / Use PC`
2. Confirmation on the glasses: `Confirm Allow / Back`
3. Phone screen with the request and buttons
4. Widget on the Dashboard
5. Notification "Kiro: Approval needed"

## Notes for reviewers

- Without a paired PC, open the app on the glasses and select **Try demo** on the "Not connected" screen (or tap Try demo on the phone screen) to see the request and confirmation screens with sample data. Demo mode makes no network requests.
- Double-tap on the main screen opens the system exit dialog. On the confirmation screen, a double-tap goes back without approving.
- To test with a real PC: on a Mac with Kiro IDE and Node.js 22, run `npx agent-control-tower-g2 setup` and follow the prompts.
