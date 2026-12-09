//! The overlay on Wayland compositors with wlr-layer-shell (Hyprland, Sway, KDE): a full-screen surface
//! on the Overlay layer of the shared monitor. It takes no clicks and no keyboard focus, except while
//! the pen is on (every click, and Esc) or asking (clicks on "Start drawing" only).

use std::net::TcpListener;
use std::sync::Arc;
use std::time::{Duration, Instant};

use smithay_client_toolkit::compositor::{CompositorHandler, CompositorState, FrameCallbackData, Region};
use smithay_client_toolkit::dispatch2::Dispatch2;
use smithay_client_toolkit::globals::ProvidesBoundGlobal;
use smithay_client_toolkit::output::{OutputHandler, OutputState};
use smithay_client_toolkit::reexports::calloop::channel::{self, Event as ChannelEvent};
use smithay_client_toolkit::reexports::calloop::ping::{self, Ping};
use smithay_client_toolkit::reexports::calloop::timer::{TimeoutAction, Timer};
use smithay_client_toolkit::reexports::calloop::{EventLoop, LoopHandle, RegistrationToken};
use smithay_client_toolkit::reexports::calloop_wayland_source::WaylandSource;
use smithay_client_toolkit::registry::{ProvidesRegistryState, RegistryState};
use smithay_client_toolkit::seat::pointer::{
    CursorIcon, PointerEvent, PointerEventKind, PointerHandler, ThemeSpec, ThemedPointer,
};
use smithay_client_toolkit::seat::{Capability, SeatHandler, SeatState};
use smithay_client_toolkit::shell::WaylandSurface;
use smithay_client_toolkit::shell::wlr_layer::{
    Anchor, KeyboardInteractivity, Layer, LayerShell, LayerShellHandler, LayerSurface, LayerSurfaceConfigure,
};
use smithay_client_toolkit::shm::slot::SlotPool;
use smithay_client_toolkit::shm::{Shm, ShmHandler};
use smithay_client_toolkit::{delegate_registry, registry_handlers};
use tiny_skia::Pixmap;
use wayland_client::globals::registry_queue_init;
use wayland_client::protocol::{wl_compositor, wl_keyboard, wl_output, wl_pointer, wl_seat, wl_shm, wl_surface};
use wayland_client::{Connection, Proxy, QueueHandle, WEnum};

use crate::app::{App, Input, Pointer, Target};
use crate::inbox::Inbox;
use crate::monitor::Output;
use crate::protocol::Inbound;
use crate::render::{self, Renderer, Scene};
use crate::server::{self, Event, Outbox};
use crate::toggle;
use crate::toolbar::{Rect, Toolbar, View};

/// evdev codes.
const BTN_LEFT: u32 = 0x110;
const KEY_ESC: u32 = 1;
/// Server events waiting for the event loop, at most.
const INBOX: usize = 256;
/// Server events handled in one turn of the event loop, so the compositor's events get theirs.
const BATCH: usize = 64;

pub fn run(listener: TcpListener, origins: Vec<String>, wanted: Option<String>) -> Result<(), String> {
    let conn = Connection::connect_to_env().map_err(|e| format!("Can't reach the Wayland compositor: {e}"))?;
    let (globals, queue) = registry_queue_init(&conn).map_err(|e| e.to_string())?;
    let qh = queue.handle();
    let mut event_loop: EventLoop<Glass> = EventLoop::try_new().map_err(|e| e.to_string())?;
    WaylandSource::new(conn.clone(), queue).insert(event_loop.handle()).map_err(|e| e.to_string())?;

    let compositor = CompositorState::bind(&globals, &qh).map_err(|_| "The compositor has no wl_compositor.")?;
    let layer_shell = LayerShell::bind(&globals, &qh)
        .map_err(|_| "This compositor doesn't support wlr-layer-shell (Hyprland, Sway and KDE do; GNOME doesn't).")?;
    let shm = Shm::bind(&globals, &qh).map_err(|_| "The compositor has no wl_shm.")?;

    let inbox = Arc::new(Inbox::new(INBOX));
    let (wake, woken) = ping::make_ping().map_err(|e| e.to_string())?;
    let (sender, waker) = (inbox.clone(), wake.clone());
    let outbox = server::start(server::Config { origins }, listener, move |e| {
        if sender.push(e) {
            waker.ping();
        }
    });
    event_loop.handle().insert_source(woken, |_, _, glass: &mut Glass| glass.drain()).map_err(|e| e.to_string())?;

    let (toggles, toggled) = channel::channel();
    let _toggle = match toggle::path() {
        Some(path) => match toggle::listen(&path, move || {
            let _ = toggles.send(());
        }) {
            Ok(listener) => Some(listener),
            Err(e) => {
                eprintln!("--toggle won't work: can't listen on {}: {e}", path.display());
                None
            }
        },
        None => {
            eprintln!("--toggle won't work: XDG_RUNTIME_DIR isn't set.");
            None
        }
    };
    event_loop
        .handle()
        .insert_source(toggled, |event, _, glass: &mut Glass| {
            if let ChannelEvent::Msg(()) = event {
                let now = glass.now();
                eprintln!("--toggle: {}", glass.app.toggle(now));
                glass.dirty = true;
                glass.update();
            }
        })
        .map_err(|e| e.to_string())?;

    let mut glass = Glass {
        registry: RegistryState::new(&globals),
        outputs: OutputState::new(&globals, &qh),
        seats: SeatState::new(&globals, &qh),
        compositor,
        layer_shell,
        shm,
        pool: None,
        conn,
        qh: qh.clone(),
        handle: event_loop.handle(),
        timer: None,
        app: App::new(wanted),
        outbox,
        renderer: Renderer::new(render::system_font()),
        overlay: None,
        devices: None,
        pointer_at: None,
        cursor: None,
        dirty: false,
        started: Instant::now(),
        monitors: String::new(),
        inbox: inbox.clone(),
        wake,
    };
    let result = event_loop.run(None, &mut glass, |_| {}).map_err(|e| e.to_string());
    inbox.close();
    result
}

struct Overlay {
    layer: LayerSurface,
    output: String,
    wl_output: wl_output::WlOutput,
    /// Logical size and integer scale, from the compositor.
    size: Option<(u32, u32)>,
    scale: u32,
    frame_pending: bool,
    pixmap: Option<Pixmap>,
    /// The input region and keyboard last set: what the overlay takes, and the toolbar's rect.
    applied: SurfaceInput,
}

struct Glass {
    registry: RegistryState,
    outputs: OutputState,
    seats: SeatState,
    compositor: CompositorState,
    layer_shell: LayerShell,
    shm: Shm,
    pool: Option<SlotPool>,
    conn: Connection,
    qh: QueueHandle<Glass>,
    handle: LoopHandle<'static, Glass>,
    /// Wakes the app when a pointer idles out, a held point is due, or asking gives up.
    timer: Option<(RegistrationToken, f64)>,
    app: App,
    outbox: Outbox,
    renderer: Renderer,
    overlay: Option<Overlay>,
    devices: Option<SeatDevices>,
    /// Where the pointer is on the overlay, if it's there.
    pointer_at: Option<(f32, f32)>,
    /// The cursor last set on the overlay.
    cursor: Option<CursorIcon>,
    dirty: bool,
    started: Instant,
    /// The monitor list last printed.
    monitors: String,
    inbox: Arc<Inbox>,
    /// Brings the loop back to `drain`.
    wake: Ping,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Clicks {
    #[default]
    None,
    Toolbar(Rect),
    All,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct SurfaceInput {
    clicks: Clicks,
    keyboard: bool,
}

impl SurfaceInput {
    fn before_frame(self, wanted: Self) -> Self {
        let clicks =
            if self.clicks == wanted.clicks || wanted.clicks == Clicks::All { self.clicks } else { Clicks::None };
        Self { clicks, keyboard: self.keyboard && wanted.keyboard }
    }

    fn set(self, layer: &LayerSurface, compositor: &CompositorState) -> Result<(), ()> {
        if self.clicks == Clicks::All {
            layer.set_input_region(None);
        } else {
            let region = input_region(compositor).ok_or(())?;
            if let Clicks::Toolbar(r) = self.clicks {
                let x = r.x.floor();
                let y = r.y.floor();
                region.add(x as i32, y as i32, ((r.x + r.w).ceil() - x) as i32, ((r.y + r.h).ceil() - y) as i32);
            }
            layer.set_input_region(Some(region.wl_region()));
        }
        let keyboard = if self.keyboard { KeyboardInteractivity::Exclusive } else { KeyboardInteractivity::None };
        layer.set_keyboard_interactivity(keyboard);
        Ok(())
    }
}

fn input_region(
    compositor: &impl ProvidesBoundGlobal<wl_compositor::WlCompositor, { CompositorState::API_VERSION_MAX }>,
) -> Option<Region> {
    // Smithay returns an inert region when the constructor request fails.
    Region::new(compositor).ok().filter(|region| region.wl_region().is_alive())
}

fn frame_work(frame_pending: bool, repaint: bool, deadline: Option<f64>) -> (bool, Option<f64>) {
    (!frame_pending && repaint, deadline)
}

fn cursor_icon(clicks: Clicks, bar: Option<(&Toolbar, View)>, x: f32, y: f32) -> Option<CursorIcon> {
    match (clicks, bar) {
        (Clicks::None, _) => None,
        (_, Some((b, view))) if b.hit(x, y).is_some_and(|button| view.enabled(button)) => Some(CursorIcon::Pointer),
        (Clicks::All, Some((b, _))) if !b.contains(x, y) => Some(CursorIcon::Crosshair),
        _ => Some(CursorIcon::Default),
    }
}

struct SeatDevices {
    seat: wl_seat::WlSeat,
    pointer: ThemedPointer,
    keyboard: Option<wl_keyboard::WlKeyboard>,
}

impl SeatDevices {
    fn release_keyboard(&mut self) {
        if let Some(keyboard) = self.keyboard.take()
            && keyboard.version() >= 3
        {
            keyboard.release();
        }
    }
}

impl Drop for SeatDevices {
    fn drop(&mut self) {
        self.release_keyboard();
    }
}

fn pick_seat<T: PartialEq>(current: Option<&T>, seats: impl Iterator<Item = (T, bool, bool)>) -> Option<(T, bool)> {
    seats
        .filter(|(_, pointer, _)| *pointer)
        .min_by_key(|(seat, _, keyboard)| (!keyboard, current != Some(seat)))
        .map(|(seat, _, keyboard)| (seat, keyboard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::ASK_MS;
    use crate::toolbar::{Button, Kind};

    #[test]
    fn escape_cancels_keyboard_capture_while_focus_is_pending() {
        assert!(is_escape(Input::Keyboard, KEY_ESC, WEnum::Value(wl_keyboard::KeyState::Pressed)));
        assert!(is_escape(Input::All, KEY_ESC, WEnum::Value(wl_keyboard::KeyState::Pressed)));
        assert!(!is_escape(Input::None, KEY_ESC, WEnum::Value(wl_keyboard::KeyState::Pressed)));
        assert!(!is_escape(Input::Keyboard, KEY_ESC, WEnum::Value(wl_keyboard::KeyState::Released)));
    }

    #[test]
    fn a_failed_region_constructor_cannot_supply_an_input_region() {
        use smithay_client_toolkit::error::GlobalError;
        use std::os::unix::net::UnixStream;

        struct MissingCompositor(wl_compositor::WlCompositor);

        impl ProvidesBoundGlobal<wl_compositor::WlCompositor, { CompositorState::API_VERSION_MAX }> for MissingCompositor {
            fn bound_global(&self) -> Result<wl_compositor::WlCompositor, GlobalError> {
                Ok(self.0.clone())
            }
        }

        let (client, _server) = UnixStream::pair().unwrap();
        let connection = Connection::from_socket(client).unwrap();
        let compositor = MissingCompositor(wl_compositor::WlCompositor::inert(connection.backend().downgrade()));
        assert!(input_region(&compositor).is_none());
    }

    #[test]
    fn only_enabled_toolbar_buttons_show_the_pointer_cursor() {
        let bar = Toolbar::layout(Kind::Pen, 800.0, &|_| None);
        let mut view = View { kind: Kind::Pen, accent: [255; 3], hover: None, pressed: None, mine: false, any: false };
        let at = |button, view| {
            let (_, rect) = bar.buttons.iter().find(|(b, _)| *b == button).unwrap();
            cursor_icon(Clicks::All, Some((&bar, view)), rect.x + 1.0, rect.y + 1.0)
        };
        assert_eq!(at(Button::Done, view), Some(CursorIcon::Pointer));
        assert_eq!(at(Button::Undo, view), Some(CursorIcon::Default));
        assert_eq!(at(Button::ClearMine, view), Some(CursorIcon::Default));
        assert_eq!(at(Button::ClearAll, view), Some(CursorIcon::Default));
        view.mine = true;
        view.any = true;
        assert_eq!(at(Button::Undo, view), Some(CursorIcon::Pointer));
        assert_eq!(at(Button::ClearAll, view), Some(CursorIcon::Pointer));
        assert_eq!(cursor_icon(Clicks::All, Some((&bar, view)), 50.0, 100.0), Some(CursorIcon::Crosshair));
    }

    #[test]
    fn toolbar_input_waits_for_its_buffer_and_teardown_does_not() {
        let off = SurfaceInput::default();
        let asking =
            SurfaceInput { clicks: Clicks::Toolbar(Rect { x: 10.0, y: 10.0, w: 30.0, h: 20.0 }), keyboard: false };
        let focusing = SurfaceInput { clicks: Clicks::None, keyboard: true };
        let drawing = SurfaceInput { clicks: Clicks::All, keyboard: true };
        assert_eq!(off.before_frame(asking), off);
        assert_eq!(asking.before_frame(focusing), off);
        assert_eq!(focusing.before_frame(drawing), focusing);
        assert_eq!(drawing.before_frame(off), off);
        assert_eq!(drawing.before_frame(asking), off);
    }

    #[test]
    fn pending_frame_does_not_hide_prompt_deadline() {
        let deadline = Some(100.0 + ASK_MS);
        assert_eq!(frame_work(true, true, deadline), (false, deadline));
        assert_eq!(frame_work(false, true, deadline), (true, deadline));
    }

    #[test]
    fn seat_selection_never_pairs_devices_from_different_seats() {
        let separate = [('a', true, false), ('b', false, true)];
        assert_eq!(pick_seat(None, separate.into_iter()), Some(('a', false)));
        let paired = [('a', true, false), ('b', false, true), ('c', true, true), ('d', true, true)];
        assert_eq!(pick_seat(Some(&'a'), paired.into_iter()), Some(('c', true)));
        assert_eq!(pick_seat(Some(&'d'), paired.into_iter()), Some(('d', true)));
    }
}

impl Glass {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    fn output_list(&self) -> Vec<(Output, wl_output::WlOutput, u32)> {
        self.outputs
            .outputs()
            .filter_map(|o| {
                let info = self.outputs.info(&o)?;
                let (width, height) = info.logical_size?;
                Some((Output { name: info.name.clone()?, width, height }, o, info.scale_factor.max(1) as u32))
            })
            .collect()
    }

    /// Handles up to BATCH server events, each reconciled as it comes, and comes back for the rest
    /// after the loop's other sources have had a turn.
    fn drain(&mut self) {
        for _ in 0..BATCH {
            let Some(event) = self.inbox.pop() else { return };
            // Marks only change the picture; everything else may change where it goes.
            let marks_only = matches!(
                &event,
                Event::Message(_, Inbound::Mark { .. } | Inbound::Forget { .. } | Inbound::Wipe { .. })
            );
            let now = self.now();
            if self.app.handle(event, now) {
                self.dirty = true;
            }
            if marks_only { self.update() } else { self.sync() }
        }
        self.wake.ping();
    }

    /// Makes the overlay match what the app wants, sends any status that is due, then updates.
    fn sync(&mut self) {
        let list = self.output_list();
        let outputs: Vec<Output> = list.iter().map(|(o, ..)| o.clone()).collect();
        let names: Vec<String> = outputs.iter().map(|o| format!("{} {}×{}", o.name, o.width, o.height)).collect();
        let names = names.join(", ");
        if names != self.monitors {
            eprintln!("Monitors: {names}");
            self.monitors = names;
        }
        let want = match self.app.target(&outputs) {
            Target::On(o) => Some(o.name.clone()),
            Target::Nowhere | Target::Unplaced(_) => None,
        };
        if self.overlay.as_ref().map(|o| &o.output) != want.as_ref() {
            self.drop_overlay();
            if let Some((o, wl_output, scale)) = list.into_iter().find(|(o, ..)| Some(&o.name) == want.as_ref()) {
                self.overlay = self.create_overlay(o.name, wl_output, scale);
                if self.overlay.is_some() {
                    eprintln!("Drawing on {}", want.as_deref().unwrap_or_default());
                }
            }
        }
        let now = self.now();
        self.app.set_overlay(self.overlay.as_ref().is_some_and(|o| o.size.is_some()), now);
        self.send_status(&outputs);
        self.update();
    }

    fn send_status(&mut self, outputs: &[Output]) {
        // The tab accepts pen changes only while it considers the overlay ready.
        self.send_outgoing();
        let configured = self.overlay.as_ref().filter(|o| o.size.is_some()).map(|o| o.output.as_str());
        if let Some((conn, text)) = self.app.status(outputs, configured) {
            if text.contains("\"why\":\"ambiguous\"") {
                eprintln!("More than one monitor matches the share. Start again with --output and the one you share.");
            } else if text.contains("\"why\":\"no-match\"") {
                eprintln!(
                    "The share matches none of the monitors, so nothing is drawn. Share a whole monitor, and check the name given to --output."
                );
            }
            self.outbox.send(conn, text);
        }
    }

    /// A layer surface that takes nothing until the pen says otherwise. None when the compositor can't
    /// make the empty input region: without one, the overlay would take every click.
    fn create_overlay(&self, name: String, wl_output: wl_output::WlOutput, scale: u32) -> Option<Overlay> {
        let region = input_region(&self.compositor)?;
        let surface = self.compositor.create_surface(&self.qh);
        let layer = self.layer_shell.create_layer_surface(
            &self.qh,
            surface,
            Layer::Overlay,
            Some("streamroom-glass"),
            Some(&wl_output),
        );
        layer.set_anchor(Anchor::TOP | Anchor::BOTTOM | Anchor::LEFT | Anchor::RIGHT);
        layer.set_exclusive_zone(-1);
        layer.set_keyboard_interactivity(KeyboardInteractivity::None);
        // An empty region, not none: none means "the whole surface takes input".
        layer.set_input_region(Some(region.wl_region()));
        layer.commit();
        Some(Overlay {
            layer,
            output: name,
            wl_output,
            size: None,
            scale,
            frame_pending: false,
            pixmap: None,
            applied: SurfaceInput::default(),
        })
    }

    fn drop_overlay(&mut self) {
        self.overlay = None;
        self.renderer.clear_ink_cache();
        self.pointer_at = None;
        self.cursor = None;
        self.app.set_overlay(false, self.now());
    }

    fn update(&mut self) {
        let now = self.now();
        self.dirty |= self.app.tick(now);
        let bar = self.toolbar();
        let wanted = self.wanted_input(bar.as_ref());
        if let Some(overlay) = self.overlay.as_mut() {
            let restricted = overlay.applied.before_frame(wanted);
            if restricted != overlay.applied {
                if restricted.set(&overlay.layer, &self.compositor).is_ok() {
                    overlay.layer.commit();
                    overlay.applied = restricted;
                } else {
                    self.input_failed();
                }
            }
        }
        let waiting = self.overlay.as_ref().is_none_or(|o| o.frame_pending || o.size.is_none());
        let ask = matches!(wanted.clicks, Clicks::Toolbar(_)) && self.app.consent_due();
        let (paint, deadline) =
            frame_work(waiting, self.dirty || self.app.board.animating() || ask, self.app.next_wake());
        self.wake_at(deadline, now);
        self.send_outgoing();
        if paint {
            self.draw(now, bar.as_ref(), wanted);
        }
        self.update_cursor();
    }

    fn send_outgoing(&mut self) {
        for (conn, text) in self.app.outgoing.drain(..) {
            self.outbox.send(conn, text);
        }
    }

    fn toolbar(&self) -> Option<Toolbar> {
        let view = self.app.toolbar()?;
        let (w, _) = self.overlay.as_ref()?.size?;
        Some(Toolbar::layout(view.kind, w as f32, &|s| self.renderer.measure(s)))
    }

    fn wanted_input(&self, bar: Option<&Toolbar>) -> SurfaceInput {
        match self.app.input() {
            Input::None => SurfaceInput::default(),
            Input::Toolbar => {
                SurfaceInput { clicks: bar.map_or(Clicks::None, |b| Clicks::Toolbar(b.pill)), keyboard: false }
            }
            Input::Keyboard => SurfaceInput { clicks: Clicks::None, keyboard: true },
            Input::All => SurfaceInput { clicks: Clicks::All, keyboard: true },
        }
    }

    fn input_failed(&mut self) {
        eprintln!("Can't set where the overlay takes clicks, so it's taken down.");
        self.drop_overlay();
        let outputs: Vec<_> = self.output_list().into_iter().map(|(output, ..)| output).collect();
        self.send_status(&outputs);
    }

    /// A crosshair to draw with, a hand over the buttons.
    fn update_cursor(&mut self) {
        let (Some(devices), Some(overlay), Some((x, y))) = (&self.devices, &self.overlay, self.pointer_at) else {
            return;
        };
        let bar = self.toolbar();
        let Some(want) = cursor_icon(overlay.applied.clicks, bar.as_ref().zip(self.app.toolbar()), x, y) else {
            return;
        };
        if self.cursor != Some(want) && devices.pointer.set_cursor(&self.conn, want).is_ok() {
            self.cursor = Some(want);
        }
    }

    fn draw(&mut self, now: f64, bar: Option<&Toolbar>, wanted: SurfaceInput) {
        let scene_bar = bar.zip(self.app.toolbar());
        let marks = self.app.visible(now);
        let provisional = self.app.provisional();
        let Some(overlay) = self.overlay.as_mut() else { return };
        let Some((w, h)) = overlay.size else { return };
        let (pw, ph) = (w * overlay.scale, h * overlay.scale);
        if overlay.pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (pw, ph)) {
            overlay.pixmap = Pixmap::new(pw, ph);
        }
        let Some(pixmap) = overlay.pixmap.as_mut() else { return };
        let previews: Vec<_> = provisional.iter().map(|(points, color)| (points.as_slice(), *color)).collect();
        let scene = Scene { marks: &marks, provisional: &previews, toolbar: scene_bar };
        let ink_pending = self.renderer.paint(pixmap, &scene, overlay.scale as f32);

        let stride = pw as i32 * 4;
        let pool = match &mut self.pool {
            Some(pool) => pool,
            None => match SlotPool::new((stride * ph as i32) as usize, &self.shm) {
                Ok(pool) => self.pool.insert(pool),
                Err(e) => return eprintln!("No shared memory for the overlay: {e}"),
            },
        };
        let Ok((buffer, canvas)) = pool.create_buffer(pw as i32, ph as i32, stride, wl_shm::Format::Argb8888) else {
            return;
        };
        // tiny-skia is premultiplied RGBA; Argb8888 is premultiplied BGRA in memory.
        for (dst, src) in canvas.as_chunks_mut::<4>().0.iter_mut().zip(pixmap.data().as_chunks::<4>().0) {
            *dst = [src[2], src[1], src[0], src[3]];
        }
        let surface = overlay.layer.wl_surface();
        let _ = overlay.layer.set_buffer_scale(overlay.scale);
        if buffer.attach_to(surface).is_ok() {
            if wanted != overlay.applied && wanted.set(&overlay.layer, &self.compositor).is_err() {
                self.input_failed();
                return;
            }
            surface.damage_buffer(0, 0, pw as i32, ph as i32);
            surface.frame(&self.qh, FrameCallbackData(surface.clone()));
            overlay.layer.commit();
            // A new bar, or a new ask on the bar already up.
            let consent_shown = matches!(wanted.clicks, Clicks::Toolbar(_))
                && (overlay.applied.clicks != wanted.clicks || self.app.consent_due());
            let capture_started = wanted.clicks == Clicks::All && overlay.applied.clicks != Clicks::All;
            overlay.applied = wanted;
            overlay.frame_pending = true;
            self.dirty = ink_pending;
            if consent_shown {
                // The grace runs from when the frame is out, not from before it was painted.
                let _ = self.conn.flush();
                let shown = self.now();
                self.app.consent_shown(shown);
            }
            if capture_started {
                let _ = self.conn.flush();
                self.app.pen_capture_committed();
                self.send_outgoing();
            }
        }
    }

    fn wake_at(&mut self, due: Option<f64>, now: f64) {
        let due = due.filter(|&t| t > now);
        if due == self.timer.map(|(_, at)| at) {
            return;
        }
        if let Some((token, _)) = self.timer.take() {
            self.handle.remove(token);
        }
        let Some(due) = due else { return };
        let timer = Timer::from_duration(Duration::from_secs_f64((due - now) / 1000.0));
        self.timer = self
            .handle
            .insert_source(timer, |_, _, glass| {
                glass.timer = None;
                glass.update();
                TimeoutAction::Drop
            })
            .ok()
            .map(|token| (token, due));
    }

    fn is_overlay(&self, surface: &wl_surface::WlSurface) -> bool {
        self.overlay.as_ref().is_some_and(|o| o.layer.wl_surface() == surface)
    }

    fn refresh_seat(&mut self, removed: Option<&wl_seat::WlSeat>) {
        let current = self.devices.as_ref().map(|d| &d.seat);
        let seats = self.seats.seats().filter(|s| Some(s) != removed).filter_map(|s| {
            let info = self.seats.info(&s)?;
            Some((s, info.has_pointer, info.has_keyboard))
        });
        let wanted = pick_seat(current, seats);
        let now = self.now();
        if current != wanted.as_ref().map(|(s, _)| s) {
            self.app.set_seat(false, false, now);
            self.devices = None;
            self.pointer_at = None;
            self.cursor = None;
            if let Some((seat, _)) = &wanted {
                let cursor_surface = self.compositor.create_surface(&self.qh);
                match self.seats.get_pointer_with_theme::<Self, ()>(
                    &self.qh,
                    seat,
                    self.shm.wl_shm(),
                    cursor_surface,
                    ThemeSpec::default(),
                ) {
                    Ok(pointer) => self.devices = Some(SeatDevices { seat: seat.clone(), pointer, keyboard: None }),
                    Err(e) => eprintln!("Can't use the mouse: {e}"),
                }
            }
        }
        if let (Some(devices), Some((_, keyboard))) = (&mut self.devices, wanted) {
            if keyboard && devices.keyboard.is_none() {
                devices.keyboard = Some(devices.seat.get_keyboard(&self.qh, Keys));
            } else if !keyboard {
                devices.release_keyboard();
            }
        }
        let keyboard = self.devices.as_ref().is_some_and(|d| d.keyboard.is_some());
        self.app.set_seat(self.devices.is_some(), keyboard, now);
        self.dirty = true;
        self.update();
    }
}

impl CompositorHandler for Glass {
    /// The compositor's preferred integer scale for the overlay (fractional scaling isn't handled).
    fn scale_factor_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        surface: &wl_surface::WlSurface,
        factor: i32,
    ) {
        if !self.is_overlay(surface) {
            return;
        }
        if let Some(o) = self.overlay.as_mut() {
            o.scale = factor.max(1) as u32;
            self.dirty = true;
        }
        self.update();
    }

    fn transform_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wl_surface::WlSurface,
        _: wl_output::Transform,
    ) {
    }

    fn frame(&mut self, _: &Connection, _: &QueueHandle<Self>, surface: &wl_surface::WlSurface, _: u32) {
        if !self.is_overlay(surface) {
            return;
        }
        if let Some(o) = self.overlay.as_mut() {
            o.frame_pending = false;
        }
        self.update();
    }

    fn surface_enter(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wl_surface::WlSurface,
        _: &wl_output::WlOutput,
    ) {
    }

    fn surface_leave(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wl_surface::WlSurface,
        _: &wl_output::WlOutput,
    ) {
    }
}

impl LayerShellHandler for Glass {
    fn closed(&mut self, _: &Connection, _: &QueueHandle<Self>, layer: &LayerSurface) {
        if self.overlay.as_ref().is_some_and(|o| &o.layer == layer) {
            self.drop_overlay();
        }
        self.sync();
    }

    fn configure(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        layer: &LayerSurface,
        configure: LayerSurfaceConfigure,
        _: u32,
    ) {
        let Some(overlay) = self.overlay.as_mut().filter(|o| &o.layer == layer) else { return };
        let (w, h) = configure.new_size;
        if w == 0 || h == 0 {
            return;
        }
        overlay.size = Some((w, h));
        overlay.frame_pending = false;
        self.dirty = true;
        self.sync();
    }
}

impl SeatHandler for Glass {
    fn seat_state(&mut self) -> &mut SeatState {
        &mut self.seats
    }

    fn new_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_seat::WlSeat) {}

    fn new_capability(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_seat::WlSeat, cap: Capability) {
        if matches!(cap, Capability::Pointer | Capability::Keyboard) {
            self.refresh_seat(None);
        }
    }

    fn remove_capability(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_seat::WlSeat, cap: Capability) {
        if matches!(cap, Capability::Pointer | Capability::Keyboard) {
            self.refresh_seat(None);
        }
    }

    fn remove_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, seat: wl_seat::WlSeat) {
        self.refresh_seat(Some(&seat));
    }
}

impl PointerHandler for Glass {
    fn pointer_frame(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        pointer: &wl_pointer::WlPointer,
        events: &[PointerEvent],
    ) {
        if self.devices.as_ref().is_none_or(|d| d.pointer.pointer() != pointer) {
            return;
        }
        for e in events {
            if !self.is_overlay(&e.surface) {
                continue;
            }
            let Some((w, h)) = self.overlay.as_ref().and_then(|o| o.size) else { continue };
            let (x, y) = (e.position.0 as f32, e.position.1 as f32);
            let event = match e.kind {
                PointerEventKind::Enter { .. } => {
                    // Each enter needs its cursor set again.
                    self.cursor = None;
                    Pointer::Motion { x, y }
                }
                PointerEventKind::Motion { .. } => Pointer::Motion { x, y },
                PointerEventKind::Press { button: BTN_LEFT, .. } => Pointer::Press { x, y },
                PointerEventKind::Release { button: BTN_LEFT, .. } => Pointer::Release,
                PointerEventKind::Leave { .. } => Pointer::Leave,
                _ => continue,
            };
            self.pointer_at = if event == Pointer::Leave { None } else { Some((x, y)) };
            let bar = self.toolbar();
            let wanted = self.wanted_input(bar.as_ref());
            if wanted.clicks == Clicks::None || self.overlay.as_ref().is_none_or(|o| o.applied != wanted) {
                continue;
            }
            let now = self.now();
            if self.app.pointer(event, bar.as_ref(), (w as f32, h as f32), now) {
                self.dirty = true;
            }
        }
        self.update();
    }
}

/// The keyboard's user data: Glass only listens for Esc, so it needs no keymap.
struct Keys;

fn is_escape(input: Input, key: u32, state: WEnum<wl_keyboard::KeyState>) -> bool {
    matches!(input, Input::Keyboard | Input::All)
        && key == KEY_ESC
        && state == WEnum::Value(wl_keyboard::KeyState::Pressed)
}

impl Dispatch2<wl_keyboard::WlKeyboard, Glass> for Keys {
    fn event(
        &self,
        glass: &mut Glass,
        keyboard: &wl_keyboard::WlKeyboard,
        event: wl_keyboard::Event,
        _: &Connection,
        _: &QueueHandle<Glass>,
    ) {
        if glass.devices.as_ref().and_then(|d| d.keyboard.as_ref()) != Some(keyboard)
            || glass.overlay.as_ref().is_none_or(|o| !o.applied.keyboard)
        {
            return;
        }
        let now = glass.now();
        // The keymap's file descriptor is closed when the event drops.
        match event {
            wl_keyboard::Event::Enter { surface, .. } if glass.is_overlay(&surface) => {
                glass.app.keyboard_focus(true, now);
            }
            wl_keyboard::Event::Leave { surface, .. } if glass.is_overlay(&surface) => {
                glass.app.keyboard_focus(false, now);
            }
            wl_keyboard::Event::Key { key, state, .. } if is_escape(glass.app.input(), key, state) => {
                glass.app.escape(now);
            }
            _ => return,
        }
        glass.dirty = true;
        glass.update();
    }
}

impl OutputHandler for Glass {
    fn output_state(&mut self) -> &mut OutputState {
        &mut self.outputs
    }

    fn new_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_output::WlOutput) {
        self.sync();
    }

    fn update_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_output::WlOutput) {
        self.sync();
    }

    fn output_destroyed(&mut self, _: &Connection, _: &QueueHandle<Self>, output: wl_output::WlOutput) {
        if self.overlay.as_ref().is_some_and(|o| o.wl_output == output) {
            self.drop_overlay();
        }
        // The output is still listed until this handler returns.
        self.handle.insert_idle(|glass| glass.sync());
    }
}

impl ShmHandler for Glass {
    fn shm_state(&mut self) -> &mut Shm {
        &mut self.shm
    }
}

delegate_registry!(Glass);

impl ProvidesRegistryState for Glass {
    fn registry(&mut self) -> &mut RegistryState {
        &mut self.registry
    }
    registry_handlers![OutputState, SeatState];
}

smithay_client_toolkit::delegate_dispatch2!(Glass);
