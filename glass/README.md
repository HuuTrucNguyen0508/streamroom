# Streamroom Glass

Streamroom Glass shows the pointers, pings and ink from a Streamroom call on the real desktop of the person sharing their screen, and gives that person a pen to draw on their desktop. It puts a see-through layer over the shared monitor. While the pen is put away, clicks and typing pass straight through it, so you keep using your computer as usual. Viewers don't need it.

It runs on Windows 11 and on Linux desktops whose compositor supports wlr-layer-shell. On Linux, the marks are tested on Hyprland. The pen is tested so far only on Sway, in a scripted headless session; Hyprland and KDE Plasma should work too but haven't been tried with it. GNOME doesn't support it. On Windows 11, it has been tested so far in a Windows 11 VM and Windows Server CI, not yet on GPU-backed hardware or mixed/fractional DPI; see [Windows](#windows) for how to build and run it and what's different. There's no macOS version yet.

Version 0.2 speaks version 2 of the protocol, which needs a Streamroom from the same release or later. An older Streamroom tab says the app is the wrong version; so does a new tab with Glass 0.1. Rebuild Glass after updating Streamroom.

## Build

You need [Rust](https://rustup.rs) 1.88 or newer. No other libraries are needed to build it. To show names next to pointers and on the pen's buttons, it finds a font with `fc-match` (part of fontconfig, installed on most desktops); without it, the name tags are empty and the buttons show only their icons.

```sh
cd glass
cargo build --release
```

The app is `target/release/streamroom-glass`. Copy it anywhere on your `PATH`. To build it on Windows, see [Windows](#windows).

## Run

```sh
streamroom-glass --origin https://streamroom.example.com
```

`--origin` is the address of your Streamroom, exactly as the address bar shows it, without a path. Only Streamroom pages at that address can connect. Give `--origin` more than once to allow several addresses, for example `--origin http://localhost:5173` while developing.

Then share an entire screen in Streamroom and select **Show marks on my desktop** next to the pen on your own share. The command Streamroom shows there already has your address filled in.

At start, the app lists your monitors with their sizes on the desktop. It works out which one you share from the shape of the shared picture. If two monitors have the same shape, the note above the button says so and lists them; start the app again with `--output` and the monitor's name:

```sh
streamroom-glass --origin https://streamroom.example.com --output DP-1
```

Stop it with Ctrl+C. Stopping it, closing the tab or stopping the share clears the layer.

## Draw on your desktop

Once your marks show on the desktop, open the pen in either of two ways:

- Select **Pen on desktop** on your own share in Streamroom. The first time for each Streamroom tab, a **Start drawing** button appears at the top of your screen; click it to let that tab open the pen. After that, the button in Streamroom opens it straight away, until the tab reloads or reconnects to Glass. If you leave **Start drawing** alone, it goes away after 20 seconds. It ignores clicks for its first half second on the screen, so a click meant for whatever was there can't start the pen. Once it goes away unanswered, the tab can't bring it back for 3 seconds, so it can't stay on your screen by asking again and again; select **Pen on desktop** again after that.
- Run `streamroom-glass --toggle`, best from a keyboard shortcut. It opens the pen, or puts it away if it's open. In Hyprland, add this to `hyprland.conf`:

  ```
  bind = SUPER, P, exec, streamroom-glass --toggle
  ```

  On Windows, press Win+Alt+P instead; `--toggle` isn't used there.

While the pen is open, a toolbar sits at the top centre of the shared monitor, with a light in your ink colour. Drag anywhere else to draw. Everyone in the call sees your strokes, as they see strokes drawn in the browser.

- **Undo** takes back your last stroke. **Clear mine** removes all of your strokes on this share.
- **Clear all** removes everyone's strokes on your share, for everyone.
- **Done**, Esc, or `--toggle` (Win+Alt+P on Windows) puts the pen away, and clicks pass through again.

Ink stays until whoever drew it undoes or clears it, or you clear all of it, or the share ends.

The pen needs a mouse and a keyboard (for Esc). Without either, it stays put away.

## Windows

Glass runs on Windows 11 as a console app, with no installer.

### Build and run on Windows

Download the `streamroom-glass-windows` artifact from a CI run on `main` (GitHub downloads it as a `.zip` file) and unpack `streamroom-glass.exe`, or build it yourself with [Rust](https://rustup.rs) 1.88 or newer and its default MSVC toolchain (rustup asks to install the Visual Studio C++ build tools if they're missing):

```powershell
cd glass
cargo build --release
```

Names on pointers and buttons use Segoe UI, which comes with Windows. The app is `target\release\streamroom-glass.exe`. Open PowerShell or Terminal in its folder and run:

```powershell
.\streamroom-glass.exe --origin https://streamroom.example.com
```

The command Streamroom shows in your share's note is already in this form. Monitors are named `DISPLAY1`, `DISPLAY2` and so on, so when two have the same shape, add for example `--output DISPLAY2`. Stop it with Ctrl+C, or close the window.

### Draw on Windows

Win+Alt+P opens the pen, or puts it away if it's open. It works only while your share's marks show on your desktop. Esc or **Done** puts the pen away. While the pen is open, Glass holds Esc for the whole system, so if another window comes to the front, the pen goes away and Esc reaches your apps again. If another program already has Win+Alt+P or Esc, Glass says so in its window, and the pen opens only from Streamroom, or not at all without Esc.

### What's different on Windows

- Glass asks Windows to hide its windows from screen capture (`WDA_EXCLUDEFROMCAPTURE`), so friends normally see each mark once, in their own layer, not again a moment later in the video. This is best-effort: if Windows doesn't support it or refuses the call, Glass prints a warning and keeps running with the marks visible in the share video, as on Linux.
- The `.exe` inside the CI `.zip` artifact isn't signed. SmartScreen warns about it the first time (select **More info**, then **Run anyway**), Windows Defender may still flag an unsigned binary, and Smart App Control may block it outright. Download only from CI runs on `main`, or build it from source on that computer.
- Anti-cheat software may flag a window that's hidden from screen capture. Quit Glass before you start a game with anti-cheat.
- Apps in exclusive fullscreen, such as some games, draw over Glass. Use their borderless or windowed mode.
- Other always-on-top windows can sit above it, for example the taskbar after you click it.
- It draws on one monitor, the one you share.

## How it works

Your Streamroom tab keeps the ink on your share in order and sends it to friends over the call's `draw` data channel. When the switch is on, the tab also sends your share's board to `ws://127.0.0.1:47291`, one small JSON message each: first everything already drawn, then every change.

On Linux, the app paints it on a layer-shell surface on the Overlay layer. That surface has an empty input region and never takes keyboard focus while the pen is put away. While the pen is open, it takes every click on that monitor and the keyboard, so Esc works. While **Start drawing** is showing, it takes clicks on that button only.

On Windows, the app uses two see-through, always-on-top windows over the shared monitor, both requesting capture exclusion (`WDA_EXCLUDEFROMCAPTURE`), and neither ever takes the foreground from your apps. The ink window lets every click through while the pen is put away and takes every click while it's open. A second, small window holds **Start drawing**, and only it takes clicks while that's showing. Esc and Win+Alt+P are system-wide hotkeys, held only while they do something. Should Windows refuse to let go of one, Glass tries again for 2 seconds and then quits, which gives it back.

- The app listens on `127.0.0.1:47291` only and checks the `Origin` header against `--origin` and `Host` against `127.0.0.1:47291` or `localhost:47291`. That restricts browser pages, not other local programs on the same computer. On a shared or multi-user Windows PC, another signed-in user can still reach `127.0.0.1:47291` with forged headers while Glass is running, or bind port `47291` when Glass is not running (or during a restart) to catch your browser tab's next reconnect.
- One tab at a time: a newer tab takes over and the older one stops trying. A tab that takes over has to be allowed with **Start drawing** again.
- On Linux, `--toggle` talks to the running app over `$XDG_RUNTIME_DIR/streamroom-glass.sock`, which only your user can open. The app checks that `$XDG_RUNTIME_DIR` belongs to your user and is private to it (0700), removes the socket when it exits normally, and replaces only a stale socket left behind after a crash.
- It sends your Streamroom tab only your own pen strokes and whether the pen is open. It doesn't read the screen, send input anywhere else or keep anything.

Known limits (for Windows, see also [What's different on Windows](#whats-different-on-windows)):

- On Linux, the layer is part of your screen share, so viewers also see the marks and the toolbar in the video, a moment after their own copy.
- On Linux, fractional display scaling isn't handled yet: on a monitor scaled to 125% or 150%, lines are drawn at the next whole scale.
- Rotated monitors are matched by their rotated size. This was tested with a scripted Streamroom tab, not a real browser capture of a rotated monitor.
- Each point of a stroke being drawn is repainted every frame, so a very long stroke (thousands of points, a minute of drawing) makes the layer slower to follow, down to about 15 frames a second at 4K. Finished ink is kept and isn't repainted.
- On a 4K monitor the layer can use up to about 200 MB of memory for its copies of the ink.
- On Linux, if you press Ctrl+C, the `--toggle` socket file stays until the next start; `--toggle` then says Streamroom Glass isn't running.
