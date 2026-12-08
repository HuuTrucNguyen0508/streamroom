//! The overlay on Wayland compositors with wlr-layer-shell (Hyprland, Sway, KDE): a full-screen surface
//! on the Overlay layer of the shared monitor. It takes no clicks and no keyboard focus, except while
//! the pen is on (every click, and Esc) or asking (clicks on "Start drawing" only).

use std::net::TcpListener;
use std::time::{Duration, Instant};

use smithay_client_toolkit::compositor::{CompositorHandler, CompositorState, FrameCallbackData, Region};
use smithay_client_toolkit::dispatch2::Dispatch2;
use smithay_client_toolkit::output::{OutputHandler, OutputState};
use smithay_client_toolkit::reexports::calloop::channel::{self, Event as ChannelEvent};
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
use wayland_client::protocol::{wl_keyboard, wl_output, wl_pointer, wl_seat, wl_shm, wl_surface};
use wayland_client::{Connection, Proxy, QueueHandle, WEnum};

use crate::app::{App, Input, Pointer, Target};
use crate::monitor::Output;
use crate::protocol::Inbound;
use crate::render::{self, Renderer, Scene};
use crate::server::{self, Event, Outbox};
use crate::toggle;
use crate::toolbar::{Rect, Toolbar};

/// evdev codes.
const BTN_LEFT: u32 = 0x110;
const KEY_ESC: u32 = 1;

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

    let (tx, rx) = channel::channel();
    let outbox = server::start(server::Config { origins }, listener, move |e| {
        let _ = tx.send(e);
    });
    event_loop
        .handle()
        .insert_source(rx, |event, _, glass: &mut Glass| {
            if let ChannelEvent::Msg(event) = event {
                // Marks only change the picture; everything else may change where it goes.
                let marks_only = matches!(
                    &event,
                    Event::Message(_, Inbound::Mark { .. } | Inbound::Forget { .. } | Inbound::Wipe { .. })
                );
                let now = glass.now();
                if glass.app.handle(event, now) {
                    glass.dirty = true;
                }
                if marks_only { glass.update() } else { glass.sync() }
            }
        })
        .map_err(|e| e.to_string())?;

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
        pointer: None,
        keyboard: None,
        pointer_at: None,
        cursor: None,
        dirty: false,
        started: Instant::now(),
        monitors: String::new(),
    };
    event_loop.run(None, &mut glass, |_| {}).map_err(|e| e.to_string())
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
    applied: Option<(Input, Option<Rect>)>,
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
    timer: Option<RegistrationToken>,
    app: App,
    outbox: Outbox,
    renderer: Renderer,
    overlay: Option<Overlay>,
    pointer: Option<(wl_seat::WlSeat, ThemedPointer)>,
    keyboard: Option<(wl_seat::WlSeat, wl_keyboard::WlKeyboard)>,
    /// Where the pointer is on the overlay, if it's there.
    pointer_at: Option<(f32, f32)>,
    /// The cursor last set on the overlay.
    cursor: Option<CursorIcon>,
    dirty: bool,
    started: Instant,
    /// The monitor list last printed.
    monitors: String,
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
            self.overlay = None;
            if let Some((o, wl_output, scale)) = list.into_iter().find(|(o, ..)| Some(&o.name) == want.as_ref()) {
                self.overlay = self.create_overlay(o.name, wl_output, scale);
                if self.overlay.is_some() {
                    eprintln!("Drawing on {}", want.as_deref().unwrap_or_default());
                }
            }
        }
        let configured = self.overlay.as_ref().filter(|o| o.size.is_some()).map(|o| o.output.clone());
        let now = self.now();
        self.app.set_overlay(configured.is_some(), now);
        if let Some((conn, text)) = self.app.status(&outputs, configured.as_deref()) {
            if text.contains("\"why\":\"ambiguous\"") {
                eprintln!("More than one monitor matches the share. Start again with --output and the one you share.");
            } else if text.contains("\"why\":\"no-match\"") {
                eprintln!(
                    "The share matches none of the monitors, so nothing is drawn. Share a whole monitor, and check the name given to --output."
                );
            }
            self.outbox.send(conn, text);
        }
        self.update();
    }

    /// A layer surface that takes nothing until the pen says otherwise. None when the compositor can't
    /// make the empty input region: without one, the overlay would take every click.
    fn create_overlay(&self, name: String, wl_output: wl_output::WlOutput, scale: u32) -> Option<Overlay> {
        let region = Region::new(&self.compositor).ok()?;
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
            applied: Some((Input::None, None)),
        })
    }

    /// After anything happened: lets time pass, sends what the app queued, gives the overlay the input
    /// the pen wants, and paints.
    fn update(&mut self) {
        let now = self.now();
        if self.app.tick(now) {
            self.dirty = true;
        }
        for (conn, text) in self.app.outgoing.drain(..) {
            self.outbox.send(conn, text);
        }
        self.apply_input(false);
        self.update_cursor();
        self.draw(now);
    }

    fn toolbar(&self) -> Option<Toolbar> {
        let view = self.app.toolbar()?;
        let (w, _) = self.overlay.as_ref()?.size?;
        Some(Toolbar::layout(view.kind, w as f32, &|s| self.renderer.measure(s)))
    }

    /// Sets the input region and keyboard focus the pen wants, when they changed (or always, with
    /// `force`, after a configure). Committed at once, even with a frame pending.
    fn apply_input(&mut self, force: bool) {
        let input = self.app.input();
        let bar = match input {
            Input::Toolbar => self.toolbar().map(|b| b.pill),
            Input::None | Input::All => None,
        };
        let want = (input, bar);
        let Some(overlay) = self.overlay.as_mut() else { return };
        if !force && overlay.applied == Some(want) {
            return;
        }
        if input == Input::All {
            overlay.layer.set_input_region(None);
        } else {
            let Ok(region) = Region::new(&self.compositor) else {
                eprintln!("Can't set where the overlay takes clicks, so it's taken down.");
                self.overlay = None;
                let now = self.now();
                self.app.set_overlay(false, now);
                return;
            };
            if let Some(r) = bar {
                region.add(r.x.floor() as i32, r.y.floor() as i32, r.w.ceil() as i32 + 1, r.h.ceil() as i32 + 1);
            }
            overlay.layer.set_input_region(Some(region.wl_region()));
        }
        overlay.layer.set_keyboard_interactivity(match input {
            Input::All => KeyboardInteractivity::Exclusive,
            Input::None | Input::Toolbar => KeyboardInteractivity::None,
        });
        overlay.layer.commit();
        overlay.applied = Some(want);
        self.dirty = true;
    }

    /// A crosshair to draw with, a hand over the buttons.
    fn update_cursor(&mut self) {
        let (Some((_, pointer)), Some((x, y))) = (&self.pointer, self.pointer_at) else { return };
        let bar = self.toolbar();
        let want = match (self.app.input(), &bar) {
            (Input::None, _) => return,
            (_, Some(b)) if b.hit(x, y).is_some() => CursorIcon::Pointer,
            (Input::All, Some(b)) if !b.contains(x, y) => CursorIcon::Crosshair,
            _ => CursorIcon::Default,
        };
        if self.cursor != Some(want) && pointer.set_cursor(&self.conn, want).is_ok() {
            self.cursor = Some(want);
        }
    }

    /// Paints a frame when something changed, and every compositor frame while a ping animates. In
    /// between, a timer wakes it for the next thing due.
    fn draw(&mut self, now: f64) {
        let due = self.app.next_wake(now);
        let animating = due.is_some_and(|t| t <= now);
        let Some(overlay) = self.overlay.as_ref() else { return self.wake_at(due, now) };
        // A pending frame callback calls back here.
        if overlay.frame_pending {
            return;
        }
        let Some((w, h)) = overlay.size else { return self.wake_at(due, now) };
        if !self.dirty && !animating {
            return self.wake_at(due, now);
        }
        self.dirty = false;
        let bar = self.toolbar();
        let scene_bar = bar.as_ref().zip(self.app.toolbar());
        let marks = self.app.visible(now);
        let provisional = self.app.provisional();
        let Some(overlay) = self.overlay.as_mut() else { return };
        let (pw, ph) = (w * overlay.scale, h * overlay.scale);
        if overlay.pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (pw, ph)) {
            overlay.pixmap = Pixmap::new(pw, ph);
        }
        let Some(pixmap) = overlay.pixmap.as_mut() else { return };
        let scene =
            Scene { marks: &marks, provisional: provisional.as_ref().map(|(p, c)| (&p[..], *c)), toolbar: scene_bar };
        self.renderer.paint(pixmap, &scene, overlay.scale as f32);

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
            surface.damage_buffer(0, 0, pw as i32, ph as i32);
            surface.frame(&self.qh, FrameCallbackData(surface.clone()));
            overlay.layer.commit();
            overlay.frame_pending = true;
        }
    }

    fn wake_at(&mut self, due: Option<f64>, now: f64) {
        if let Some(token) = self.timer.take() {
            self.handle.remove(token);
        }
        let Some(due) = due.filter(|&t| t > now) else { return };
        let timer = Timer::from_duration(Duration::from_secs_f64((due - now) / 1000.0));
        self.timer = self
            .handle
            .insert_source(timer, |_, _, glass| {
                glass.timer = None;
                glass.update();
                TimeoutAction::Drop
            })
            .ok();
    }

    fn is_overlay(&self, surface: &wl_surface::WlSurface) -> bool {
        self.overlay.as_ref().is_some_and(|o| o.layer.wl_surface() == surface)
    }

    fn seat_changed(&mut self) {
        let now = self.now();
        self.app.set_seat(self.pointer.is_some(), self.keyboard.is_some(), now);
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
            self.overlay = None;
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
        self.apply_input(true);
        self.sync();
    }
}

impl SeatHandler for Glass {
    fn seat_state(&mut self) -> &mut SeatState {
        &mut self.seats
    }

    fn new_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, _: wl_seat::WlSeat) {}

    fn new_capability(
        &mut self,
        _: &Connection,
        qh: &QueueHandle<Self>,
        seat: wl_seat::WlSeat,
        capability: Capability,
    ) {
        match capability {
            Capability::Pointer if self.pointer.is_none() => {
                let cursor_surface = self.compositor.create_surface(qh);
                match self.seats.get_pointer_with_theme::<Self, ()>(
                    qh,
                    &seat,
                    self.shm.wl_shm(),
                    cursor_surface,
                    ThemeSpec::default(),
                ) {
                    Ok(pointer) => self.pointer = Some((seat, pointer)),
                    Err(e) => eprintln!("Can't use the mouse: {e}"),
                }
            }
            Capability::Keyboard if self.keyboard.is_none() => {
                let keyboard = seat.get_keyboard(qh, Keys);
                self.keyboard = Some((seat, keyboard));
            }
            _ => return,
        }
        self.seat_changed();
    }

    fn remove_capability(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        seat: wl_seat::WlSeat,
        capability: Capability,
    ) {
        match capability {
            Capability::Pointer if self.pointer.as_ref().is_some_and(|(s, _)| *s == seat) => {
                if let Some((_, p)) = self.pointer.take()
                    && p.pointer().version() >= 3
                {
                    p.pointer().release();
                }
                self.pointer_at = None;
                self.cursor = None;
            }
            Capability::Keyboard if self.keyboard.as_ref().is_some_and(|(s, _)| *s == seat) => {
                if let Some((_, k)) = self.keyboard.take()
                    && k.version() >= 3
                {
                    k.release();
                }
            }
            _ => return,
        }
        self.seat_changed();
    }

    fn remove_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, seat: wl_seat::WlSeat) {
        let pointer = self.pointer.as_ref().is_some_and(|(s, _)| *s == seat);
        let keyboard = self.keyboard.as_ref().is_some_and(|(s, _)| *s == seat);
        if pointer {
            self.pointer = None;
            self.pointer_at = None;
            self.cursor = None;
        }
        if keyboard {
            self.keyboard = None;
        }
        if pointer || keyboard {
            self.seat_changed();
        }
    }
}

impl PointerHandler for Glass {
    fn pointer_frame(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &wl_pointer::WlPointer,
        events: &[PointerEvent],
    ) {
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

impl Dispatch2<wl_keyboard::WlKeyboard, Glass> for Keys {
    fn event(
        &self,
        glass: &mut Glass,
        _: &wl_keyboard::WlKeyboard,
        event: wl_keyboard::Event,
        _: &Connection,
        _: &QueueHandle<Glass>,
    ) {
        // The keymap's file descriptor is closed when `event` drops.
        if let wl_keyboard::Event::Key { key: KEY_ESC, state: WEnum::Value(wl_keyboard::KeyState::Pressed), .. } = event
        {
            let now = glass.now();
            glass.app.escape(now);
            glass.dirty = true;
            glass.update();
        }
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
            self.overlay = None;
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
