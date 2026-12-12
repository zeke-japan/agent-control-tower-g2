# Agent Control Tower (ACT): troubleshooting

Start with:

```sh
npx agent-control-tower-g2 doctor
```

Doctor only reads; it changes nothing. Every problem it reports comes with a `Fix:` line. Lines marked `✖` are critical; lines marked `!` are warnings.

Running `npx agent-control-tower-g2 setup` again is the general repair. It reuses your account and pairing, rewrites the Hook with the current paths, restores the app copy, and repeats only the checks that have not passed.

Whatever goes wrong, Agent Control Tower does not approve anything by itself. In the worst case Kiro shows its normal prompt on the PC.

## Setup

| Message | Cause | Fix |
|---|---|---|
| `Node.js ... is too old (22 or newer is required)` | Old Node.js | Install the LTS version from <https://nodejs.org>, then run setup again |
| `... already exists and was not created by Agent Control Tower. It was not touched.` | Another file named `~/.kiro/hooks/agent-control-tower.json` | Move or rename that file, then run setup again |
| `Kiro IDE/CLI not detected (~/.kiro is missing)` | Kiro has not been started on this Mac yet | Install and open Kiro, then start a chat session. Setup continues anyway |
| `Preflight check` or `Creating the cloud account` fails | No internet, a proxy, or a firewall blocks HTTPS to the relay | Check the connection, then run the same command again |
| `The existing credentials file cannot be used (credentials_permissions_too_open)` | Someone changed the file mode | `chmod 600 ~/.config/agent-control-tower/credentials.json`, then run setup again |
| `Pairing was not completed within 10 minutes.` | The code expired | `npx agent-control-tower-g2 pair`, enter the new code, then run setup again |
| `Pairing code is invalid or expired.` (phone) | Typo, or the code was already used or expired | Check the code; letters that look alike (O/0, I/1) are accepted. Otherwise get a new code with `pair` |
| `Too many attempts. Wait a minute.` (phone) | Too many wrong codes | Wait one minute |
| `Your glasses did not open Agent Control Tower within 2 minutes.` | The app was not opened on the glasses | Open it on the glasses, then run setup again |
| `No answer from your glasses to the test request.` | The test request was not answered in time | Keep the app open on the glasses, choose Allow when the test appears, then run setup again |
| `Not finished: Widget not added yet; notifications not seen yet.` | The Widget or plugin notifications are not enabled yet | Setup is still complete. See [Widget and notifications](#widget-and-notifications) |
| Setup says the notification step passed, but no pop-up appeared | Notifications are not shown while Agent Control Tower is open on the glasses | Close the app on the glasses (double-tap, then confirm). The test notification stays queued for 30 minutes |

## Kiro shows its normal prompt instead of the glasses

This is the intended behavior when:

- the glasses app is not open (the relay has not heard from it in the last 10 seconds);
- the request is a shell command, a file write, an MCP tool or another tool that can only be decided on the PC;
- the file is not the sample file and not under a folder in your `policy.json`;
- you chose **Use PC** on the glasses;
- the request expired (120 seconds), the network failed, or the file changed before the Allow took effect.

If even the sample file never appears on the glasses:

1. Check that Kiro is not in **Restricted Mode**. Kiro does not run any Hook in an untrusted workspace. Open a project folder (not your home folder) and trust it, then quit Kiro completely (**Command+Q**) and start it again: a trust change takes effect only after a restart.
2. Start a **new** Kiro chat session. Kiro loads Hooks when a session starts.
3. Run `doctor`. If it says `The Hook has never run`, Kiro has not run the Hook. Check steps 1 and 2 and that `~/.kiro/hooks/agent-control-tower.json` exists.
4. If doctor says `Kill switch is ON`, run `rm ~/.config/agent-control-tower/disabled`.
5. Ask Kiro exactly: `Read ~/agent-control-tower-sandbox/hello.txt`. If you or your Kiro settings already allow that read, Kiro does not ask for permission and the Hook does not run.

## My policy.json has no effect

If any rule in the file is broken, the whole file is ignored and only the sample file can be allowed from the glasses. Check the rules in the [install guide](install-guide.md#allow-more-files-for-reading-from-the-glasses-optional). Common causes:

- a path with a trailing `/`, a relative path, or a symbolic link;
- a folder that is your home folder, contains it, or overlaps a Kiro workspace;
- the file is writable by group or others (`chmod 600 ~/.config/agent-control-tower/policy.json`);
- a `shell` section (shell rules are not supported).

## On the glasses

| Screen | Meaning |
|---|---|
| `Not connected. On your PC run: ...` | The phone is not paired. Run the shown command on the Mac and enter the code on the phone |
| `Glasses not connected. You can approve on this phone.` (phone) | The glasses are not connected. Approvals work on the phone screen. See [Known limitations](#known-limitations) if the glasses do not come back after reconnecting |
| `Connection lost. No automatic approval. Reconnecting...` | The phone cannot reach the relay. Nothing is approved. Use the Kiro prompt on the PC |
| `Confirmation expired. Nothing was approved by this device.` | More than 30 seconds passed between Allow and Confirm Allow, or the request was about to expire. Choose Allow again if the request is still there, or decide on the PC |
| `Already handled elsewhere.` | Another device or the PC decided first |
| `Request expired.` | The 120-second request lifetime ended. Kiro shows its prompt on the PC |
| `Decide on your PC.` | You chose Use PC |

To leave the app on the glasses, double-tap and confirm. On the confirmation screen, a double-tap goes back without approving.

The phone screen of the app shows the same request with Allow, Deny and Use PC buttons. Allow and Confirm Allow become active after a short moment (less than a second) so that a stray tap cannot approve.

| Result | Meaning |
|---|---|
| `Allow recorded by the relay. Waiting for your PC.` | Your choice reached the relay; your PC has not picked it up yet |
| `Allow received by your PC. Check Kiro for the result.` | The Kiro Hook on your PC received it. Whether the tool succeeded is shown in Kiro |
| `Not sent: no connection.` | The phone was offline; nothing was sent |
| `Connection problem. Result ... not known yet. Checking...` | The answer was lost after sending. The app checks again and then shows what happened. It does not assume either way |
| `Closed on your PC first.` | Kiro's own prompt took over (timeout, app closed, or Use PC) |

## Widget and notifications

- Use the Even Realities app 2.5.0 or newer.
- Turn on notifications in the Even Realities app: **Settings → General → Notifications → Glasses**: turn on **Glasses notifications**, then **Sources → Plugins → Agent Control Tower**, and **Display → Notification pop-ups**. If you chose **Not now** when the app first asked, turn it on here.
- **Close Agent Control Tower on the glasses.** The Even Realities app does not show notifications while the app is open on the glasses; it shows them after you close it. Your pairing is kept.
- Notifications appear only for an app installed from Even Hub, not for a QR preview.
- Add the Agent Control Tower Widget to the glasses Dashboard (see the [install guide](install-guide.md#5-widget-and-notifications)). `doctor` saying `Widget bound` means the Even Realities app connects to the Widget data; it does not tell whether the Widget is on the Dashboard. Check the glasses.
- The Even Realities app fetches the Widget and notifications on its own schedule (about once a minute), so they can arrive a minute or more after the event.
- The Widget shows `Not connected` after you disconnect the phone or uninstall, and no notifications arrive on that phone. To connect the phone again with the same account, run `npx agent-control-tower-g2 pair` (or `setup`) and enter the new code on the phone.
- Notifications say only "Kiro: Approval needed", "Kiro: Turn ended" or "ACT: Test notification". "Approval needed" is withdrawn when the same Kiro session asks again or ends its turn, and after 10 minutes; "Turn ended" is kept only for the latest turn and expires after 5 minutes; when it reaches the glasses depends on the Even Realities app (it checks for notifications about once a minute) and on the phone and glasses connection. ACT cannot see what you choose in Kiro's own prompt on the PC. Known limitation: after you answer an approval on the PC, the "Kiro: Approval needed" notification can still arrive until that Kiro session asks again or ends its turn, for at most 10 minutes. They never contain paths or commands.

## Known limitations

| Limitation | What you see | What to do |
|---|---|---|
| The glasses screen does not come back by itself after Bluetooth reconnects (for example, the app was opened while the glasses were disconnected or in the case) | The phone shows `Glasses not connected. You can approve on this phone.`; after the glasses reconnect, the glasses still do not show ACT | Close Agent Control Tower and open it again. Until then, approve on the phone screen; notifications keep working |
| ACT cannot see what you choose in Kiro's own prompt on the PC (no Hook runs after it) | After you answer an approval on the PC, a "Kiro: Approval needed" notification can still arrive | Ignore it. It is withdrawn when the same Kiro session asks again or ends its turn, and after 10 minutes at the latest |
| Notification title | The glasses show "Agent Control Tower" as the source of every notification | Expected: the Even Realities app shows the app name |
| Only the latest "Kiro: Turn ended" is kept, and it expires after 5 minutes | Several quick turns give at most one notification. If the Even Realities app does not check in time (it checks about once a minute) or the phone or glasses are disconnected, the notification may not arrive at all | Expected behavior. Delivery depends on the Even Realities app and the connection |

## New phone, or reinstalling the app

Run `npx agent-control-tower-g2 pair` on the Mac and enter the code in the app on the new phone. The phone connection lasts 90 days and is renewed while you use it; after 90 days without use, pair again.

## Uninstall problems

| Message | Fix |
|---|---|
| `Could not delete the cloud account (cloud unreachable?). The credentials file was kept.` | Run `npx agent-control-tower-g2 uninstall` again when you are online |
| `Credentials unreadable (...), so the cloud account was NOT deleted.` | Fix the file as shown (for example `chmod 600 ...`), then run uninstall again |
| `... (still contains other files, e.g. policy.json)` | Your own files were kept. Delete them yourself if you no longer need them |

## Still stuck

Open an issue at <https://github.com/zeke-japan/agent-control-tower-g2/issues> with the output of `doctor`. Doctor prints no tokens or file contents. Check the output before you post it anyway.

Other questions: zeke.labs.contact@gmail.com. Security problems: please report privately, see [SECURITY.md](https://github.com/zeke-japan/agent-control-tower-g2/blob/main/SECURITY.md).
