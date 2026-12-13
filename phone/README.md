# Phone

A fast, phone-first page for CliDeck. From your phone you can:

- see every session, grouped by project, with the ones that need you first
- read each session's chat history
- send prompts
- answer approval prompts
- get push notifications

The page listens only on `127.0.0.1`. Tailscale publishes it to your own devices over HTTPS.

## Set up

1. Install the plugin on the computer that runs CliDeck:

   ```bash
   clideck plugin install ./phone
   ```

2. Publish the page to your tailnet. The default port is 7843:

   ```bash
   tailscale serve --bg 7843
   ```

   Never use `tailscale funnel` for this page. Funnel puts it on the public internet, and the page can type into your terminals.

3. Run `clideck phone/status`. It shows the address to open on the phone when Tailscale is installed on this computer.

4. Create a pairing code with `clideck phone/pair`, or with the **Pair a phone** button on the plugin's Settings card. The code works once and expires after 10 minutes.

5. Open the address in Chrome on the phone and enter the code. The phone stays paired until you unpair it or revoke it.

6. To get notifications, open the page's menu and turn notifications on. Installing the page to the home screen from Chrome gives it its own icon and window.

## Starting a session from the phone

Press **+ New session** at the top of the session list. Choose the agent (Claude Code, Codex or OpenCode), one of CliDeck's projects and, if you like, a name. Without one it gets a random name, as at the desk. The session starts in the project's folder and opens in Chat, ready for its first prompt.

A Claude Code session started this way is given a first prompt, "hi", typed into its terminal once its input box shows. CliDeck only treats a Claude Code session as ready after its first turn: until then, prompts from the phone, `clideck ask` from other sessions and monitors all wait. If the folder trust question shows first, answer it and the prompt follows. The plugin stops waiting after 90 seconds. The prompt and the agent's reply show in the chat, without a notification.

The phone cannot choose any other folder: only projects set up in CliDeck are offered. A new session gets the terminal size of the desk session you used most recently, or 120 by 40, so it is laid out for the desk, not for the phone.

## Pressing Esc

The Terminal tab has an **Esc** button. It presses Esc in the session's terminal, as if typed at the desk. Use it to cancel a question the phone shows no answer card for, such as Claude Code's tick-box questions: once the question is gone, a message you sent from the phone is delivered. While the agent is working, Esc interrupts it, so the phone asks first.

## Closing a session

On a session's page, the menu has **Close this session**. It does what closing does at the desk: the agent stops, and CliDeck removes the session and its chat. The agent's own conversation files outside CliDeck are not touched. The phone asks first, and a close cannot be undone.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Port | 7843 | The local port the page listens on. Point `tailscale serve` or your reverse proxy at it. |
| Access | Paired phones | **Paired phones**: each phone needs a one-time code, and notifications work over HTTPS (for example Tailscale). **Trusted network, no pairing**: plain HTTP on a network you trust, no notifications. See Using it without pairing below. |
| Allowed host names | (empty) | Trusted network mode only: the names phones use to open the page, such as `mybox`. IPv4 addresses and `localhost` always work. |
| Notify when a session needs you | On | Push when an approval prompt appears. |
| Notify for clideck notify messages | On | Push the messages agents send with `clideck notify`. |
| Notify for every finished reply | Off | Push each final reply. |
| Answer OpenCode approvals from the phone | Off | See OpenCode approvals below. |

No push is sent while the page is open and visible on a phone.

### Using it without pairing

Set **Access** to **Trusted network, no pairing** only when the page is reachable from a network you trust, such as your home LAN behind a reverse proxy. In this mode:

- Any browser that can reach the page can read your sessions, send prompts and answer approvals. No code or cookie is needed.
- Requests that change anything must still come from the page itself.
- The page refuses host names other than IPv4 addresses, `localhost` and the ones in **Allowed host names**, so a web page cannot reach it under its own domain name (DNS rebinding). Your reverse proxy should pass the original `Host` header through.
- Over plain HTTP, Chrome does not allow notifications. Everything else works. Chrome's setting that treats an insecure address as secure turns notifications on for that phone.
- All browsers share one notification history, so notifications are reliable on one browser only.
- Switching back to **Paired phones** disconnects every browser that came in without it and drops their notifications.

## Commands

| Command | What it does |
| --- | --- |
| `clideck phone/status` | Port, address, paired phones, push subscriptions and the next setup step. |
| `clideck phone/pair` | A one-time pairing code. |
| `clideck phone/devices` | Lists paired phones. |
| `clideck phone/devices revoke <id>` | Unpairs a phone and stops its notifications. |

## Agent support

| | Claude Code and Codex | OpenCode |
| --- | --- | --- |
| Status and chat history | Yes | Yes |
| Sending prompts | Through CliDeck's request receipts. A retry with the same request never sends twice. Stopped sessions are resumed. | Through CliDeck's prompt path. The session must be running. |
| Live reply while it works | Codex: yes, for prompts sent from the phone. Claude Code: no. The phone shows "Working…", then the final reply. | No. The phone shows "Working…", then the final reply. |
| Approval prompts | Claude Code: answered from the phone. Codex: answered at the desk. | Answered at the desk unless the setting is on. |

### How a prompt is sent

- If the agent is busy, the prompt waits and is retried every 5 seconds for up to 10 minutes. It is sent once the agent is free.
- If CliDeck cannot confirm delivery, the prompt is marked "Not confirmed" and is never resent automatically. For Claude Code and Codex, clear it at the desk in the session's error notice. For OpenCode, check the chat on the phone and press **I checked, clear**.

### How an approval is answered

Each prompt the phone shows has an ID. When you tap a choice, the plugin types its number only if that same prompt is still showing in CliDeck. If the prompt was answered at the desk, or a different prompt replaced it, the tap is refused and the phone shows the current state. Nothing stray is typed into the session.

### OpenCode approvals

Check this before turning the setting on. When OpenCode next asks for permission, look at its session in the CliDeck desktop. If it shows as needing you with numbered choices, and typing the number answers it, turn the setting on. Otherwise leave it off, and the phone will tell you to answer at the desk.

## Security

- The page listens only on `127.0.0.1`. Tailscale serve makes it reachable from your tailnet only.
- With pairing on, every request needs the pairing cookie. Only a hash of each phone's token is stored. In Trusted network mode, see Using it without pairing.
- Requests that change anything must come from the page itself (same origin, JSON body).
- Pairing codes are 8 characters, single use, valid for 10 minutes and destroyed after 5 wrong attempts.
- Push messages carry no text. The phone fetches the text from your computer when a push arrives, so the push service sees nothing readable. Only the Chrome (Google), Firefox and Edge push services are accepted. Safari is not supported. A refused subscription is logged with the reason.

## Known limits

- After CliDeck or the plugin restarts, a session's status shows as unknown until its next update. A prompt that was already open is not known until it changes. Check at the desk if a session may be waiting.
- Spotting approval prompts relies on CliDeck reading the terminal screen, which can occasionally miss one.
- The prompt check compares against the last prompt CliDeck reported. If you answer at the desk in the fraction of a second before CliDeck reports the change, a phone tap that arrives in that gap can still be typed. Closing that gap needs CliDeck to check and type in one step.
- Chat history shows your messages and the agent's final replies, not tool output.
- A desktop session's reply streams to the phone only when the prompt came from the phone. Other replies appear when they finish.

## Data

The plugin keeps `phone.json` in its private CliDeck data folder. It holds the hashed device tokens, push subscriptions, the push signing key and recent phone prompts.
