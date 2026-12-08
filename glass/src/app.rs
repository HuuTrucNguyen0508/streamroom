//! What the overlay shows and does, from what the tab said and what the sharer did. Platform backends
//! feed it events, send what it queues in `outgoing`, and apply `input()` to the overlay; they own the
//! window and the pixels.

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
    /// Glass takes the mouse and Esc. `gesture` is the stroke Glass paints itself until the tab says
    /// it's handled.
    On { gesture: Option<Gesture> },
}

#[derive(Debug, PartialEq)]
pub struct Gesture {
    /// Glass's own gesture number.
    pub g: u64,
    /// Points sent, as sent.
    points: Vec<f32>,
    /// The newest point not sent yet: lines go out at most every LINE_EVERY_MS.
    pending: Option<(f32, f32)>,
    sent_at: f64,
    /// The board's next stroke serial when `down` went out: the sharer's first stroke from then on
    /// is the tab's copy of this one.
    after: u64,
    /// The button is still down.
    held: bool,
}

/// What the overlay takes from the seat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    /// Nothing: an empty input region, no keyboard.
    None,
    /// Clicks on the toolbar only, no keyboard.
    Toolbar,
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
    /// An overlay is configured on the share's monitor.
    overlay: bool,
    /// The seat has a pointer, and a keyboard.
    seat: (bool, bool),
    next_g: u64,
    press: Press,
    hover: Option<Button>,
    /// Messages for the tab: (connection, frame).
    pub outgoing: Vec<(u64, String)>,
    /// The last status sent, so each share's status goes out once.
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
            overlay: false,
            seat: (false, false),
            next_g: 1,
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
                self.reset();
            }
            Event::Disconnected(id) if self.conn == Some(id) => {
                self.conn = None;
                self.reset();
            }
            Event::Disconnected(_) => return false,
            Event::Message(id, _) if self.conn != Some(id) => return false,
            Event::Message(_, Inbound::Share { generation, me, w, h, color }) => {
                // A held stroke ends under the generation it was drawn in.
                self.hide();
                self.board.clear();
                self.share = Some(Share { generation, me, width: w, height: h, color });
                self.synced = false;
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
                        self.reset();
                        true
                    }
                    Inbound::Mark { generation, author, name, color, mark } if current(generation) => {
                        self.mark(&author, &name, color, mark, now)
                    }
                    Inbound::Wipe { generation } if current(generation) => {
                        self.cancel();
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

    fn reset(&mut self) {
        self.share = None;
        self.synced = false;
        self.board.clear();
        self.hide();
    }

    fn mark(&mut self, author: &str, name: &str, color: Color, mark: Mark, now: f64) -> bool {
        // My own clear, or an undo that takes the copy of the stroke I'm painting, ends that stroke.
        if self.share.as_ref().is_some_and(|s| s.me == author) {
            let takes_mine = match mark {
                Mark::Clear => true,
                Mark::Undo => self.copy().is_some_and(|c| self.board.last_stroke(author) == Some(c)),
                _ => false,
            };
            if takes_mine {
                self.cancel();
            }
        }
        self.board.apply(author, name, color, mark, now)
    }

    /// The tab handled Glass's gesture `g`: the board has it now (or never will).
    fn finish(&mut self, g: u64) -> bool {
        let Pen::On { gesture } = &mut self.pen else { return false };
        if gesture.as_ref().is_none_or(|x| x.g != g) {
            return false;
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

    /// The tab's copy of the stroke Glass is painting, once the board has it.
    fn copy(&self) -> Option<u64> {
        let Pen::On { gesture: Some(gesture) } = &self.pen else { return None };
        self.board.first_stroke_since(&self.share.as_ref()?.me, gesture.after)
    }

    // The pen.

    fn ready(&self) -> bool {
        self.conn.is_some() && self.share.is_some() && self.synced && self.overlay
    }

    fn can_draw(&self) -> bool {
        self.seat.0 && self.seat.1
    }

    /// Moves the pen to `next`, ending a held stroke first.
    fn set_pen(&mut self, next: Pen) {
        if let Pen::On { gesture: Some(gesture) } = &mut self.pen
            && gesture.held
        {
            let g = gesture.g;
            if let Some((x, y)) = gesture.pending.take() {
                self.send_ink(Ink::Line { g, x, y });
            }
            self.send_ink(Ink::Up { g });
        }
        self.pen = next;
        self.press = Press::None;
        self.hover = None;
    }

    fn hide(&mut self) {
        if self.pen != Pen::Hidden {
            self.set_pen(Pen::Hidden);
        }
    }

    fn turn_off(&mut self) {
        if matches!(self.pen, Pen::Asking { .. } | Pen::On { .. }) {
            self.set_pen(Pen::Off);
        }
    }

    fn turn_on(&mut self) {
        if !matches!(self.pen, Pen::On { .. }) {
            self.set_pen(Pen::On { gesture: None });
        }
    }

    /// The tab's "Pen on desktop" (or off).
    fn request(&mut self, on: bool, now: f64) {
        if !on {
            return self.turn_off();
        }
        match self.pen {
            Pen::Hidden | Pen::On { .. } => {}
            Pen::Off | Pen::Asking { .. } if self.granted == self.conn => {
                if self.can_draw() {
                    self.turn_on();
                }
            }
            Pen::Off => {
                if self.seat.0 {
                    self.set_pen(Pen::Asking { since: now });
                }
            }
            Pen::Asking { .. } => {}
        }
    }

    /// `streamroom-glass --toggle`: the sharer's own key, so no asking.
    pub fn toggle(&mut self, now: f64) -> &'static str {
        let answer = match self.pen {
            Pen::Hidden => "nothing to draw on: share a monitor with Show marks on my desktop on",
            Pen::On { .. } => {
                self.turn_off();
                "pen off"
            }
            Pen::Off | Pen::Asking { .. } if !self.can_draw() => "no mouse and keyboard to draw with",
            Pen::Off | Pen::Asking { .. } => {
                self.turn_on();
                "pen on"
            }
        };
        self.settle(now);
        answer
    }

    pub fn escape(&mut self, now: f64) {
        if matches!(self.pen, Pen::On { .. }) {
            self.turn_off();
        }
        self.settle(now);
    }

    /// Whether the overlay on the share's monitor is configured. A new overlay is a fresh start.
    pub fn set_overlay(&mut self, configured: bool, now: f64) {
        if self.overlay != configured {
            self.overlay = configured;
            if !configured {
                self.hide();
            }
        }
        self.settle(now);
    }

    pub fn set_seat(&mut self, pointer: bool, keyboard: bool, now: f64) {
        self.seat = (pointer, keyboard);
        self.settle(now);
    }

    /// Brings the pen in line with everything else, and tells the tab when it went on or off.
    fn settle(&mut self, now: f64) {
        if !self.ready() {
            self.hide();
        } else if self.pen == Pen::Hidden {
            self.set_pen(Pen::Off);
        }
        match self.pen {
            Pen::On { .. } if !self.can_draw() => self.set_pen(Pen::Off),
            Pen::Asking { since } if !self.seat.0 || now - since >= ASK_MS => self.set_pen(Pen::Off),
            _ => {}
        }
        if let (Some(conn), Some(share)) = (self.conn, &self.share) {
            let on = matches!(self.pen, Pen::On { .. });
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
            Pen::Hidden | Pen::Off => Input::None,
        }
    }

    pub fn toolbar(&self) -> Option<View> {
        let kind = match &self.pen {
            Pen::Asking { .. } => Kind::Ask,
            Pen::On { .. } => Kind::Pen,
            Pen::Hidden | Pen::Off => return None,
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
        let Some(view) = self.toolbar() else { return false };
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
                self.end();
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
                if self.can_draw() { self.turn_on() } else { self.turn_off() }
            }
            Button::Undo | Button::ClearMine | Button::ClearAll => {
                self.cancel();
                self.send_ink(match b {
                    Button::Undo => Ink::Undo,
                    Button::ClearMine => Ink::Clear,
                    _ => Ink::Wipe,
                });
            }
            Button::Done => self.turn_off(),
        }
        self.settle(now);
    }

    fn begin(&mut self, x: f32, y: f32, now: f64) {
        let Pen::On { gesture } = &mut self.pen else { return };
        let g = self.next_g;
        self.next_g += 1;
        *gesture = Some(Gesture {
            g,
            points: vec![x, y],
            pending: None,
            sent_at: now,
            after: self.board.next_serial(),
            held: true,
        });
        self.press = Press::Drawing;
        self.send_ink(Ink::Down { g, x, y });
    }

    fn extend(&mut self, x: f32, y: f32, now: f64) {
        let Pen::On { gesture: Some(gesture) } = &mut self.pen else { return };
        let n = gesture.points.len();
        let (lx, ly) = (gesture.points[n - 2], gesture.points[n - 1]);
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
        if now - gesture.sent_at < LINE_EVERY_MS {
            return;
        }
        let Some((x, y)) = gesture.pending.take() else { return };
        gesture.points.extend([x, y]);
        gesture.sent_at = now;
        let g = gesture.g;
        self.send_ink(Ink::Line { g, x, y });
    }

    fn end(&mut self) {
        self.press = Press::None;
        let Pen::On { gesture: Some(gesture) } = &mut self.pen else { return };
        gesture.held = false;
        let g = gesture.g;
        // The last point goes out with the release, however soon after the one before.
        if let Some((x, y)) = gesture.pending.take() {
            gesture.points.extend([x, y]);
            self.send_ink(Ink::Line { g, x, y });
        }
        self.send_ink(Ink::Up { g });
    }

    fn send_ink(&mut self, ink: Ink) {
        if let (Some(conn), Some(share)) = (self.conn, &self.share) {
            self.outgoing.push((conn, protocol::ink(share.generation, ink)));
        }
    }

    // Time.

    /// When `tick` next has something to do, if ever.
    pub fn next_wake(&self, now: f64) -> Option<f64> {
        let mut due = self.board.next_change(now);
        let mut at = |t: f64| due = Some(due.map_or(t, |d: f64| d.min(t)));
        match &self.pen {
            Pen::Asking { since } => at(since + ASK_MS),
            Pen::On { gesture: Some(g) } if g.pending.is_some() => at(g.sent_at + LINE_EVERY_MS),
            _ => {}
        }
        due
    }

    /// Lets time pass: pointers idle out, pings end, a held point goes out, asking gives up. Returns
    /// true when the picture changed.
    pub fn tick(&mut self, now: f64) -> bool {
        self.flush(now);
        let asking = matches!(self.pen, Pen::Asking { .. });
        self.settle(now);
        let gave_up = asking && !matches!(self.pen, Pen::Asking { .. });
        self.board.prune(now) | gave_up
    }

    // Painting.

    /// The board to paint, without the sharer's own pointer (the real cursor is there) and without
    /// the tab's copy of the stroke Glass paints itself.
    pub fn visible(&self, now: f64) -> Vec<VisibleMarks<'_>> {
        let me = self.share.as_ref().map(|s| s.me.as_str());
        self.board.visible(now, me, self.copy())
    }

    /// The stroke Glass paints itself, in the sharer's colour, on top of the board.
    pub fn provisional(&self) -> Option<(Vec<f32>, Color)> {
        let Pen::On { gesture: Some(g) } = &self.pen else { return None };
        let mut points = g.points.clone();
        points.extend(g.pending.iter().flat_map(|&(x, y)| [x, y]));
        Some((points, self.share.as_ref()?.color))
    }

    pub fn target<'a>(&self, outputs: &'a [Output]) -> Target<'a> {
        let Some(share) = &self.share else { return Target::Nowhere };
        match monitor::pick(outputs, share.width, share.height, self.wanted.as_deref()) {
            Pick::Output(o) => Target::On(o),
            Pick::NoMatch => Target::Unplaced("no-match"),
            Pick::Ambiguous => Target::Unplaced("ambiguous"),
        }
    }

    /// The status to send now for the current share, if it hasn't gone out yet: once the share is
    /// synced, and for a placed share once its overlay is configured. `drawing_on` is the output whose
    /// overlay is configured, if any.
    pub fn status(&mut self, outputs: &[Output], drawing_on: Option<&str>) -> Option<(u64, String)> {
        let (conn, share) = (self.conn?, self.share.as_ref().filter(|_| self.synced)?);
        let text = match self.target(outputs) {
            Target::On(o) if drawing_on == Some(o.name.as_str()) => protocol::status(share.generation, Ok(&o.name)),
            // Not configured yet: say nothing until it is.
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
        Inbound::Mark { generation, author: author.into(), name: author.into(), color: [1, 2, 3], mark }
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
            click(app, Button::Start, 0.0);
        }
        assert!(matches!(app.pen, Pen::On { .. }));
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
        click(&mut app, Button::Start, 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        assert_eq!(app.input(), Input::All);
        assert_eq!(sent(&mut app), [r#"{"gen":1,"on":true,"t":"pen"}"#]);
        click(&mut app, Button::Done, 0.0);
        assert_eq!(app.pen, Pen::Off);
        assert_eq!(sent(&mut app), [r#"{"gen":1,"on":false,"t":"pen"}"#]);
        // Same connection, even a later generation: straight on.
        app.handle(msg(1, share(2)), 0.0);
        app.handle(msg(1, Inbound::Synced { generation: 2 }), 0.0);
        app.handle(msg(1, Inbound::Pen { generation: 2, on: true }), 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        // A replacing tab has to be allowed again.
        app.handle(Event::Connected(2), 0.0);
        app.handle(msg(2, share(1)), 0.0);
        app.handle(msg(2, Inbound::Synced { generation: 1 }), 0.0);
        app.handle(msg(2, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert!(matches!(app.pen, Pen::Asking { .. }));
    }

    #[test]
    fn asking_gives_up_by_itself() {
        let mut app = ready();
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 100.0);
        assert_eq!(app.next_wake(100.0), Some(100.0 + ASK_MS));
        assert!(!app.tick(100.0 + ASK_MS - 1.0));
        assert!(app.tick(100.0 + ASK_MS));
        assert_eq!(app.pen, Pen::Off);
        assert!(sent(&mut app).is_empty(), "the pen never went on");
    }

    #[test]
    fn toggle_and_escape() {
        let mut app = App::new(None);
        app.set_seat(true, true, 0.0);
        assert!(app.toggle(0.0).starts_with("nothing to draw on"));
        let mut app = ready();
        assert_eq!(app.toggle(0.0), "pen on");
        assert_eq!(app.pen, Pen::On { gesture: None }, "the sharer's own key needs no asking");
        assert_eq!(app.toggle(0.0), "pen off");
        assert_eq!(app.pen, Pen::Off);
        // Toggle answers an open question too.
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        app.toggle(0.0);
        assert_eq!(app.pen, Pen::On { gesture: None });
        app.escape(0.0);
        assert_eq!(app.pen, Pen::Off);
        // The tab can put it away too.
        app.toggle(0.0);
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
        click(&mut app, Button::Start, 0.0);
        assert_eq!(app.pen, Pen::Off);
        app.set_seat(true, true, 0.0);
        app.handle(msg(1, Inbound::Pen { generation: 1, on: true }), 0.0);
        assert_eq!(app.pen, Pen::On { gesture: None }, "allowed already");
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
        assert_eq!(app.next_wake(14.0), Some(12.0 + LINE_EVERY_MS));
        app.tick(20.0);
        app.pointer(p(400.0, 400.0), bar.as_ref(), SIZE, 21.0);
        app.pointer(Pointer::Release, bar.as_ref(), SIZE, 22.0);
        assert_eq!(
            sent(&mut app),
            [
                r#"{"g":1,"gen":1,"m":{"t":"down","x":0.1,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.2,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.3,"y":0.8},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.4,"y":0.8},"t":"ink"}"#,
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
    fn glass_paints_its_stroke_until_the_tab_has_handled_it_without_painting_it_twice() {
        let mut app = ready();
        pen_on(&mut app);
        drag(&mut app, &[(100.0, 100.0), (200.0, 100.0)], 0.0, 10.0);
        assert_eq!(app.provisional(), Some((vec![0.1, 0.2, 0.2, 0.2], ACCENT)));
        // The tab's copy arrives on the board; only one of the two is painted.
        let me = |m| msg(1, mark_by(1, ME, m));
        app.handle(me(Mark::Down { g: 40, x: 0.1, y: 0.2 }), 0.0);
        app.handle(me(Mark::Line { g: 40, x: 0.2, y: 0.2 }), 0.0);
        app.handle(me(Mark::Up { g: 40 }), 0.0);
        assert_eq!(app.visible(0.0)[0].strokes.len(), 0);
        // inkEnd for another gesture changes nothing; for this one, the board's copy takes over.
        assert!(!app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 9 }), 0.0));
        app.handle(msg(1, Inbound::InkEnd { generation: 1, g: 1 }), 0.0);
        assert_eq!(app.provisional(), None);
        assert_eq!(app.visible(0.0)[0].strokes.len(), 1);
        // A refused stroke just goes.
        drag(&mut app, &[(100.0, 100.0), (200.0, 100.0)], 50.0, 10.0);
        app.handle(msg(1, Inbound::InkRejected { generation: 1, g: 2 }), 0.0);
        assert_eq!(app.provisional(), None);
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
            app.handle(msg(1, mark_by(1, ME, Mark::Down { g: 7, x: 0.1, y: 0.2 })), 0.0);
            app.handle(msg(1, mark_by(1, ME, Mark::Undo)), 0.0);
        };
        for erase in [wipe as fn(&mut App), clear_mine, undo_it] {
            let mut app = ready();
            pen_on(&mut app);
            let bar = bar(&app);
            app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 0.0);
            sent(&mut app);
            erase(&mut app);
            assert_eq!(app.provisional(), None);
            assert_eq!(sent(&mut app), [r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#]);
            app.pointer(Pointer::Motion { x: 300.0, y: 100.0 }, bar.as_ref(), SIZE, 20.0);
            app.pointer(Pointer::Release, bar.as_ref(), SIZE, 30.0);
            assert!(sent(&mut app).is_empty());
            assert_eq!(app.provisional(), None);
        }
        // Someone else's clear, or my undo of an older stroke, leaves it alone.
        let mut app = ready();
        app.handle(msg(1, mark_by(1, ME, Mark::Down { g: 3, x: 0.5, y: 0.5 })), 0.0);
        pen_on(&mut app);
        let bar = bar(&app);
        app.pointer(Pointer::Press { x: 100.0, y: 100.0 }, bar.as_ref(), SIZE, 0.0);
        app.handle(msg(1, mark(1, Mark::Clear)), 0.0);
        app.handle(msg(1, mark_by(1, ME, Mark::Undo)), 0.0);
        assert!(app.provisional().is_some());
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
            [
                r#"{"g":1,"gen":1,"m":{"t":"line","x":0.3,"y":0.2},"t":"ink"}"#,
                r#"{"g":1,"gen":1,"m":{"t":"up"},"t":"ink"}"#,
                r#"{"gen":1,"on":false,"t":"pen"}"#,
            ]
        );
        assert_eq!(app.provisional(), None);
        // Leaving the surface mid-drag ends the stroke too.
        app.toggle(3.0);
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
