//! What the overlay shows and does, from what the tab said and what the sharer did. Platform backends
//! feed it events, send what it queues in `outgoing`, and apply `input()` to the overlay; they own the
//! window and the pixels.

use std::collections::VecDeque;

use crate::board::{Board, Mark, VisibleMarks};
use crate::monitor::{self, Output, Pick};
use crate::protocol::{self, Color, Inbound, Ink};
use crate::server::Event;
use crate::toolbar::{Button, Kind, Toolbar, View};

/// Pen points closer than this (fraction of the picture) to the last one sent are skipped.
pub const MIN_STEP: f32 = 0.0015;
/// At most one `line` this often.
pub const LINE_EVERY_MS: f64 = 8.0;
/// "Start drawing" goes away by itself after this long, so it never sits on the screen forever.
pub const ASK_MS: f64 = 20_000.0;
/// "Start drawing" ignores presses until it has been on the screen this long, so a click aimed at
/// whatever was there a moment before can't hand over the pen.
pub const CONSENT_MS: f64 = 500.0;
/// Once "Start drawing" goes away unanswered (it gave up, or the tab withdrew it), the tab can't put it
/// up again for this long, so asking again and again can't keep it on the screen.
pub const ASK_COOLDOWN_MS: f64 = 3_000.0;
const FOCUS_MS: f64 = 5_000.0;
const MAX_RELEASED_PREVIEWS: usize = 8;

#[derive(Clone, Debug, PartialEq)]
pub struct Share {
    pub generation: u32,
    pub me: String,
    pub width: u32,
    pub height: u32,
    pub color: Color,
}

/// The sharer's pen on the desktop.
#[derive(Debug, PartialEq)]
pub enum Pen {
    /// No tab, no synced share, or no overlay on its monitor: nothing to draw on.
    Hidden,
    /// Clicks and keys pass through to the desktop.
    Off,
    /// The tab asked for the pen and this connection hasn't been allowed yet: only "Start drawing"
    /// takes clicks.
    Asking { since: f64 },
    /// Request keyboard focus while leaving the mouse alone.
    Focusing { since: f64 },
    /// Glass takes the mouse and Esc. `gesture` is the stroke Glass paints itself until the tab says
    /// it's handled.
    On { gesture: Option<Gesture> },
}

#[derive(Debug, PartialEq)]
pub struct Gesture {
    /// Glass's own gesture number.
    pub g: u64,
    /// Sent points past the last one the tab echoed.
    unconfirmed: VecDeque<(f32, f32)>,
    last_sent: (f32, f32),
    /// The newest point not sent yet: lines go out at most every LINE_EVERY_MS.
    pending: Option<(f32, f32)>,
    sent_at: f64,
    /// Canonical gesture ID from the tab's echo of our down.
    echo: Option<u64>,
    /// The button is still down.
    held: bool,
}

impl Gesture {
    fn confirm(&mut self, x: f32, y: f32) {
        if let Some(i) = self.unconfirmed.iter().position(|&point| point == (x, y)) {
            // The tab can drop an earlier line before accepting this one.
            self.unconfirmed.drain(..=i);
        }
    }

    /// The tab's points and the remaining room for speculative points.
    fn echoed_ink<'a>(&self, board: &'a Board, author: &str) -> (&'a [f32], usize) {
        let (accepted, open) = self.echo.and_then(|echo| board.stroke_points(author, echo)).unwrap_or((&[], true));
        let room =
            if open { board.local_stroke_limit(author, self.echo).saturating_sub(accepted.len() / 2) } else { 0 };
        (accepted, room)
    }
}

/// What the overlay takes from the seat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    /// Nothing: an empty input region, no keyboard.
    None,
    /// Clicks on the toolbar only, no keyboard.
    Toolbar,
    /// Keyboard only, while waiting for focus.
    Keyboard,
    /// Every click, and the keyboard (for Esc).
    All,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pointer {
    /// Positions are in the overlay's logical pixels.
    Motion {
        x: f32,
        y: f32,
    },
    Press {
        x: f32,
        y: f32,
    },
    Release,
    Leave,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Press {
    None,
    Button(Button),
    Drawing,
    /// The gesture was cancelled while held: the rest of it does nothing.
    Ignored,
}

/// Where the current share should be drawn.
#[derive(Debug, PartialEq)]
pub enum Target<'a> {
    Nowhere,
    On(&'a Output),
    /// A share we can't place, and the reason the tab is told.
    Unplaced(&'static str),
}

pub struct App {
    pub board: Board,
    /// The connected tab.
    pub conn: Option<u64>,
    pub share: Option<Share>,
    /// The tab has sent the whole board for the current share's generation.
    synced: bool,
    /// `--output`.
    pub wanted: Option<String>,
    pub pen: Pen,
    /// The connection the sharer allowed with "Start drawing". A new or replacing tab asks again.
    granted: Option<u64>,
    /// When "Start drawing" last went up on the screen for this ask. None until the backend says so,
    /// whatever the windows already take: a new ask can reuse the bar of the one before.
    consent_shown: Option<f64>,
    /// Before this, a request from the tab can't put "Start drawing" up.
    ask_after: f64,
    /// An overlay is configured on the share's monitor.
    overlay: bool,
    /// The seat has a pointer, and a keyboard.
    seat: (bool, bool),
    next_g: u64,
    released: VecDeque<Gesture>,
    press: Press,
    hover: Option<Button>,
    /// Messages for the tab: (connection, frame).
    pub outgoing: Vec<(u64, String)>,
    /// The last status sent, so only placement changes go out.
    sent: Option<(u64, u32, String)>,
    /// The last pen state the tab was told, per connection and generation.
    told: Option<(u64, u32, bool)>,
}

impl App {
    pub fn new(wanted: Option<String>) -> Self {
        Self {
            board: Board::default(),
            conn: None,
            share: None,
            synced: false,
            wanted,
            pen: Pen::Hidden,
            granted: None,
            consent_shown: None,
            ask_after: f64::NEG_INFINITY,
            overlay: false,
            seat: (false, false),
            next_g: 1,
            released: VecDeque::new(),
            press: Press::None,
            hover: None,
            outgoing: Vec::new(),
            sent: None,
            told: None,
        }
    }

    /// Returns true when what's on screen may have changed.
    pub fn handle(&mut self, event: Event, now: f64) -> bool {
        let changed = self.receive(event, now);
        self.settle(now);
        changed
    }

    fn receive(&mut self, event: Event, now: f64) -> bool {
        match event {
            Event::Connected(id) => {
                self.conn = Some(id);
                self.reset(now);
            }
            Event::Disconnected(id) if self.conn == Some(id) => {
                self.conn = None;
                self.reset(now);
            }
            Event::Disconnected(_) => return false,
            Event::Message(id, _) if self.conn != Some(id) => return false,
            Event::Message(_, Inbound::Share { generation, me, w, h, color }) => {
                // A held stroke ends under the generation it was drawn in.
                self.hide(now);
                self.board.clear();
                self.share = Some(Share { generation, me, width: w, height: h, color });
                self.synced = false;
                self.sent = None;
            }
            Event::Message(_, msg) => {
                let current = |g: u32| self.share.as_ref().is_some_and(|s| s.generation == g);
                return match msg {
                    Inbound::Share { .. } => unreachable!(),
                    Inbound::Synced { generation } if current(generation) => {
                        self.synced = true;
                        true
                    }
                    Inbound::Stop { generation } if current(generation) => {
                        self.reset(now);
                        true
                    }
                    Inbound::Mark { generation, author, name, color, mark, glass_g } if current(generation) => {
                        if self.share.as_ref().is_some_and(|s| s.me == author)
                            && let Pen::On { gesture } = &mut self.pen
                        {
                            for gesture in self.released.iter_mut().chain(gesture) {
                                match mark {
                                    Mark::Down { g, x, y } if glass_g == Some(gesture.g) => {
                                        gesture.echo = Some(g);
                                        gesture.confirm(x, y);
                                    }
                                    Mark::Line { g, x, y } if gesture.echo == Some(g) => gesture.confirm(x, y),
                                    _ => {}
                                }
                            }
                        }
                        self.mark(&author, &name, color, mark, now)
                    }
                    Inbound::Wipe { generation } if current(generation) => {
                        self.erase_previews(None);
                        self.board.wipe()
                    }
                    Inbound::Forget { generation, author } if current(generation) => self.board.forget(&author),
                    Inbound::InkEnd { generation, g } | Inbound::InkRejected { generation, g }
                        if current(generation) =>
                    {
                        self.finish(g)
                    }
                    Inbound::Pen { generation, on } if current(generation) => {
                        self.request(on, now);
                        true
                    }
                    _ => false,
                };
            }
        }
        true
    }

    fn reset(&mut self, now: f64) {
        self.share = None;
        self.synced = false;
        self.sent = None;
        self.board.clear();
        self.hide(now);
    }

    fn mark(&mut self, author: &str, name: &str, color: Color, mark: Mark, now: f64) -> bool {
        if self.share.as_ref().is_some_and(|s| s.me == author) {
            match mark {
                Mark::Clear => self.erase_previews(None),
                Mark::Undo => {
                    if let Some(serial) = self.board.last_stroke(author) {
                        self.erase_previews(Some(serial));
                    }
                }
                _ => {}
            }
        }
        self.board.apply(author, name, color, mark, now)
    }

    /// The tab handled Glass's gesture `g`: the board has it now (or never will).
    fn finish(&mut self, g: u64) -> bool {
        let Pen::On { gesture } = &mut self.pen else { return false };
        if gesture.as_ref().is_none_or(|x| x.g != g) {
            let before = self.released.len();
            self.released.retain(|preview| preview.g != g);
            return self.released.len() != before;
        }
        if gesture.take().is_some_and(|x| x.held) {
            self.press = Press::Ignored;
        }
        true
    }

    /// Drops the stroke Glass paints itself. A held button ends it for the tab too, and the rest of
    /// that drag does nothing.
    fn cancel(&mut self) {
        let Pen::On { gesture } = &mut self.pen else { return };
        let Some(gesture) = gesture.take() else { return };
        if gesture.held {
            self.press = Press::Ignored;
            self.send_ink(Ink::Up { g: gesture.g });
        }
    }

    fn erase_previews(&mut self, serial: Option<u64>) {
        let (Some(share), Pen::On { gesture }) = (&self.share, &self.pen) else { return };
        let removes = |g: &Gesture| {
            g.echo
                .and_then(|echo| self.board.stroke_serial(&share.me, echo))
                .is_some_and(|copy| serial.is_none_or(|serial| copy == serial))
        };
        let cancel_active = gesture.as_ref().is_some_and(removes);
        self.released.retain(|g| !removes(g));
        if cancel_active {
            self.cancel();
        }
    }

    fn previews(&self) -> impl Iterator<Item = &Gesture> {
        let current = match &self.pen {
            Pen::On { gesture } => gesture.as_ref(),
            _ => None,
        };
        self.released.iter().chain(current)
    }

    // The pen.

    fn ready(&self) -> bool {
        self.conn.is_some() && self.share.is_some() && self.synced && self.overlay
    }

    fn can_draw(&self) -> bool {
        self.seat.0 && self.seat.1
    }

    /// Moves the pen to `next`, ending a held stroke first.
    fn set_pen(&mut self, next: Pen, now: f64) {
        if matches!(&self.pen, Pen::On { gesture: Some(gesture) } if gesture.held) {
            self.end(now);
        }
        if matches!(self.pen, Pen::Asking { .. }) && !matches!(next, Pen::Focusing { .. } | Pen::On { .. }) {
            self.ask_after = now + ASK_COOLDOWN_MS;
        }
        self.pen = next;
        self.consent_shown = None;
        self.released.clear();
        self.press = Press::None;
        self.hover = None;
    }

    fn hide(&mut self, now: f64) {
        if self.pen != Pen::Hidden {
            self.set_pen(Pen::Hidden, now);
        }
    }

    fn turn_off(&mut self, now: f64) {
        if matches!(self.pen, Pen::Asking { .. } | Pen::Focusing { .. } | Pen::On { .. }) {
            self.set_pen(Pen::Off, now);
        }
    }

    fn request_focus(&mut self, now: f64) {
        self.set_pen(Pen::Focusing { since: now }, now);
    }

    pub fn keyboard_focus(&mut self, focused: bool, now: f64) {
        // Check the deadline before accepting a late enter.
        self.settle(now);
        match self.pen {
            Pen::Focusing { .. } if focused => self.set_pen(Pen::On { gesture: None }, now),
            Pen::On { .. } if !focused => self.turn_off(now),
            _ => {}
        }
        self.settle(now);
    }

    /// The tab's "Pen on desktop" (or off).
    fn request(&mut self, on: bool, now: f64) {
        if !on {
            return self.turn_off(now);
        }
        match self.pen {
            Pen::Hidden | Pen::Focusing { .. } | Pen::On { .. } => {}
            Pen::Off | Pen::Asking { .. } if self.granted == self.conn => {
                if self.can_draw() {
                    self.request_focus(now);
                }
            }
            Pen::Off => {
                if self.seat.0 && now >= self.ask_after {
                    self.set_pen(Pen::Asking { since: now }, now);
                }
            }
            Pen::Asking { .. } => {}
        }
    }

    /// `streamroom-glass --toggle`: the sharer's own key, so no asking.
    pub fn toggle(&mut self, now: f64) -> &'static str {
        let answer = match self.pen {
            Pen::Hidden => "nothing to draw on: share a monitor with Show marks on my desktop on",
            Pen::Focusing { .. } | Pen::On { .. } => {
                self.turn_off(now);
                "pen off"
            }
            Pen::Off | Pen::Asking { .. } if !self.can_draw() => "no mouse and keyboard to draw with",
            Pen::Off | Pen::Asking { .. } => {
                self.request_focus(now);
                "waiting for keyboard focus"
            }
        };
        self.settle(now);
        answer
    }

    pub fn escape(&mut self, now: f64) {
        if matches!(self.pen, Pen::Focusing { .. } | Pen::On { .. }) {
            self.turn_off(now);
        }
        self.settle(now);
    }

    /// Whether the overlay on the share's monitor is configured. A new overlay is a fresh start.
    pub fn set_overlay(&mut self, configured: bool, now: f64) {
        if self.overlay != configured {
            self.overlay = configured;
            if !configured {
                self.hide(now);
            }
        }
        self.settle(now);
    }

    pub fn set_seat(&mut self, pointer: bool, keyboard: bool, now: f64) {
        self.seat = (pointer, keyboard);
        self.settle(now);
    }

    /// Brings the pen in line with everything else, and reports when it goes off.
    fn settle(&mut self, now: f64) {
        if !self.ready() {
            self.hide(now);
        } else if self.pen == Pen::Hidden {
            self.set_pen(Pen::Off, now);
        }
        match self.pen {
            Pen::On { .. } if !self.can_draw() => self.set_pen(Pen::Off, now),
            Pen::Focusing { since } if !self.can_draw() || now - since >= FOCUS_MS => self.set_pen(Pen::Off, now),
            Pen::Asking { since } if !self.seat.0 || now - since >= ASK_MS => self.set_pen(Pen::Off, now),
            _ => {}
        }
        if !matches!(self.pen, Pen::On { .. }) {
            self.tell_pen(false);
        }
    }

    /// The backend put up the frame that shows "Start drawing" and made it take clicks: the grace
    /// before it counts starts now, and again each time it goes up anew. `now` is read after the
    /// frame went out, not before it was painted.
    pub fn consent_shown(&mut self, now: f64) {
        if matches!(self.pen, Pen::Asking { .. }) {
            self.consent_shown = Some(now);
        }
    }

    /// "Start drawing" is asking and the backend hasn't yet said it's on the screen: the next frame
    /// that shows it must.
    pub fn consent_due(&self) -> bool {
        matches!(self.pen, Pen::Asking { .. }) && self.consent_shown.is_none()
    }

    /// Report activation after the Wayland driver commits the full input region.
    pub fn pen_capture_committed(&mut self) {
        self.tell_pen(true);
    }

    fn tell_pen(&mut self, on: bool) {
        if let (Some(conn), Some(share)) = (self.conn, &self.share) {
            let key = (conn, share.generation);
            let told = self.told.filter(|t| (t.0, t.1) == key).is_some_and(|t| t.2);
            if told != on {
                self.told = Some((key.0, key.1, on));
                self.outgoing.push((conn, protocol::pen(key.1, on)));
            }
        }
    }

    pub fn input(&self) -> Input {
        match self.pen {
            Pen::On { .. } => Input::All,
            Pen::Asking { .. } => Input::Toolbar,
            Pen::Focusing { .. } => Input::Keyboard,
            Pen::Hidden | Pen::Off => Input::None,
        }
    }

    pub fn toolbar(&self) -> Option<View> {
        let kind = match &self.pen {
            Pen::Asking { .. } => Kind::Ask,
            Pen::On { .. } => Kind::Pen,
            Pen::Hidden | Pen::Off | Pen::Focusing { .. } => return None,
        };
        let share = self.share.as_ref()?;
        let drawing = matches!(self.pen, Pen::On { gesture: Some(_) });
        Some(View {
            kind,
            accent: share.color,
            hover: self.hover,
            pressed: match self.press {
                Press::Button(b) => Some(b),
                _ => None,
            },
            mine: drawing || self.board.has_ink(&share.me),
            any: drawing || self.board.has_any_ink(),
        })
    }

    /// The pointer on the overlay. `size` is the overlay's logical size. Returns true when the
    /// picture may have changed.
    pub fn pointer(&mut self, event: Pointer, bar: Option<&Toolbar>, size: (f32, f32), now: f64) -> bool {
        let input = self.input();
        self.settle(now);
        let Some(view) = self.toolbar() else { return self.input() != input };
        let at = |x: f32, y: f32| (protocol::round4(x / size.0.max(1.0)), protocol::round4(y / size.1.max(1.0)));
        let hit = |x, y| bar.and_then(|b| b.hit(x, y)).filter(|&b| view.enabled(b));
        let on_bar = |x, y| bar.is_some_and(|b| b.contains(x, y));
        let before = (self.hover, self.press);
        match (event, self.press) {
            (Pointer::Motion { x, y }, Press::Drawing) => {
                let (x, y) = at(x, y);
                self.extend(x, y, now);
                return true;
            }
            (Pointer::Motion { x, y }, _) => self.hover = hit(x, y),
            (Pointer::Press { x, y }, Press::None) => match hit(x, y) {
                Some(Button::Start) if self.consent_shown.is_none_or(|t| now - t < CONSENT_MS) => {}
                Some(b) => self.press = Press::Button(b),
                None if on_bar(x, y) || view.kind == Kind::Ask => {}
                None => {
                    let (x, y) = at(x, y);
                    self.begin(x, y, now);
                    return true;
                }
            },
            (Pointer::Press { .. }, _) => {}
            (Pointer::Release, Press::Button(b)) => {
                self.press = Press::None;
                if self.hover == Some(b) {
                    self.activate(b, now);
                    return true;
                }
            }
            (Pointer::Release | Pointer::Leave, Press::Drawing) => {
                self.end(now);
                if event == Pointer::Leave {
                    self.hover = None;
                }
                return true;
            }
            (Pointer::Release, _) => self.press = Press::None,
            (Pointer::Leave, _) => {
                self.hover = None;
                if matches!(self.press, Press::Button(_)) {
                    self.press = Press::None;
                }
            }
        }
        (self.hover, self.press) != before
    }

    fn activate(&mut self, b: Button, now: f64) {
        match b {
            Button::Start => {
                self.granted = self.conn;
                if self.can_draw() { self.request_focus(now) } else { self.turn_off(now) }
            }
            Button::Undo | Button::ClearMine | Button::ClearAll => {
                self.cancel();
                self.send_ink(match b {
                    Button::Undo => Ink::Undo,
                    Button::ClearMine => Ink::Clear,
                    _ => Ink::Wipe,
                });
            }
            Button::Done => self.turn_off(now),
        }
        self.settle(now);
    }

    fn begin(&mut self, x: f32, y: f32, now: f64) {
        let Pen::On { gesture } = &mut self.pen else { return };
        let g = self.next_g;
        self.next_g += 1;
        if let Some(previous) = gesture.take() {
            if self.released.len() == MAX_RELEASED_PREVIEWS {
                self.released.pop_front();
            }
            self.released.push_back(previous);
        }
        *gesture = Some(Gesture {
            g,
            unconfirmed: VecDeque::from([(x, y)]),
            last_sent: (x, y),
            pending: None,
            sent_at: now,
            echo: None,
            held: true,
        });
        self.press = Press::Drawing;
        self.send_ink(Ink::Down { g, x, y });
    }

    fn extend(&mut self, x: f32, y: f32, now: f64) {
        let Pen::On { gesture: Some(gesture) } = &mut self.pen else { return };
        let (lx, ly) = gesture.last_sent;
        if (x - lx).hypot(y - ly) < MIN_STEP {
            gesture.pending = None;
            return;
        }
        gesture.pending = Some((x, y));
        self.flush(now);
    }

    /// Sends the pending point once LINE_EVERY_MS has passed since the last one.
    fn flush(&mut self, now: f64) {
        let Pen::On { gesture: Some(gesture) } = &mut self.pen else { return };
        let (Some((x, y)), Some(share)) = (gesture.pending, &self.share) else { return };
        let (_, room) = gesture.echoed_ink(&self.board, &share.me);
        if gesture.unconfirmed.len() >= room {
            gesture.pending = None;
            return;
        }
        if now - gesture.sent_at < LINE_EVERY_MS {
            return;
        }
        gesture.pending = None;
        gesture.unconfirmed.push_back((x, y));
        gesture.last_sent = (x, y);
        gesture.sent_at = now;
        let g = gesture.g;
        self.send_ink(Ink::Line { g, x, y });
    }

    fn end(&mut self, now: f64) {
        self.press = Press::None;
        self.flush(now);
        let Pen::On { gesture: Some(gesture) } = &mut self.pen else { return };
        gesture.held = false;
        gesture.pending = None;
        let g = gesture.g;
        self.send_ink(Ink::Up { g });
    }

    fn send_ink(&mut self, ink: Ink) {
        if let (Some(conn), Some(share)) = (self.conn, &self.share) {
            self.outgoing.push((conn, protocol::ink(share.generation, ink)));
        }
    }

    // Time.

    /// When `tick` next has something to do, if ever.
    pub fn next_wake(&self) -> Option<f64> {
        let mut due = self.board.next_expiry();
        let mut at = |t: f64| due = Some(due.map_or(t, |d: f64| d.min(t)));
        match &self.pen {
            Pen::Asking { since } => at(since + ASK_MS),
            Pen::Focusing { since } => at(since + FOCUS_MS),
            Pen::On { gesture: Some(g) } if g.pending.is_some() => at(g.sent_at + LINE_EVERY_MS),
            _ => {}
        }
        due
    }

    /// Lets time pass: pointers idle out, pings end, a held point goes out, asking gives up. Returns
    /// true when the picture changed.
    pub fn tick(&mut self, now: f64) -> bool {
        self.flush(now);
        let before = self.input();
        self.settle(now);
        self.board.prune(now) | (before != self.input())
    }

    // Painting.

    /// The board to paint, without the sharer's own pointer (the real cursor is there) and without
    /// the tab's copy of the stroke Glass paints itself.
    pub fn visible(&self, now: f64) -> Vec<VisibleMarks<'_>> {
        let me = self.share.as_ref().map(|s| s.me.as_str());
        let hidden: Vec<_> = me
            .into_iter()
            .flat_map(|me| self.previews().filter_map(move |g| self.board.stroke_serial(me, g.echo?)))
            .collect();
        self.board.visible_except(now, me, &hidden)
    }

    /// The strokes Glass is painting ahead of the tab, in gesture order.
    pub fn provisional(&self) -> Vec<(Vec<f32>, Color)> {
        let Some(share) = &self.share else { return Vec::new() };
        self.previews()
            .filter_map(|g| {
                let (accepted, room) = g.echoed_ink(&self.board, &share.me);
                let mut points = accepted.to_vec();
                points.extend(g.unconfirmed.iter().copied().chain(g.pending).take(room).flat_map(|(x, y)| [x, y]));
                (!points.is_empty()).then_some((points, share.color))
            })
            .collect()
    }

    pub fn target<'a>(&self, outputs: &'a [Output]) -> Target<'a> {
        let Some(share) = &self.share else { return Target::Nowhere };
        match monitor::pick(outputs, share.width, share.height, self.wanted.as_deref()) {
            Pick::Output(o) => Target::On(o),
            Pick::NoMatch => Target::Unplaced("no-match"),
            Pick::Ambiguous => Target::Unplaced("ambiguous"),
        }
    }

    /// The current share's status when it changes. Wait for sync and the first overlay configure.
    /// `drawing_on` names the output whose overlay is configured, if any.
    pub fn status(&mut self, outputs: &[Output], drawing_on: Option<&str>) -> Option<(u64, String)> {
        let (conn, share) = (self.conn?, self.share.as_ref().filter(|_| self.synced)?);
        let text = match self.target(outputs) {
            Target::On(o) if drawing_on == Some(o.name.as_str()) => protocol::status(share.generation, Ok(&o.name)),
            Target::On(_) if self.sent.is_some() => protocol::status(share.generation, Err(("configuring", &[]))),
            Target::On(_) | Target::Nowhere => return None,
            Target::Unplaced(why) => {
                // Too many: the ones to choose from. None: every monitor, to compare with the share.
                let listed =
                    outputs.iter().filter(|o| why != "ambiguous" || monitor::fits(o, share.width, share.height));
                let sizes: Vec<String> = listed.map(|o| format!("{} {}×{}", o.name, o.width, o.height)).collect();
                protocol::status(share.generation, Err((why, &sizes)))
            }
        };
        let key = (conn, share.generation, text);
        if self.sent.as_ref() == Some(&key) {
            return None;
        }
        self.sent = Some(key.clone());
        Some((conn, key.2))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "sharer01";
    const YOU: &str = "viewer01";
    const ACCENT: Color = [0x8f, 0xb4, 0xff];
    const SIZE: (f32, f32) = (1000.0, 500.0);

    fn outputs() -> Vec<Output> {
        vec![
            Output { name: "DP-2".into(), width: 3440, height: 1440 },
            Output { name: "DP-3".into(), width: 1440, height: 2560 },
        ]
    }

    fn msg(id: u64, m: Inbound) -> Event {
        Event::Message(id, m)
    }

    fn share(generation: u32) -> Inbound {
        Inbound::Share { generation, me: ME.into(), w: 2560, h: 1072, color: ACCENT }
    }

    fn mark_by(generation: u32, author: &str, mark: Mark) -> Inbound {
        Inbound::Mark { generation, author: author.into(), name: author.into(), color: [1, 2, 3], mark, glass_g: None }
    }

    fn echo(g: u64, wire_g: u64, x: f32, y: f32) -> Event {
        let mark = Mark::Down { g: wire_g, x, y };
        msg(
            1,
            Inbound::Mark { generation: 1, author: ME.into(), name: ME.into(), color: ACCENT, mark, glass_g: Some(g) },
        )
    }

    fn mark(generation: u32, mark: Mark) -> Inbound {
        mark_by(generation, YOU, mark)
    }

    fn pointer(app: &App) -> Option<(f32, f32)> {
        app.visible(0.0).iter().find_map(|m| m.pointer)
    }

    /// Connected, sharing generation 1, synced, overlay up, mouse and keyboard there.
    fn ready() -> App {
        let mut app = App::new(None);
        app.set_seat(true, true, 0.0);
        app.handle(Event::Connected(1), 0.0);
        app.handle(msg(1, share(1)), 0.0);
        app.handle(msg(1, Inbound::Synced { generation: 1 }), 0.0);
        app.set_overlay(true, 0.0);
        app.outgoing.clear();
        app
    }

    fn bar(app: &App) -> Option<Toolbar> {
        app.toolbar().map(|v| Toolbar::layout(v.kind, SIZE.0, &|s| Some(s.len() as f32 * 7.0)))
    }

    fn click(app: &mut App, b: Button, now: f64) {
        let bar = bar(app).unwrap();
        let r = bar.buttons.iter().find(|x| x.0 == b).unwrap().1;
        let (x, y) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
        app.pointer(Pointer::Motion { x, y }, Some(&bar), SIZE, now);
        app.pointer(Pointer::Press { x, y }, Some(&bar), SIZE, now);
        app.pointer(Pointer::Release, Some(&bar), SIZE, now);
    }

    fn drag(app: &mut App, points: &[(f32, f32)], start: f64, step: f64) {
        let bar = bar(app);
        let (x, y) = points[0];
        app.pointer(Pointer::Press { x, y }, bar.as_ref(), SIZE, start);
        for (i, &(x, y)) in points[1..].iter().enumerate() {
            app.pointer(Pointer::Motion { x, y }, bar.as_ref(), SIZE, start + step * (i + 1) as f64);
        }
        app.pointer(Pointer::Release, bar.as_ref(), SIZE, start + step * points.len() as f64);
    }

    fn sent(app: &mut App) -> Vec<String> {
        app.outgoing.drain(..).map(|(_, t)| t).collect()
    }

    fn pen_on(app: &mut App) {
        let generation = app.share.as_ref().unwrap().generation;
        app.handle(msg(1, Inbound::Pen { generation, on: true }), 0.0);
        if matches!(app.pen, Pen::Asking { .. }) {
            app.consent_shown(0.0);
            click(app, Button::Start, CONSENT_MS);
        }
        app.keyboard_focus(true, 0.0);
        assert!(matches!(app.pen, Pen::On { .. }));
        app.pen_capture_committed();
        app.outgoing.clear();
    }

    #[test]
    fn marks_count_only_for_the_current_share_of_the_current_tab() {
        let mut app = App::new(None);
        app.handle(Event::Connected(1), 0.0);
        assert!(!app.handle(msg(1, mark(1, Mark::Move { x: 0.1, y: 0.5 })), 0.0), "no share yet");
        app.handle(msg(1, share(1)), 0.0);
        assert!(app.handle(msg(1, mark(1, Mark::Move { x: 0.2, y: 0.5 })), 0.0));
        assert!(!app.handle(msg(1, mark(0, Mark::Move { x: 0.3, y: 0.5 })), 0.0), "stale gen");
        assert!(!app.handle(msg(2, mark(1, Mark::Move { x: 0.4, y: 0.5 })), 0.0), "another connection");
        assert_eq!(pointer(&app), Some((0.2, 0.5)));
        // A new share starts clean.
        app.handle(msg(1, share(2)), 0.0);
        assert!(app.board.is_empty());
        // Stopping an old share changes nothing; stopping this one clears.
        assert!(!app.handle(msg(1, Inbound::Stop { generation: 1 }), 0.0));
        app.handle(msg(1, mark(2, Mark::Down { g: 1, x: 0.5, y: 0.5 })), 0.0);
        app.handle(msg(1, Inbound::Stop { generation: 2 }), 0.0);
        assert!(app.board.is_empty() && app.share.is_none());
    }

    #[test]
    fn a_closed_or_replaced_tab_clears_everything() {
        let mut app = App::new(None);
        app.handle(Event::Connected(1), 0.0);
        app.handle(msg(1, share(1)), 0.0);
        app.handle(msg(1, mark(1, Mark::Down { g: 1, x: 0.5, y: 0.5 })), 0.0);
        // The newest tab takes over; the old one's close arrives late and changes nothing.
        app.handle(Event::Connected(2), 0.0);
        assert!(app.board.is_empty() && app.share.is_none());
        app.handle(msg(2, share(5)), 0.0);
        assert!(!app.handle(Event::Disconnected(1), 0.0));
        assert!(app.share.is_some());
        app.handle(Event::Disconnected(2), 0.0);
        assert!(app.share.is_none());
    }

    #[test]
    fn wipe_and_forget_follow_the_tab_and_ink_outlives_its_author() {
        let mut app = ready();
        app.handle(msg(1, mark(1, Mark::Down { g: 1, x: 0.5, y: 0.5 })), 0.0);
        app.handle(msg(1, mark(1, Mark::Ping { x: 0.1, y: 0.1 })), 0.0);
        app.handle(msg(1, Inbound::Forget { generation: 1, author: YOU.into() }), 0.0);
        let v = app.visible(0.0);
        assert_eq!((v[0].strokes.len(), v[0].pointer, v[0].pings.len()), (1, None, 0));
        assert!(!app.handle(msg(1, Inbound::Wipe { generation: 0 }), 0.0), "stale gen");
        app.handle(msg(1, Inbound::Wipe { generation: 1 }), 0.0);
        assert!(!app.board.has_any_ink());
    }

    #[test]
    fn the_pen_stays_hidden_until_connected_synced_and_configured_and_comes_back_off() {
        let mut app = App::new(None);
        app.set_seat(true, true, 0.0);
        app.handle(Event::Connected(1), 0.0);
        app.handle(msg(1, share(1)), 0.0);
        app.set_overlay(true, 0.0);
        assert_eq!(app.pen, Pen::Hidden, "not synced");
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert_eq!(app.pen, Pen::Hidden, "the pen can't be asked for before sync");
        app.handle(msg(1, Inbound::Synced { generation: 0 }), 0.0);
        assert_eq!(app.pen, Pen::Hidden, "stale sync");
        app.handle(msg(1, Inbound::Synced { generation: 1 }), 0.0);
        assert_eq!(app.pen, Pen::Off);
        pen_on(&mut app);
        // A new snapshot attempt (new gen) hides it; coming back lands Off, never On.
        app.handle(msg(1, share(2)), 0.0);
        assert_eq!(app.pen, Pen::Hidden);
        assert_eq!(app.input(), Input::None);
        app.handle(msg(1, Inbound::Synced { generation: 2 }), 0.0);
        assert_eq!(app.pen, Pen::Off);
        // Losing the overlay (its monitor went away and came back) does the same.
        pen_on(&mut app);
        app.set_overlay(false, 0.0);
        assert_eq!(app.pen, Pen::Hidden);
        app.set_overlay(true, 0.0);
        assert_eq!(app.pen, Pen::Off);
        for gone in [Event::Message(1, Inbound::Stop { generation: 1 }), Event::Disconnected(1)] {
            let mut app = ready();
            pen_on(&mut app);
            app.handle(gone, 0.0);
            assert_eq!(app.pen, Pen::Hidden);
        }
    }

    #[test]
    fn a_tab_asks_once_per_connection_and_a_new_connection_asks_again() {
        let mut app = ready();
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
        assert_eq!(app.input(), Input::Toolbar);
        assert_eq!(app.toolbar().unwrap().kind, Kind::Ask);
        // A click off the button does nothing (and outside the toolbar never reaches Glass).
        let b = bar(&app).unwrap();
        app.pointer(Pointer::Press { x: b.pill.x + 5.0, y: b.pill.y + 5.0 }, Some(&b), SIZE, 0.0);
        app.pointer(Pointer::Release, Some(&b), SIZE, 0.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
        assert!(sent(&mut app).is_empty());
        app.consent_shown(0.0);
        click(&mut app, Button::Start, CONSENT_MS);
        app.keyboard_focus(true, CONSENT_MS);
        assert_eq!(app.pen, Pen::On { gesture: None });
        assert_eq!(app.input(), Input::All);
        app.pen_capture_committed();
        assert_eq!(sent(&mut app), [r#"{"gen":1,"on":true,"t":"pen"}"#]);
        click(&mut app, Button::Done, 0.0);
        assert_eq!(app.pen, Pen::Off);
        assert_eq!(sent(&mut app), [r#"{"gen":1,"on":false,"t":"pen"}"#]);
        // Same connection, even a later generation: straight on.
        app.handle(msg(1, share(2)), 0.0);
        app.handle(msg(1, Inbound::Synced { generation: 2 }), 0.0);
        app.handle(msg(1, Inbound::Pen { generation: 2, on: true }), 0.0);
        app.keyboard_focus(true, 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        // A replacing tab has to be allowed again.
        app.handle(Event::Connected(2), 0.0);
        app.handle(msg(2, share(1)), 0.0);
        app.handle(msg(2, Inbound::Synced { generation: 1 }), 0.0);
        app.handle(msg(2, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
    }

    #[test]
    fn start_drawing_counts_only_once_it_has_been_on_the_screen_a_while() {
        let mut app = ready();
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        click(&mut app, Button::Start, 2000.0);
        assert!(matches!(app.pen, Pen::Asking { .. }), "not on the screen yet");
        app.consent_shown(2000.0);
        click(&mut app, Button::Start, 2000.0 + CONSENT_MS - 1.0);
        assert!(matches!(app.pen, Pen::Asking { .. }), "too soon after it went up");
        // A press in the grace doesn't count when it's released after it.
        let b = bar(&app).unwrap();
        let r = b.buttons.iter().find(|x| x.0 == Button::Start).unwrap().1;
        let (x, y) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
        app.pointer(Pointer::Press { x, y }, Some(&b), SIZE, 2000.0 + CONSENT_MS - 1.0);
        app.pointer(Pointer::Release, Some(&b), SIZE, 2000.0 + CONSENT_MS + 50.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
        // Up again (moved, or shown again after a failure): the grace starts over.
        app.consent_shown(3000.0);
        click(&mut app, Button::Start, 3000.0 + CONSENT_MS - 1.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
        click(&mut app, Button::Start, 3000.0 + CONSENT_MS);
        assert!(matches!(app.pen, Pen::Focusing { .. }));
        // It belongs to the question it was shown for.
        app.escape(4000.0);
        app.handle(Event::Connected(2), 4000.0);
        app.handle(msg(2, share(1)), 4000.0);
        app.handle(msg(2, Inbound::Synced { generation: 1 }), 4000.0);
        app.handle(msg(2, Inbound::Pen { generation: 1, on: true }), 4000.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
        click(&mut app, Button::Start, 9000.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
    }

    #[test]
    fn an_ask_that_replaces_the_one_on_screen_still_needs_showing_and_then_counts() {
        let mut app = ready();
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        app.consent_shown(10.0);
        assert!(!app.consent_due());
        // Off and on again in one batch: the same bar stays up, but this is a new question.
        app.handle(msg(1, Inbound::Pen { generation: 1, on: false }), 100.0);
        app.ask_after = f64::NEG_INFINITY;
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 100.0);
        assert!(app.consent_due(), "the backend must report the next frame that shows it");
        click(&mut app, Button::Start, 2000.0);
        assert!(matches!(app.pen, Pen::Asking { .. }), "not reported on the screen yet");
        app.consent_shown(2000.0);
        click(&mut app, Button::Start, 2000.0 + CONSENT_MS);
        assert!(matches!(app.pen, Pen::Focusing { .. }), "not left unclickable");
    }

    #[test]
    fn an_unanswered_ask_keeps_the_tab_from_asking_again_for_a_while() {
        let mut app = ready();
        let on = |app: &mut App, now| app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), now);
        on(&mut app, 0.0);
        app.tick(ASK_MS);
        assert_eq!(app.pen, Pen::Off);
        on(&mut app, ASK_MS + ASK_COOLDOWN_MS - 1.0);
        assert_eq!(app.pen, Pen::Off, "asked again right after giving up");
        on(&mut app, ASK_MS + ASK_COOLDOWN_MS);
        assert!(matches!(app.pen, Pen::Asking { .. }));

        // The tab withdrawing its ask counts the same, so it can't keep the bar up by asking anew.
        let t = 100_000.0;
        app.handle(msg(1, Inbound::Pen { generation: 1, on: false }), t);
        on(&mut app, t + 1.0);
        assert_eq!(app.pen, Pen::Off);
        assert!(sent(&mut app).is_empty(), "the pen never went on");

        // The sharer's own key doesn't wait.
        app.toggle(t + 2.0);
        assert!(matches!(app.pen, Pen::Focusing { .. }));
        app.escape(t + 3.0);

        // An answered ask leaves no wait behind: a replacing tab may ask at once.
        let t = t + ASK_COOLDOWN_MS;
        on(&mut app, t);
        app.consent_shown(t);
        click(&mut app, Button::Start, t + CONSENT_MS);
        assert!(matches!(app.pen, Pen::Focusing { .. }));
        app.handle(Event::Connected(2), t + CONSENT_MS);
        app.handle(msg(2, share(1)), t + CONSENT_MS);
        app.handle(msg(2, Inbound::Synced { generation: 1 }), t + CONSENT_MS);
        app.handle(msg(2, Inbound::Pen { generation: 1, on: true }), t + CONSENT_MS);
        assert!(matches!(app.pen, Pen::Asking { .. }));
    }

    #[test]
    fn asking_gives_up_by_itself() {
        let mut app = ready();
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 100.0);
        assert_eq!(app.next_wake(), Some(100.0 + ASK_MS));
        assert!(!app.tick(100.0 + ASK_MS - 1.0));
        assert!(app.tick(100.0 + ASK_MS));
        assert_eq!(app.pen, Pen::Off);
        assert!(sent(&mut app).is_empty(), "the pen never went on");
    }

    #[test]
    fn activation_requires_keyboard_focus() {
        let mut app = ready();
        app.toggle(0.0);
        assert_eq!(app.input(), Input::Keyboard);
        assert!(sent(&mut app).is_empty());
        app.keyboard_focus(true, 1.0);
        assert_eq!(app.input(), Input::All);
        assert!(sent(&mut app).is_empty(), "the input region has not been committed");
        app.pen_capture_committed();
        assert_eq!(sent(&mut app), [protocol::pen(1, true)]);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, None, SIZE, 2.0);
        sent(&mut app);
        app.keyboard_focus(false, 3.0);
        assert_eq!(app.input(), Input::None);
        assert_eq!(
            sent(&mut app),
            [r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#, r#"{"gen":1,"on":false,"t":"pen"}"#,]
        );
        app.keyboard_focus(true, 4.0);
        assert_eq!(app.input(), Input::None);

        app.toggle(5.0);
        assert_eq!(app.next_wake(), Some(5.0 + FOCUS_MS));
        app.keyboard_focus(true, 5.0 + FOCUS_MS);
        assert_eq!(app.input(), Input::None, "a late enter can't activate the pen");
    }

    #[test]
    fn toggle_and_escape() {
        let mut app = App::new(None);
        app.set_seat(true, true, 0.0);
        assert!(app.toggle(0.0).starts_with("nothing to draw on"));
        let mut app = ready();
        assert_eq!(app.toggle(0.0), "waiting for keyboard focus");
        app.keyboard_focus(true, 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None }, "the sharer's own key needs no asking");
        assert_eq!(app.toggle(0.0), "pen off");
        assert_eq!(app.pen, Pen::Off);
        // Toggle answers an open question too.
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        app.toggle(0.0);
        app.keyboard_focus(true, 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        app.escape(0.0);
        assert_eq!(app.pen, Pen::Off);
        // The tab can put it away too.
        app.toggle(0.0);
        app.keyboard_focus(true, 0.0);
        app.handle(msg(1, Inbound::Pen { generation: 1, on: false }), 0.0);
        assert_eq!(app.pen, Pen::Off);
    }

    #[test]
    fn the_pen_needs_a_mouse_and_a_keyboard() {
        let mut app = ready();
        app.set_seat(true, false, 0.0);
        assert_eq!(app.toggle(0.0), "no mouse and keyboard to draw with");
        assert_eq!(app.pen, Pen::Off);
        // Asking only needs the mouse; the answer then waits for a keyboard.
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        app.consent_shown(0.0);
        click(&mut app, Button::Start, CONSENT_MS);
        assert_eq!(app.pen, Pen::Off);
        app.set_seat(true, true, 0.0);
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert_eq!(app.input(), Input::Keyboard, "allowed already");
        app.keyboard_focus(true, 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        app.set_seat(true, false, 0.0);
        assert_eq!(app.pen, Pen::Off);
    }

    #[test]
    fn a_stroke_goes_to_the_tab_thinned_and_paced() {
        let mut app = ready();
        pen_on(&mut app);
        let bar = bar(&app);
        let p = |x: f32, y: f32| Pointer::Motion { x, y };
        app.pointer(Pointer::Press { x: 100.0, y: 400.0 }, bar.as_ref(), SIZE, 0.0);
        app.pointer(p(100.5, 400.0), bar.as_ref(), SIZE, 10.0); // too close to the last point
        app.pointer(p(200.0, 400.0), bar.as_ref(), SIZE, 12.0);
        app.pointer(p(300.0, 400.0), bar.as_ref(), SIZE, 14.0); // too soon: held back
        assert_eq!(app.next_wake(), Some(12.0 + LINE_EVERY_MS));
        app.tick(20.0);
        app.pointer(p(400.0, 400.0), bar.as_ref(), SIZE, 21.0);
        app.pointer(Pointer::Release, bar.as_ref(), SIZE, 22.0);
        assert_eq!(
            sent(&mut app),
            [
                r#"{"g":1,"gen":1,"m":{"t":"down","x":0.1,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.2,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.3,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#,
            ]
        );
        // The next stroke gets the next number. Presses on the toolbar never draw.
        drag(&mut app, &[(100.0, 300.0), (120.0, 300.0)], 100.0, 10.0);
        assert!(sent(&mut app)[0].contains(r#""g":2"#));
        let b = bar.unwrap();
        app.pointer(Pointer::Press { x: b.pill.x + 3.0, y: b.pill.y + 3.0 }, Some(&b), SIZE, 200.0);
        app.pointer(Pointer::Release, Some(&b), SIZE, 200.0);
        assert!(sent(&mut app).is_empty());
    }

    #[test]
    fn delayed_echo_keeps_earlier_ink_visible() {
        let mut app = ready();
        pen_on(&mut app);
        drag(&mut app, &[(100.0, 100.0)], 1.0, 8.0);
        app.pointer(Pointer::Press { x: 200.0, y: 100.0 }, None, SIZE, 10.0);
        let me = |m| msg(1, mark_by(1, ME, m));
        app.handle(echo(1, 10, 0.1, 0.2), 20.0);
        app.handle(me(Mark::Up { g: 10 }), 20.0);
        app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 1 }), 20.0);
        let visible = app.visible(20.0);
        assert_eq!(visible[0].strokes.iter().map(|s| s.points).collect::<Vec<_>>(), [&[0.1, 0.2][..]]);
        app.handle(me(Mark::Undo), 21.0);
        assert_eq!(app.provisional(), [(vec![0.2, 0.2], ACCENT)]);
        app.handle(me(Mark::Down { g: 11, x: 0.9, y: 0.2 }), 22.0); // Browser stroke, no tag.
        app.handle(echo(2, 12, 0.2, 0.2), 23.0);
        let visible = app.visible(23.0);
        assert_eq!(visible[0].strokes.iter().map(|s| s.points).collect::<Vec<_>>(), [&[0.9, 0.2][..]]);
    }

    #[test]
    fn provisional_stroke_cannot_exceed_owner_point_limit() {
        let mut app = ready();
        pen_on(&mut app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, None, SIZE, 0.0);
        for i in 1..=4_000 {
            let x = if i % 2 == 0 { 100.0 } else { 200.0 };
            app.pointer(Pointer::Motion { x, y: 100.0 }, None, SIZE, i as f64 * LINE_EVERY_MS);
        }
        assert_eq!(app.provisional()[0].0.len() / 2, 4_000);
    }

    #[test]
    fn provisional_ink_uses_remaining_board_and_author_budget() {
        use crate::board::{OWNER_AUTHOR_POINTS, OWNER_BOARD_POINTS, OWNER_STROKE_POINTS};

        for board_limited in [false, true] {
            let mut app = ready();
            let seed = |app: &mut App, author: &str, g, n| {
                let points = vec![0.9; n * 2];
                app.handle(msg(1, mark_by(1, author, Mark::Pts { g, new: true, points })), 0.0);
                app.handle(msg(1, mark_by(1, author, Mark::Up { g })), 0.0);
            };
            for i in 0..if board_limited { 5 } else { 1 } {
                let viewer = format!("viewer{i:02}");
                let author = if board_limited { &viewer } else { ME };
                seed(&mut app, author, 90, OWNER_STROKE_POINTS);
                seed(&mut app, author, 91, OWNER_STROKE_POINTS);
                let remaining = OWNER_AUTHOR_POINTS - 2 * OWNER_STROKE_POINTS;
                seed(&mut app, author, 92, remaining - if i == 0 { 3 } else { 0 });
            }
            if board_limited {
                assert_eq!(app.board.local_stroke_limit(ME, None), 3);
                assert_eq!(OWNER_BOARD_POINTS, 5 * OWNER_AUTHOR_POINTS);
            }

            pen_on(&mut app);
            app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, None, SIZE, 0.0);
            app.pointer(Pointer::Motion { x: 200.0, y: 100.0 }, None, SIZE, 8.0);
            app.pointer(Pointer::Motion { x: 300.0, y: 100.0 }, None, SIZE, 16.0);
            app.pointer(Pointer::Motion { x: 400.0, y: 100.0 }, None, SIZE, 24.0);
            assert_eq!(app.provisional(), [(vec![0.1, 0.2, 0.2, 0.2, 0.3, 0.2], ACCENT)]);

            // The tab dropped the first line but accepted the second, freeing one more point.
            app.handle(echo(1, 93, 0.1, 0.2), 25.0);
            app.handle(msg(1, mark_by(1, ME, Mark::Line { g: 93, x: 0.3, y: 0.2 })), 25.0);
            assert_eq!(app.provisional(), [(vec![0.1, 0.2, 0.3, 0.2], ACCENT)]);
            app.pointer(Pointer::Motion { x: 400.0, y: 100.0 }, None, SIZE, 26.0);
            assert_eq!(app.provisional(), [(vec![0.1, 0.2, 0.3, 0.2, 0.4, 0.2], ACCENT)]);
            app.pointer(Pointer::Release, None, SIZE, 27.0);
            app.handle(msg(1, mark_by(1, ME, Mark::Up { g: 93 })), 28.0);
            assert_eq!(app.provisional(), [(vec![0.1, 0.2, 0.3, 0.2], ACCENT)]);
            app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 1 }), 28.0);
            assert!(app.provisional().is_empty());
            assert_eq!(app.board.stroke_points(ME, 93), Some((&[0.1, 0.2, 0.3, 0.2][..], false)));
        }
    }

    #[test]
    fn release_and_pen_off_never_send_a_line_early() {
        for (now, line_count) in [(11.0, 1), (17.0, 2)] {
            for release in [true, false] {
                let mut app = ready();
                pen_on(&mut app);
                app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, None, SIZE, 1.0);
                app.pointer(Pointer::Motion { x: 200.0, y: 100.0 }, None, SIZE, 9.0);
                app.pointer(Pointer::Motion { x: 300.0, y: 100.0 }, None, SIZE, 10.0);
                if release {
                    app.pointer(Pointer::Release, None, SIZE, now);
                } else {
                    app.escape(now);
                }
                let frames = sent(&mut app);
                assert_eq!(frames.iter().filter(|s| s.contains(r#""t":"line""#)).count(), line_count);
                assert!(frames.iter().any(|s| s.contains(r#""t":"up""#)));
            }
        }
    }

    #[test]
    fn glass_paints_its_stroke_until_the_tab_has_handled_it_without_painting_it_twice() {
        let mut app = ready();
        pen_on(&mut app);
        drag(&mut app, &[(100.0, 100.0), (200.0, 100.0)], 0.0, 10.0);
        assert_eq!(app.provisional(), [(vec![0.1, 0.2, 0.2, 0.2], ACCENT)]);
        // The tab's copy arrives on the board; only one of the two is painted.
        let me = |m| msg(1, mark_by(1, ME, m));
        app.handle(echo(1, 40, 0.1, 0.2), 0.0);
        app.handle(me(Mark::Line { g: 40, x: 0.2, y: 0.2 }), 0.0);
        app.handle(me(Mark::Up { g: 40 }), 0.0);
        assert_eq!(app.visible(0.0)[0].strokes.len(), 0);
        // inkEnd for another gesture changes nothing; for this one, the board's copy takes over.
        assert!(!app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 9 }), 0.0));
        app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 1 }), 0.0);
        assert!(app.provisional().is_empty());
        assert_eq!(app.visible(0.0)[0].strokes.len(), 1);
        // A refused stroke just goes.
        drag(&mut app, &[(100.0, 100.0), (200.0, 100.0)], 50.0, 10.0);
        app.handle(msg(1, Inbound::InkRejected { generation: 1, g: 2 }), 0.0);
        assert!(app.provisional().is_empty());
    }

    #[test]
    fn erase_sequenced_before_desktop_down_keeps_the_drag() {
        for erase in [Inbound::Wipe { generation: 1 }, mark_by(1, ME, Mark::Clear)] {
            let mut app = ready();
            pen_on(&mut app);
            app.handle(msg(1, mark_by(1, ME, Mark::Down { g: 100, x: 0.1, y: 0.1 })), 10.0);
            app.pointer(Pointer::Press { x: 200.0, y: 100.0 }, None, SIZE, 20.0);
            sent(&mut app);
            app.handle(msg(1, erase), 30.0);
            assert!(!app.provisional().is_empty(), "an earlier erase removed the new desktop preview");
            assert!(sent(&mut app).is_empty());
            app.handle(echo(1, 101, 0.2, 0.2), 35.0);
            app.pointer(Pointer::Motion { x: 400.0, y: 200.0 }, None, SIZE, 50.0);
            assert_eq!(sent(&mut app), [r#"{"g":1,"gen":1,"m":{"t":"line","x":0.4,"y":0.4},"t":"ink"}"#]);
        }
    }

    #[test]
    fn fast_desktop_strokes_remain_visible_until_their_own_echoes() {
        let mut app = ready();
        pen_on(&mut app);
        drag(&mut app, &[(200.0, 100.0), (400.0, 200.0)], 20.0, 12.0);
        app.pointer(Pointer::Press { x: 600.0, y: 300.0 }, None, SIZE, 50.0);
        let previews: Vec<_> = app.provisional().into_iter().map(|(points, _)| points).collect();
        assert_eq!(previews, [vec![0.2, 0.2, 0.4, 0.4], vec![0.6, 0.6]]);

        app.handle(echo(1, 101, 0.2, 0.2), 60.0);
        assert!(app.visible(60.0).iter().all(|author| author.strokes.is_empty()));
        app.handle(msg(1, mark_by(1, ME, Mark::Line { g: 101, x: 0.4, y: 0.4 })), 61.0);
        app.handle(msg(1, mark_by(1, ME, Mark::Up { g: 101 })), 62.0);
        app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 1 }), 63.0);
        let previews: Vec<_> = app.provisional().into_iter().map(|(points, _)| points).collect();
        assert_eq!(previews, [vec![0.6, 0.6]]);
        assert_eq!(app.visible(63.0)[0].strokes[0].points, [0.2, 0.2, 0.4, 0.4]);
    }

    #[test]
    fn erasing_cancels_the_stroke_glass_is_painting_and_the_rest_of_the_drag_does_nothing() {
        let wipe = |app: &mut App| {
            app.handle(msg(1, Inbound::Wipe { generation: 1 }), 0.0);
        };
        let clear_mine = |app: &mut App| {
            app.handle(msg(1, mark_by(1, ME, Mark::Clear)), 0.0);
        };
        let undo_it = |app: &mut App| {
            app.handle(msg(1, mark_by(1, ME, Mark::Undo)), 0.0);
        };
        for erase in [wipe as fn(&mut App), clear_mine, undo_it] {
            let mut app = ready();
            pen_on(&mut app);
            let bar = bar(&app);
            app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 0.0);
            app.handle(echo(1, 7, 0.1, 0.2), 0.0);
            sent(&mut app);
            erase(&mut app);
            assert!(app.provisional().is_empty());
            assert_eq!(sent(&mut app), [r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#]);
            app.pointer(Pointer::Motion { x: 300.0, y: 100.0 }, bar.as_ref(), SIZE, 20.0);
            app.pointer(Pointer::Release, bar.as_ref(), SIZE, 30.0);
            assert!(sent(&mut app).is_empty());
            assert!(app.provisional().is_empty());
        }
        // Someone else's clear, or my undo of an older stroke, leaves it alone.
        let mut app = ready();
        app.handle(msg(1, mark_by(1, ME, Mark::Down { g: 3, x: 0.5, y: 0.5 })), 0.0);
        pen_on(&mut app);
        let bar = bar(&app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 0.0);
        app.handle(msg(1, mark(1, Mark::Clear)), 0.0);
        app.handle(msg(1, mark_by(1, ME, Mark::Undo)), 0.0);
        assert!(!app.provisional().is_empty());
    }

    #[test]
    fn leaving_the_pen_mid_stroke_ends_it_first() {
        let mut app = ready();
        pen_on(&mut app);
        let bar = bar(&app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 0.0);
        app.pointer(Pointer::Motion { x: 300.0, y: 100.0 }, bar.as_ref(), SIZE, 1.0);
        sent(&mut app);
        app.escape(2.0);
        assert_eq!(
            sent(&mut app),
            [r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#, r#"{"gen":1,"on":false,"t":"pen"}"#,]
        );
        assert!(app.provisional().is_empty());
        // Leaving the surface mid-drag ends the stroke too.
        app.toggle(3.0);
        app.keyboard_focus(true, 3.0);
        sent(&mut app);
        let bar = self::bar(&app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 10.0);
        app.pointer(Pointer::Leave, bar.as_ref(), SIZE, 11.0);
        assert!(sent(&mut app).last().unwrap().contains(r#""t":"up""#));
        // A new snapshot attempt mid-stroke ends it under the old generation. The tab knows a new
        // generation starts with the pen off, so that isn't said.
        let bar = self::bar(&app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 21.0);
        sent(&mut app);
        app.handle(msg(1, share(2)), 22.0);
        assert_eq!(sent(&mut app), [r#"{"g":3,"gen":1,"m":{"t":"up"},"t":"ink"}"#]);
        assert_eq!(app.pen, Pen::Hidden);
    }

    #[test]
    fn toolbar_buttons_send_erasing_and_show_what_they_can_do() {
        let mut app = ready();
        pen_on(&mut app);
        let v = app.toolbar().unwrap();
        assert_eq!((v.kind, v.accent, v.mine, v.any), (Kind::Pen, ACCENT, false, false));
        // Disabled buttons do nothing.
        click(&mut app, Button::Undo, 0.0);
        assert!(sent(&mut app).is_empty());
        app.handle(msg(1, mark(1, Mark::Down { g: 1, x: 0.5, y: 0.5 })), 0.0);
        assert!(!app.toolbar().unwrap().mine && app.toolbar().unwrap().any);
        click(&mut app, Button::ClearAll, 0.0);
        app.handle(msg(1, mark_by(1, ME, Mark::Down { g: 1, x: 0.5, y: 0.5 })), 0.0);
        click(&mut app, Button::Undo, 0.0);
        click(&mut app, Button::ClearMine, 0.0);
        assert_eq!(
            sent(&mut app),
            [
                r#"{"gen":1,"m":{"t":"wipe"},"t":"ink"}"#,
                r#"{"gen":1,"m":{"t":"undo"},"t":"ink"}"#,
                r#"{"gen":1,"m":{"t":"clear"},"t":"ink"}"#,
            ]
        );
        // Hover and press show; letting go off the button does nothing.
        let b = bar(&app).unwrap();
        let r = b.buttons[0].1;
        app.pointer(Pointer::Motion { x: r.x + 1.0, y: r.y + 1.0 }, Some(&b), SIZE, 0.0);
        app.pointer(Pointer::Press { x: r.x + 1.0, y: r.y + 1.0 }, Some(&b), SIZE, 0.0);
        let v = app.toolbar().unwrap();
        assert_eq!((v.hover, v.pressed), (Some(Button::Undo), Some(Button::Undo)));
        app.pointer(Pointer::Motion { x: 10.0, y: 400.0 }, Some(&b), SIZE, 0.0);
        app.pointer(Pointer::Release, Some(&b), SIZE, 0.0);
        assert!(sent(&mut app).is_empty());
        assert_eq!(app.toolbar().unwrap().pressed, None);
    }

    #[test]
    fn status_waits_for_sync_and_the_overlay_and_goes_out_once() {
        let mut app = App::new(None);
        let outs = outputs();
        app.handle(Event::Connected(1), 0.0);
        app.handle(msg(1, share(1)), 0.0);
        assert_eq!(app.target(&outs), Target::On(&outs[0]));
        assert_eq!(app.status(&outs, Some("DP-2")), None, "not synced");
        app.handle(msg(1, Inbound::Synced { generation: 1 }), 0.0);
        assert_eq!(app.status(&outs, None), None);
        let (conn, text) = app.status(&outs, Some("DP-2")).unwrap();
        assert_eq!((conn, text.as_str()), (1, r#"{"gen":1,"output":"DP-2","t":"status"}"#));
        assert_eq!(app.status(&outs, Some("DP-2")), None);
    }

    #[test]
    fn losing_and_reconfiguring_the_same_overlay_revokes_and_restores_readiness() {
        let mut app = ready();
        let outs = outputs();
        let ready = app.status(&outs, Some("DP-2")).unwrap();
        pen_on(&mut app);
        sent(&mut app);

        app.set_overlay(false, 0.0);
        assert_eq!(sent(&mut app), [protocol::pen(1, false)]);
        assert_eq!(
            app.status(&outs, None),
            Some((ready.0, r#"{"gen":1,"output":null,"outputs":[],"t":"status","why":"configuring"}"#.into()))
        );
        assert_eq!(app.status(&outs, None), None);

        app.set_overlay(true, 0.0);
        assert_eq!(app.status(&outs, Some("DP-2")), Some(ready));
        assert_eq!(app.status(&outs, Some("DP-2")), None);
        assert_eq!(app.pen, Pen::Off);
    }

    #[test]
    fn an_unplaceable_share_says_why_with_every_monitors_size() {
        let synced = |app: &mut App, w, h| {
            app.handle(Event::Connected(1), 0.0);
            app.handle(msg(1, Inbound::Share { generation: 1, me: ME.into(), w, h, color: ACCENT }), 0.0);
            app.handle(msg(1, Inbound::Synced { generation: 1 }), 0.0);
        };
        let mut app = App::new(None);
        let outs = outputs();
        synced(&mut app, 1920, 1080);
        let (_, text) = app.status(&outs, None).unwrap();
        assert_eq!(
            text,
            r#"{"gen":1,"output":null,"outputs":["DP-2 3440×1440","DP-3 1440×2560"],"t":"status","why":"no-match"}"#
        );
        // Too many matches: only those are listed, to choose from.
        let twins = vec![
            Output { name: "eDP-1".into(), width: 1600, height: 1000 },
            Output { name: "DP-1".into(), width: 1920, height: 1080 },
            Output { name: "DP-2".into(), width: 1920, height: 1080 },
        ];
        let mut app = App::new(None);
        synced(&mut app, 1280, 720);
        let (_, text) = app.status(&twins, None).unwrap();
        assert_eq!(
            text,
            r#"{"gen":1,"output":null,"outputs":["DP-1 1920×1080","DP-2 1920×1080"],"t":"status","why":"ambiguous"}"#
        );
        // --output naming a monitor of another shape doesn't override the check.
        let mut app = App::new(Some("DP-3".into()));
        synced(&mut app, 2560, 1072);
        assert_eq!(app.target(&outs), Target::Unplaced("no-match"));
    }
}
