# Streamroom

A temporary room for screen sharing and voice. The host picks the number of seats, from 2 to 10 (3 by default), when starting a room; open the link, choose a name, and invite your friends. Calls are peer-to-peer, so whoever shares their screen uploads one copy per viewer: big rooms need fast upload. Multiple people can share at once, chat, and send each other files. Invite links expire after 1 hour without a call, unless the host turns on **Keep this room** when starting it: a kept room keeps the same link, and an optional name, until the host deletes it. Everyone who has joined a kept room finds it under **Your rooms** on the start page, with who is inside right now, so the installed app opens straight to it. Only the host can start new rooms. Cloudflare stores invites durably. Bun keeps ordinary invites in memory until restart and saves kept rooms to `data/rooms.json` (a Docker volume in the compose setup). A kept room's board (votes, checklist and notes) stays for 7 days after the room was last visited, so it is there when friends come back; the host can clear it for good from the board. There are no accounts or recordings.

## Quick start

### On your own computer

To try Streamroom or call friends on your Tailscale network, run it with Bun. You don't need Docker or a domain:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open http://localhost:8080. The [local guide](docs/local.md) covers the host passphrase, calling friends over HTTPS, and the limits of this setup.

### Cloudflare

Host the app without leaving your PC running. Use a free Cloudflare account, Workers Static Assets, Durable Objects, and Realtime TURN:

```sh
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler secret put HOST_PASSPHRASE
pnpm exec wrangler secret put TURN_KEY_ID
pnpm exec wrangler secret put TURN_KEY_API_TOKEN
pnpm cf:deploy
```

Create the TURN key and API token in the Cloudflare dashboard under **Realtime > TURN**. Open `https://streamroom.<account-subdomain>.workers.dev`. See the [deploy guide](docs/cloudflare.md) for noninteractive authentication, local testing, costs, and limits.

### Docker

Use Docker Compose on Linux. coturn uses host networking.

```sh
cp .env.example .env
# Set HOST_PASSPHRASE to a long private passphrase.
# Set TURN_SECRET in .env to the output of: openssl rand -base64 32
docker compose up -d --build
```

Open http://localhost:8080. Copy the room's invite link to invite friends. If that port is busy, set `PORT` in `.env`, then use that port in the URL. Stop the stack with `docker compose down`.

## Invite friends over HTTPS

Microphone and screen capture require HTTPS outside localhost. A room link grants access, so share it privately. The host can lock the room and leaves host control to the next participant when leaving.

To host it publicly on a Linux server with Docker:

1. Point a DNS A record for your domain at the server's public IPv4 address.
2. Run the setup script from the repository root and enter the domain when asked:

   ```sh
   scripts/setup.sh
   ```

3. Open or forward the ports it prints: TCP 80 and 443 for Caddy, TCP and UDP 3478 for TURN, UDP 443 for HTTP/3 (optional), and UDP 49160–49200 for relay media.

The script checks Docker, works out whether the server has its own public IP or sits behind a router, and writes `.env`. It generates `TURN_SECRET` and `HOST_PASSPHRASE`, sets `DOMAIN`, binds the app to `127.0.0.1` behind Caddy, and sets `TURN_EXTERNAL_IP` when the server is behind NAT. It also fills an empty `TURN_RELAY_IP` with the local address receiving traffic. Then it starts the `public` profile and checks HTTPS through Caddy. It prints the URL and the host passphrase. Open `https://your-domain`, enter the passphrase, and share the room link. Running it again keeps existing secrets and backs up `.env` to `.env.bak.<timestamp>` before changing it. It doesn't install Docker. It asks before it changes ufw or firewalld rules. Behind a router, it prints the port forwards to this machine's LAN address. If your ISP uses CGNAT, port forwarding cannot work; use a VPS. `--domain`, `--yes` and `--no-start` allow noninteractive runs, and `--help` lists every option.

```sh
scripts/setup.sh status   # network, ports, containers and health checks; changes nothing
scripts/setup.sh update   # git pull --ff-only, then rebuild and restart
scripts/setup.sh stop     # stop the stack; volumes and certificates stay
```

To set it up by hand instead, copy `.env.example` to `.env`, then set `DOMAIN`, `TURN_SECRET` (`openssl rand -base64 32`), `HOST_PASSPHRASE` and `APP_BIND=127.0.0.1`. Set `TURN_EXTERNAL_IP` to the public IP when the host sits behind NAT. `TURN_HOST` can stay empty, because browsers then use the page's hostname, which is `DOMAIN`. Run `docker compose --profile public up -d --build`, and stop it with `docker compose --profile public down`. Caddy handles HTTPS and WebSocket forwarding.

For a private setup, put all friends on the same Tailscale network and use Tailscale Serve to expose the app with HTTPS. Set `TURN_HOST` to a hostname or IP reachable by those friends. Tailscale Serve carries the web connection, not TURN's UDP traffic. Prefer direct peer connections on that network. The bundled coturn policy blocks private peer addresses except its configured relay IP, so relay-only calls across Tailscale may require a deliberately scoped coturn policy change.

## Quality and bandwidth

Video prefers AV1, then VP9, with browser codec fallback. These presets request upper bounds. Capture hardware, browser support, CPU, and the network determine the result.

| Preset | Requested maximum | Video cap per viewer | Upload with one viewer | Upload with two viewers |
| --- | --- | --- | --- | --- |
| Text and code | 2560×1440 at 30 fps | 8 Mbps | 8 Mbps | 16 Mbps |
| Motion and games | 2560×1440 at 60 fps | 12 Mbps | 12 Mbps | 24 Mbps |
| Max (4K) | 3840×2160 at 60 fps | 25 Mbps | 25 Mbps | 50 Mbps |

Each sharer uploads a separate copy to each viewer, even through TURN. Allow extra bandwidth for transport overhead and up to 128 kbps per audio track per viewer. Multiple simultaneous shares add their own upload costs. The Stats panel shows actual codec, resolution, frame rate, bitrate, and connection route.

Voice uses Opus with the browser's echo cancellation and noise suppression. Screen-share audio is sent in stereo with no voice processing.

## In the call

Each friend's seat has a slider for their voice. When a friend shares a screen with sound, the share's caption has its own volume and mute, so you can turn a loud game down and still hear them talk. Both volumes are remembered by the friend's name in this browser, across reconnects and later calls.

The newest share takes the stage until you choose one yourself: pick its tab, draw on it, open it in fullscreen, or pop it out. After that, a friend who starts sharing gets a lit tab and a short note instead of taking over your screen. **Pop out** puts the share in a floating picture-in-picture window, so you can keep watching while you use another app. Fullscreen keeps the screen tabs under the picture, and shows notes like "Cy started sharing" on it, along with any problem the call's banner raises while you watch, even one you've seen before.

**Deafen** (the headphones next to Mute, or **D**) mutes your friends' voices, their screen sound, room sounds and your mic in one step, and your seat shows "Deafened" to everyone. Turning it off puts your mic back as it was; unmuting also brings the room back. While you share, the arrow next to **Stop sharing** changes the quality without restarting the share, so friends keep watching without a break.

If the browser keeps sending your share to a friend at lower quality than you picked, because the connection, the preset's own bitrate cap or your computer can't keep up, a note under the share says who gets a lower-quality share and why. It ignores each friend's first 20 seconds, while the picture ramps up. After that it checks every 2 seconds and appears when 8 of the last 10 checks found the share lowered. It offers each lighter preset as a button: from Max (4K) both Motion and games and Text and code, and from Motion and games, Text and code. **Dismiss** hides it until you change the quality or share again.

If you talk for a moment while muted, a note above Mute says so, once per mute (never while deafened). Your mic is only listened to on your own computer for this; nothing is sent, but it does keep the browser's microphone indicator on while you're muted. The microphone you pick is remembered for the next call. If it's unplugged during a call, the call switches to another mic and tells you which one.

**Room sounds** plays a soft tone when a friend arrives or leaves, and for chat you haven't seen. A friend whose connection drops and comes back within half a minute keeps their place: their screen returns as the same share, so it doesn't announce itself or take your stage, the files they posted still download, and a download from them that was running picks up again. Room sounds stay quiet if they're back within a few seconds. Their voice and screen keep playing while they reconnect, and their seat says Reconnecting until they're back. If a friend's browser crashes, their seat says Reconnecting for about half a minute, nearly a minute if their connection simply vanished (a laptop going to sleep, say), and the leave tone plays if they don't come back; if they were sharing, their screen stays frozen on stage until then. A host who drops and is back within half a minute is still host. A reload, or a restart of the server, still brings everyone back as new arrivals. Turn it off in the menu next to Mute. The tab title shows how many chat messages you haven't read, including ones sent while your connection was down. Tones are skipped while you share system audio, so friends don't hear them. If the room is deleted or expires while you're reconnecting, the call says the room has ended instead of retrying forever.

## Chat and files

Open **Chat** in the call controls to message the room. Web links (http and https) in messages open in a new tab. If friends' messages arrive while you're scrolled up reading older ones, a button at the bottom of the chat says how many and takes you to the first one you missed. Messages travel over the signaling connection. People who join later see the recent history: the newest 100 messages, up to 256 KiB. Each person can send 10 messages in a burst, then one per second. History lives only in server memory. It disappears when the last person leaves, even if they reconnect a moment later, and when the server or Durable Object restarts.

Attach files with the paperclip, or drop them anywhere on the call. A file never touches the server. The chat shows its name and size, and each friend who chooses **Download** receives it directly from the sender's browser over the call's peer connection. The receiver checks the whole file against the sender's SHA-256 before offering **Save**. A short drop of either side's connection to the room doesn't interrupt a download. If the call link itself breaks, the download pauses and continues from where it stopped once the link is back.

Limits:

- Each file can be up to 1 GiB. A receiver can hold up to 2 GiB of downloads at once, counting files still arriving and finished files not yet dismissed.
- The sender must stay in the room with the tab open until everyone has the file. If the sender leaves or reloads the page, their earlier files can no longer be downloaded; share them again. While a friend is still downloading one of your files, **Leave** asks first, and your browser may also ask before you close or reload the tab. A brief connection drop is fine: once the sender is back, their files download again, and a download that was running picks up where it stopped.
- Received files stay in the tab's memory until saved and dismissed, or until the tab leaves the room.

## Board

Open **Board** in the call controls for votes, a checklist and notes the whole room shares. Everyone in the call can add items, edit them in place, tick them off (the item says who ticked it), move them up or down (the arrow buttons, or **Alt+↑** and **Alt+↓** while editing an item), and remove them. Below the checklist is a plain-text notes box several people can type in at once; their edits merge, and your cursor stays where it was. Changes show up for everyone as they're made. If your connection drops, keep editing: your changes are sent when you're back, and friends' changes while you were away arrive then too. While the board is closed, a dot on **Board** says someone changed it. The board shares the side of the screen with the chat, so opening one closes the other.

### Votes

Put a quick question to the room, like "Which game next?" or "Pizza or tacos?". **Start a vote** at the top of the board, write the question and two to six options, and press **Start vote**. Everyone picks one option. The counts, a bar for each option's share, and the names of who picked what update live for everyone. You can change your pick or **Take back my vote** until the vote closes. Use the arrow keys to move between options, the same as any radio group.

The person who started a vote, or the host, can **Close vote**. A closed vote keeps its results and says what won, and stays on the board until someone removes it. Anyone can remove a closed vote, but only the person who started it or the host can remove one that's still open. Leaving withdraws your vote: a ballot on an open vote counts only while you're in the room. Pressing **Leave**, closing or reloading the tab, or staying disconnected past the 30-second reconnect window removes your ballots from open votes, while a brief drop within that window keeps them and closed votes keep their frozen results. Votes cast while your connection is down are sent when you're back, unless the vote closed or was removed while you were away. In that case the board tells you your vote didn't count. If a vote you already sent can't be confirmed after a drop and reconnect, the board checks what currently counts without overwriting a newer pick or restoring a withdrawn ballot. If your intended choice already counts, it says nothing. If a different choice counts, it names that option and says your earlier change couldn't be confirmed. If no vote counts, it flags the poll with "Your vote may not have counted. Vote again." so you can re-cast.

Your browser keeps a private voter key, so your tabs and reloads share one vote: picking in one tab changes the pick in the other. If another tab changes your pick while you press **Take back my vote**, the newer pick stays and the board tells you your vote wasn't taken back. The server checks that each vote change comes from the person it belongs to. Nobody can vote, change a vote, or take one back for someone else, and nobody can close or remove a vote they aren't allowed to. Someone who opens the room in another browser or a private window joins as a separate person. They take up another seat in the call, so friends can see them.

**Copy as Markdown** and **Download .md** export the board: a title with the date, the checklist as `- [x] item (ticked by Ada)` and `- [ ] item`, the votes under a `## Votes` heading with each option's count and voters and the result of closed votes, then the notes under a `## Notes` heading.

If a new vote is refused (for example, because a friend filled the 10-vote limit at the same moment) or can't be confirmed after reconnecting, the board tells you and restores your question and options into the vote form. If a notes or checklist edit is refused, overlaps a friend's edit during IME composition, targets a removed row, gets overwritten by a concurrent rename on the same row, or can't be confirmed after reconnecting, your text is kept under **Unshared notes draft** or **Unshared checklist draft** so you can copy or dismiss it. If a queued move loses both neighboring items, the board tells you it couldn't move that item.

Like chat, the board lives only in server memory. It disappears when the last person leaves, even if they reconnect a moment later, and when the server or Durable Object restarts. Limits: 100 items, 200 characters an item, 20,000 characters of notes, 10 votes with up to 120 characters a question and 60 an option, and up to 256 structs and 2,048 delete ranges per board update (large notes edits split into staged batches that commit atomically, capped at 512 KiB staged per room). After a server upgrade, tabs still running an older build can keep reading the board, and the server refuses their board edits with a prompt to refresh the page. Those older tabs keep a refused notes edit as an unshared draft, but a refused checklist edit from them is lost, so refresh before editing the checklist. If a newer tab joins an older server that does not advertise split staging, notes edits that need splitting stay in **Unshared notes draft** instead of sending partial pieces.

## Point and draw

Press the pen in a shared screen's caption to point and draw on it. Everyone watching that screen sees your pointer with your name, and your ink in your color. Hold the mouse button, or touch and drag, to draw. **Esc** or the pen puts the pen down, and clicks pass through to the page again.

Ink stays until you take it back. **Undo** (the hooked arrow, or **Ctrl+Z**, **Cmd+Z** on a Mac) removes your last stroke, and **Clear my ink** (the bin) removes all of yours. Both show whenever you have ink on the screen in front of you, with the pen up or down. Nobody else can erase your ink, except the person sharing: on their own screen they get **Clear all ink**, which clears everyone's ink on it at once. Friends who join later see the ink that's already there.

Ink belongs to one share. When the person sharing stops, or starts sharing something else, its ink goes. Leaving the room doesn't take your ink off someone else's screen. Ink belongs to you for this visit only: if you leave or reload the page, your earlier ink stays on the screen, but **Undo** and **Clear my ink** no longer reach it. The person sharing can still remove it with **Clear all ink**. Each person can keep up to 200 strokes on one screen, and one screen holds a set amount of ink from everyone together. When you reach either limit, the picture says "Your ink is full here. Undo or clear to draw more." If your connection to the person sharing is coming back after a drop, the pen says **Reconnecting…** and draws nothing until it's back.

To say "look here" without the pen, click the picture. A ring in your color, with your name, pulses at that spot for a few seconds on that screen in everyone's Streamroom (a popped-out picture shows the video alone, without marks). Pinging needs a mouse or touch; there's no keyboard way to pick a spot. A click that only brings the Streamroom window to the front, a click that takes you out of the chat box, and a drag across the picture don't ping. A friend watching a different screen gets a lit tab and a note such as "Ada pinged Ben's screen", but their stage doesn't move; screen readers announce a ping on the screen you're watching. The person sharing hears a short double tone when a friend pings their screen, so they know to look even from another app. Room sounds and Deafen apply to it, and like the other tones it's skipped while they share system audio. With Streamroom Glass on, the ring also appears on their desktop.

The camera in the caption posts a snapshot of the screen to the chat, with the marks that are on it at that moment. It's an ordinary picture file under your name: friends see it in the chat and can save it while you stay in the room, as with any file you send. Pictures larger than 1920 pixels on either side are scaled down.

Pointers and pings travel directly between browsers on a `draw` data channel, as fractions of the shared picture, so they line up on any screen size. Ink goes to the browser of the person sharing, which keeps that screen's ink in one order and passes it on to everyone watching, so every screen shows the same ink. None of it is stored on the server.

### Marks and a pen on the sharer's desktop

The person sharing sees the marks on their own preview in Streamroom. To see them on their real desktop as well, over whatever app they're using, and to draw straight on the desktop, they can run [Streamroom Glass](glass/README.md). It's a small app that draws the marks on a see-through layer. It works on Windows 11 (tested so far in a Windows 11 VM and Windows Server CI, not yet on GPU-backed hardware or mixed DPI), and on Linux desktops with Wayland layer-shell support. On Linux, the marks are tested on Hyprland, and the desktop pen so far only on Sway (in a scripted, headless session), not yet on Hyprland or KDE Plasma, which should work too. GNOME doesn't support it.

1. Build it once with `cargo build --release` in `glass/`, and copy `glass/target/release/streamroom-glass` to a folder on your `PATH`, such as `~/.local/bin`. On Windows, build it the same way or unpack `streamroom-glass.exe` from the `streamroom-glass-windows` `.zip` artifact of a CI run on `main`; see [Glass on Windows](glass/README.md#windows).
2. Share an entire screen in Chrome or Edge, then select **Show marks on my desktop** next to the pen on your own share. The note above the button shows the command to run, with your Streamroom address filled in. **Copy** copies it.
3. Run the command. The button lights up once the marks show on your desktop, ink already drawn included.

To draw on your desktop, select **Pen on desktop** in your share's caption. The first time for each Streamroom tab, Streamroom Glass asks on your desktop first: select **Start drawing** there. A small toolbar then sits at the top of the screen with **Undo**, **Clear mine**, **Clear all** and **Done**. While the pen is out, Streamroom Glass takes the mouse and the **Esc** key, and your strokes reach your friends like ink drawn in the browser. **Done** or **Esc** puts the pen away, and clicks and typing pass straight through to your apps again. On Windows, Win+Alt+P also opens and puts away the pen while your marks show. On Linux you can bind a key to it: on Hyprland, add `bind = SUPER, P, exec, streamroom-glass --toggle` to your config.

The browser asks once for permission to reach apps on this computer. If you block it, Streamroom can't reach the app; allow it again in the site settings next to the address bar. The switch stays on for your next shares. Viewers don't install anything.

This Streamroom needs Streamroom Glass 0.2. An older build says it doesn't match this Streamroom: build it again with `cargo build --release` and copy it over the old one.

On Linux, the marks on your desktop are also in your shared screen, so viewers see each mark twice: their own copy right away, and the one in the video a moment later. Other people's pointers trail behind them the same way. On Windows, Streamroom Glass asks Windows to leave its windows out of screen capture so viewers see each mark once; if Windows doesn't allow it, Glass prints a warning and the marks appear in the video too, as on Linux. Quit it before games with anti-cheat, which may flag a window hidden from capture.

## Install as an app

Streamroom can be installed as an app from Edge or Chrome. On Windows 11, open Streamroom, then select **Install Streamroom** in the address bar, or open the browser menu and select **Apps** > **Install Streamroom**. The app opens in its own window and gets an icon on the Start menu and the taskbar. Room links you open in the app stay in the app's window. Installing needs HTTPS, or `localhost` when you run Streamroom on your own computer.

The icons in `src/web/public` are rendered from `icon.svg`. After you change it, run `scripts/icons.sh` to render them again (it needs `resvg` and ImageMagick).

## Browser limits

Use a desktop Chromium browser for screen capture. Chrome on Windows can share system audio. On Linux, Chrome can capture tab audio but cannot capture whole-system audio through the screen picker. On macOS with Chrome 141 or later, enable system audio when offered. Select a browser tab and enable its audio option in the picker. Available sources depend on the browser and operating system.

Phones and tablets can talk, chat, draw and watch, but their browsers can't capture the screen, so there's no Share button on them. **Share invite link** opens the phone's share sheet. The screen stays on while you're in a call. If the phone holds back friends' sound (it can after a while in the background), a note says so; tap **Play sound**. On iPhone, Fullscreen opens the picture in Safari's own player, without marks.

Media travels between peers, directly or through TURN. The signaling server forwards negotiation messages. Links are bearer access, and the app does not provide identity verification. TURN credentials expire after 12 hours by default. The call fetches new ones at three quarters of that time and hands them to its live connections, so a long call can still recover through the relay.

## Develop and test

Use Bun 1.4.4 for the local server, Node 26 for Vite/Vitest/Wrangler, and pnpm 12.17.0 for all package management. Run `pnpm install`, never `bun install`. Docker uses `oven/bun:1.4.4-slim` as a non-root runtime and Node only to build the web assets.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

For local development, run `pnpm dev:server` and `pnpm dev` in separate terminals. The server serves `dist/web` by default, so run `pnpm build` first for standalone use, then `pnpm start`. Override `PUBLIC_DIR` to serve another directory. Configure TURN environment variables for relay calls. Bun loads `.env` from the current folder automatically, so `pnpm start` picks up your TURN settings; it only relays if coturn is also running (`docker compose up -d coturn`).

Run headless end-to-end tests against the Docker stack:

```sh
pnpm exec playwright install chromium
E2E_BASE_URL=http://localhost:8080 pnpm test:e2e
E2E_BASE_URL=http://localhost:8080 pnpm test:e2e:screenshots
```

If you changed `PORT`, use that port in `E2E_BASE_URL`. Tests use fake media, real peer connections, and real coturn, including a forced relay call. Screenshots go to `docs/screenshots/`. They do not open a visible browser.

CI runs the frozen install, Bun/web/Worker typechecks, unit tests, production build, Wrangler deployment dry-run, and Docker build. End-to-end tests stay local because the host-network TURN path has not been validated on GitHub's Ubuntu runners. Configure the `check` job as a required branch-protection check when publishing the repository.

For local Cloudflare development, run `pnpm cf:dev --port 8787`. Run the same headless suite against that port. The relay test skips explicitly without TURN credentials. See the [Cloudflare deploy guide](docs/cloudflare.md).

The [pnpm 12.17.0 release](https://github.com/pnpm/pnpm/releases/tag/v12.17.0) exists, and [pnpm/action-setup v6 supports pnpm 12](https://github.com/pnpm/action-setup). CI uses that exact pnpm version and Node 26, matching the Docker build stage.

## Host access and invite lifetime

Set `HOST_PASSPHRASE` as a Worker secret or a Bun environment variable. Docker Compose passes it from `.env`. Use a long, private passphrase. With no passphrase, the app logs a warning and allows open room creation and ICE access for development.

The base link asks for the passphrase, then creates an invite on the server. Friends open that invite without a passphrase, even before its creator joins. The first person to join still controls the call, with the existing hand-off order. Each idle invite lasts 1 hour; an active call keeps it alive and departure refreshes the deadline. Unknown and expired invites cannot join or mint TURN credentials.

The `sr_host` cookie lasts 90 days and uses an HMAC-SHA256 signature keyed by the passphrase, HttpOnly, Secure and SameSite=Lax. HTTP localhost omits Secure. Changing the passphrase invalidates existing host sessions. Host login and explicit room creation require a same-origin POST. Login allows eight attempts per IP per minute, best effort per Bun process or Worker isolate. An authenticated host can also start another room by opening `/`.

Guests request ICE with `/api/ice?room=<invite-id>`; a host cookie also authorizes `/api/ice`. Invite links remain bearer access, so anyone with a live invite can request credentials. This protects against base-link visitors, not invite leaks. TURN credentials retain their existing 12-hour lifetime.

## Sharing game audio on Linux

Chrome on Linux doesn't capture a game's system audio through `getDisplayMedia`. During a share, use **Audio source** to choose a normal audio input, Browser audio, or None. Inputs send stereo with echo cancellation, noise suppression and automatic gain control off. Switching sources keeps the same screen-audio path, volume control and stats label. If a switch fails partway, friends it already reached are switched back to the previous sound. The choice is remembered in this browser and capture stops with the share. The app warns when Browser audio has no captured audio track.

To make a game-only input with PulseAudio or PipeWire's PulseAudio compatibility server, install `pactl` and run:

```sh
scripts/linux-game-audio.sh setup
scripts/linux-game-audio.sh status
```

In pavucontrol's Playback tab or KDE audio settings, route **only the game** to **Streamroom Game**. In Streamroom's Audio source, select **Streamroom Game Audio**. The script loops the game back to the default output selected during setup, so you still hear it. Leave your browser and friends' voices on the normal output. Routing the browser into this game sink would capture friends' voices and cause an echo. Headphones remain the best choice.

When finished:

```sh
scripts/linux-game-audio.sh teardown
```

Setup is idempotent and doesn't change the default sink. Teardown checks recorded module IDs and arguments before removing only the modules it created. State is stored under `$XDG_RUNTIME_DIR/streamroom-game-audio` with a per-user fallback in `/tmp`. After an audio-server restart, run teardown before setup again.

On Windows, share **Entire screen** and tick **Also share system audio**. For a browser tab on any supported OS, tick **Also share tab audio**. On macOS Chrome 141 or later, tick system audio when available. A missing or disconnected input produces an error so you can choose another source.

For authenticated headless testing on an isolated Bun or Wrangler port, set the same throwaway `HOST_PASSPHRASE` on the server and `E2E_HOST_PASSPHRASE` on Playwright. `e2e/host-audio.spec.ts` covers login, the seat picker and room-size limits, invite-first joining, HTTP/WS/ICE rejection and screen-audio switching. Existing three-friend and Cloudflare tests also accept that test environment variable. Keep `.dev.vars` ignored and remove it after local testing.

## License

MIT. See [LICENSE](LICENSE).
