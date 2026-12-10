# Streamroom Glass

Streamroom Glass shows the pointers, pings and ink from a Streamroom call on the real desktop of the person sharing their screen, and gives that person a pen to draw on their desktop. It puts a see-through layer over the shared monitor. While the pen is put away, clicks and typing pass straight through it, so you keep using your computer as usual. Viewers don't need it.

It runs on Linux desktops whose compositor supports wlr-layer-shell. The marks are tested on Hyprland. The pen is tested so far only on Sway, in a scripted headless session; Hyprland and KDE Plasma should work too but haven't been tried with it. GNOME doesn't support it. There's no Windows or macOS version yet.

Version 0.2 speaks version 2 of the protocol, which needs a Streamroom from the same release or later. An older Streamroom tab says the app is the wrong version; so does a new tab with Glass 0.1. Rebuild Glass after updating Streamroom.

## Build

You need [Rust](https://rustup.rs) 1.88 or newer. No other libraries are needed to build it. To show names next to pointers and on the pen's buttons, it finds a font with `fc-match` (part of fontconfig, installed on most desktops); without it, the name tags are empty and the buttons show only their icons.

```sh
cd glass
cargo build --release
```

The app is `target/release/streamroom-glass`. Copy it anywhere on your `PATH`.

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

- Select **Pen on desktop** on your own share in Streamroom. The first time for each Streamroom tab, a **Start drawing** button appears at the top of your screen; click it to let that tab open the pen. After that, the button in Streamroom opens it straight away, until the tab reloads or reconnects to Glass. If you leave **Start drawing** alone, it goes away after 20 seconds.
- Run `streamroom-glass --toggle`, best from a keyboard shortcut. It opens the pen, or puts it away if it's open. In Hyprland, add this to `hyprland.conf`:

  ```
  bind = SUPER, P, exec, streamroom-glass --toggle
  ```

While the pen is open, a toolbar sits at the top centre of the shared monitor, with a light in your ink colour. Drag anywhere else to draw. Everyone in the call sees your strokes, as they see strokes drawn in the browser.

- **Undo** takes back your last stroke. **Clear mine** removes all of your strokes on this share.
- **Clear all** removes everyone's strokes on your share, for everyone.
- **Done**, Esc, or `--toggle` puts the pen away, and clicks pass through again.

Ink stays until whoever drew it undoes or clears it, or you clear all of it, or the share ends.

The pen needs a mouse and a keyboard (for Esc). Without either, it stays put away.

## How it works

Your Streamroom tab keeps the ink on your share in order and sends it to friends over the call's `draw` data channel. When the switch is on, the tab also sends your share's board to `ws://127.0.0.1:47291`, one small JSON message each: first everything already drawn, then every change. The app paints it on a layer-shell surface on the Overlay layer.

That surface has an empty input region and never takes keyboard focus while the pen is put away. While the pen is open, it takes every click on that monitor and the keyboard, so Esc works. While **Start drawing** is showing, it takes clicks on that button only.

- The app listens on 127.0.0.1 only and accepts connections only from the `--origin` addresses, with a `Host` of `127.0.0.1:47291` or `localhost:47291`.
- One tab at a time: a newer tab takes over and the older one stops trying. A tab that takes over has to be allowed with **Start drawing** again.
- `--toggle` talks to the running app over `$XDG_RUNTIME_DIR/streamroom-glass.sock`, which only your user can open. The app checks that `$XDG_RUNTIME_DIR` belongs to your user and is private to it (0700), removes the socket when it exits normally, and replaces only a stale socket left behind after a crash.
- It sends your Streamroom tab only your own pen strokes and whether the pen is open. It doesn't read the screen, send input anywhere else or keep anything.

Known limits:

- The layer is part of your screen share, so viewers also see the marks and the toolbar in the video, a moment after their own copy.
- Fractional display scaling isn't handled yet: on a monitor scaled to 125% or 150%, lines are drawn at the next whole scale.
- Rotated monitors are matched by their rotated size. This was tested with a scripted Streamroom tab, not a real browser capture of a rotated monitor.
- Each point of a stroke being drawn is repainted every frame, so a very long stroke (thousands of points, a minute of drawing) makes the layer slower to follow, down to about 15 frames a second at 4K. Finished ink is kept and isn't repainted.
- On a 4K monitor the layer can use up to about 200 MB of memory for its copies of the ink.
- If you press Ctrl+C, the `--toggle` socket file stays until the next start; `--toggle` then says Streamroom Glass isn't running.
