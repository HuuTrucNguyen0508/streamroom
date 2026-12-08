//! The sharer's board as their Streamroom tab sequences it: ink that stays until its author undoes or
//! clears it (or the sharer wipes it all), plus everyone's live pointers and pings, which fade on the
//! browser's timings (src/web/rtc/draw.ts).

pub const POINTER_IDLE_MS: f64 = 5000.0;
/// A ping pulses this long, fading over its last PING_FADE_MS.
pub const PING_MS: f64 = 3000.0;
pub const PING_FADE_MS: f64 = 600.0;
pub const MAX_PINGS: usize = 3;
/// Twice the tab's own limits (4000 points per stroke, 50,000 on a share), so ink the tab took always
/// fits here; only a broken tab reaches them.
pub const MAX_STROKE_POINTS: usize = 8000;
pub const MAX_BOARD_POINTS: usize = 100_000;
/// Authors with live pointers or pings. Retained ink has its own point budget.
pub const MAX_AUTHORS: usize = 64;

// The tab's admission limits (src/web/rtc/ink.ts), used when predicting our own ink.
pub const OWNER_STROKE_POINTS: usize = 4_000;
pub const OWNER_AUTHOR_POINTS: usize = 10_000;
pub const OWNER_BOARD_POINTS: usize = 50_000;
const OWNER_AUTHOR_STROKES: usize = 200;

/// One board change, as the tab's `mark.m` without its share. Coordinates are 0–1; `g` is the
/// author's gesture number on this share.
#[derive(Clone, Debug, PartialEq)]
pub enum Mark {
    Move {
        x: f32,
        y: f32,
    },
    Leave,
    Ping {
        x: f32,
        y: f32,
    },
    Down {
        g: u64,
        x: f32,
        y: f32,
    },
    Line {
        g: u64,
        x: f32,
        y: f32,
    },
    Up {
        g: u64,
    },
    Undo,
    Clear,
    /// Snapshot points: `new` starts stroke `g`, otherwise they continue it.
    Pts {
        g: u64,
        new: bool,
        points: Vec<f32>,
    },
}

struct Stroke {
    /// Board-wide creation order, so a stroke can be named across undo and clear.
    serial: u64,
    g: u64,
    /// Flat x, y pairs.
    points: Vec<f32>,
    open: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Pointer {
    x: f32,
    y: f32,
    at: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Ping {
    x: f32,
    y: f32,
    at: f64,
}

struct Author {
    id: String,
    name: String,
    color: [u8; 3],
    pointer: Option<Pointer>,
    pings: Vec<Ping>,
    strokes: Vec<Stroke>,
}

impl Author {
    fn open(&mut self) -> Option<&mut Stroke> {
        self.strokes.last_mut().filter(|s| s.open)
    }

    fn has_live_marks(&self, now: f64) -> bool {
        self.pointer.is_some_and(|p| now - p.at < POINTER_IDLE_MS) || self.pings.iter().any(|p| now - p.at < PING_MS)
    }
}

pub struct VisiblePing {
    pub x: f32,
    pub y: f32,
    /// How long ago it arrived, in ms.
    pub age: f64,
}

pub struct VisibleStroke<'a> {
    pub serial: u64,
    pub open: bool,
    pub points: &'a [f32],
}

pub struct VisibleMarks<'a> {
    pub name: &'a str,
    pub color: [u8; 3],
    pub pointer: Option<(f32, f32)>,
    pub strokes: Vec<VisibleStroke<'a>>,
    pub pings: Vec<VisiblePing>,
}

#[derive(Default)]
pub struct Board {
    /// In the order authors first appeared, for stable pointer and ping layering.
    authors: Vec<Author>,
    points: usize,
    next_serial: u64,
}

impl Board {
    /// Applies one mark from `author`. Returns whether anything changed.
    pub fn apply(&mut self, author: &str, name: &str, color: [u8; 3], mark: Mark, now: f64) -> bool {
        let room = MAX_BOARD_POINTS - self.points;
        let existing = self.authors.iter().position(|a| a.id == author);
        let starts_ink = room > 0
            && match &mark {
                Mark::Down { .. } => true,
                Mark::Pts { new: true, points, .. } => !points.is_empty(),
                _ => false,
            };
        let tracks_marks = (matches!(mark, Mark::Move { .. } | Mark::Ping { .. } | Mark::Down { .. })
            || matches!(mark, Mark::Line { .. }) && existing.is_some())
            && (existing.is_some_and(|i| self.authors[i].has_live_marks(now))
                || self.authors.iter().filter(|a| a.has_live_marks(now)).take(MAX_AUTHORS).count() < MAX_AUTHORS);
        if !tracks_marks && matches!(mark, Mark::Move { .. } | Mark::Ping { .. }) {
            return false;
        }
        let i = match existing {
            Some(i) => i,
            None if starts_ink || tracks_marks => {
                self.authors.push(Author {
                    id: author.to_owned(),
                    name: String::new(),
                    color,
                    pointer: None,
                    pings: Vec::new(),
                    strokes: Vec::new(),
                });
                self.authors.len() - 1
            }
            None => return false,
        };
        let a = &mut self.authors[i];
        if a.name != name {
            a.name = name.to_owned();
        }
        a.color = color;
        let added = match mark {
            Mark::Move { x, y } => {
                a.pointer = Some(Pointer { x, y, at: now });
                0
            }
            Mark::Leave => {
                a.pointer = None;
                0
            }
            Mark::Ping { x, y } => {
                a.pings.push(Ping { x, y, at: now });
                if a.pings.len() > MAX_PINGS {
                    a.pings.remove(0);
                }
                0
            }
            Mark::Down { g, x, y } => {
                if tracks_marks {
                    a.pointer = Some(Pointer { x, y, at: now });
                }
                if room == 0 {
                    return tracks_marks;
                }
                start(a, &mut self.next_serial, g, vec![x, y]);
                1
            }
            Mark::Line { g, x, y } => {
                if tracks_marks {
                    a.pointer = Some(Pointer { x, y, at: now });
                }
                match a.open().filter(|s| s.g == g && s.points.len() < MAX_STROKE_POINTS * 2 && room > 0) {
                    Some(s) => {
                        s.points.extend([x, y]);
                        1
                    }
                    None => return tracks_marks,
                }
            }
            Mark::Up { g } => match a.open().filter(|s| s.g == g) {
                Some(s) => {
                    s.open = false;
                    0
                }
                None => return false,
            },
            Mark::Undo => match a.strokes.pop() {
                Some(s) => {
                    self.points -= s.points.len() / 2;
                    0
                }
                None => return false,
            },
            Mark::Clear => {
                if a.strokes.is_empty() {
                    return false;
                }
                self.points -= a.strokes.drain(..).map(|s| s.points.len() / 2).sum::<usize>();
                0
            }
            Mark::Pts { g, new, mut points } => {
                if new {
                    let keep = (room * 2).min(MAX_STROKE_POINTS * 2).min(points.len());
                    if keep == 0 {
                        return false;
                    }
                    points.truncate(keep);
                    let n = points.len() / 2;
                    start(a, &mut self.next_serial, g, points);
                    n
                } else {
                    let Some(s) = a.open().filter(|s| s.g == g) else { return false };
                    let keep = (room * 2).min(MAX_STROKE_POINTS * 2 - s.points.len()).min(points.len());
                    s.points.extend_from_slice(&points[..keep]);
                    keep / 2
                }
            }
        };
        self.points += added;
        true
    }

    /// The sharer cleared everyone's ink. Pointers and pings stay.
    pub fn wipe(&mut self) -> bool {
        let had = self.points > 0 || self.authors.iter().any(|a| !a.strokes.is_empty());
        for a in &mut self.authors {
            a.strokes.clear();
        }
        self.points = 0;
        had
    }

    /// `author` left: its pointer and pings go, its ink stays.
    pub fn forget(&mut self, author: &str) -> bool {
        let Some(a) = self.authors.iter_mut().find(|a| a.id == author) else { return false };
        let had = a.pointer.is_some() || !a.pings.is_empty();
        a.pointer = None;
        a.pings.clear();
        had
    }

    pub fn clear(&mut self) {
        self.authors.clear();
        self.points = 0;
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.authors.is_empty()
    }

    pub fn has_ink(&self, author: &str) -> bool {
        self.authors.iter().any(|a| a.id == author && !a.strokes.is_empty())
    }

    pub fn has_any_ink(&self) -> bool {
        self.authors.iter().any(|a| !a.strokes.is_empty())
    }

    pub fn stroke_serial(&self, author: &str, g: u64) -> Option<u64> {
        self.authors.iter().find(|a| a.id == author)?.strokes.iter().rev().find(|s| s.g == g).map(|s| s.serial)
    }

    pub fn stroke_points(&self, author: &str, g: u64) -> Option<(&[f32], bool)> {
        let stroke = self.authors.iter().find(|a| a.id == author)?.strokes.iter().rev().find(|s| s.g == g)?;
        Some((&stroke.points, stroke.open))
    }

    /// Maximum total length the local stroke could have at the tab, including any echoed points.
    pub fn local_stroke_limit(&self, author: &str, echo: Option<u64>) -> usize {
        let strokes = self.authors.iter().find(|a| a.id == author).map_or(&[][..], |a| &a.strokes);
        let mut existing_strokes = 0;
        let mut existing_points = 0;
        let mut echoed_points = 0;
        for stroke in strokes {
            if Some(stroke.g) == echo {
                echoed_points = stroke.points.len() / 2;
            } else {
                existing_strokes += 1;
                existing_points += stroke.points.len() / 2;
            }
        }
        if existing_strokes >= OWNER_AUTHOR_STROKES {
            return 0;
        }
        OWNER_STROKE_POINTS
            .min(OWNER_AUTHOR_POINTS.saturating_sub(existing_points))
            .min(OWNER_BOARD_POINTS.saturating_sub(self.points - echoed_points))
    }

    /// The stroke `author`'s next undo would take.
    pub fn last_stroke(&self, author: &str) -> Option<u64> {
        self.authors.iter().find(|a| a.id == author)?.strokes.last().map(|s| s.serial)
    }

    /// Drops pointers that idled out, pings that ended, and authors with nothing left. Says whether
    /// anything went, so the picture without it gets painted.
    pub fn prune(&mut self, now: f64) -> bool {
        let mut dropped = false;
        self.authors.retain_mut(|a| {
            if a.pointer.is_some_and(|p| now - p.at >= POINTER_IDLE_MS) {
                a.pointer = None;
                dropped = true;
            }
            let before = a.pings.len();
            a.pings.retain(|p| now - p.at < PING_MS);
            dropped |= a.pings.len() != before;
            a.pointer.is_some() || !a.pings.is_empty() || !a.strokes.is_empty()
        });
        dropped
    }

    pub fn animating(&self) -> bool {
        self.authors.iter().any(|a| !a.pings.is_empty())
    }

    /// The next expiry even when the compositor stops delivering animation frames.
    pub fn next_expiry(&self) -> Option<f64> {
        self.authors
            .iter()
            .flat_map(|a| {
                a.pointer.iter().map(|p| p.at + POINTER_IDLE_MS).chain(a.pings.iter().map(|p| p.at + PING_MS))
            })
            .min_by(f64::total_cmp)
    }

    /// What to paint at `now`. `hide_pointer_of` is the sharer, whose real cursor is already on screen;
    /// `hide_stroke` is a stroke Glass is painting itself for now.
    #[cfg(test)]
    pub fn visible(&self, now: f64, hide_pointer_of: Option<&str>, hide_stroke: Option<u64>) -> Vec<VisibleMarks<'_>> {
        self.visible_except(now, hide_pointer_of, hide_stroke.as_slice())
    }

    pub fn visible_except(
        &self,
        now: f64,
        hide_pointer_of: Option<&str>,
        hide_strokes: &[u64],
    ) -> Vec<VisibleMarks<'_>> {
        self.authors
            .iter()
            .map(|a| VisibleMarks {
                name: &a.name,
                color: a.color,
                pointer: a
                    .pointer
                    .filter(|p| hide_pointer_of != Some(a.id.as_str()) && now - p.at < POINTER_IDLE_MS)
                    .map(|p| (p.x, p.y)),
                strokes: a
                    .strokes
                    .iter()
                    .filter(|s| !hide_strokes.contains(&s.serial))
                    .map(|s| VisibleStroke { serial: s.serial, open: s.open, points: &s.points })
                    .collect(),
                pings: a
                    .pings
                    .iter()
                    .filter(|p| now - p.at < PING_MS)
                    .map(|p| VisiblePing { x: p.x, y: p.y, age: (now - p.at).max(0.0) })
                    .collect(),
            })
            .collect()
    }
}

/// Starts stroke `g`, ending any open one first.
fn start(a: &mut Author, next_serial: &mut u64, g: u64, points: Vec<f32>) {
    if let Some(open) = a.open() {
        open.open = false;
    }
    a.strokes.push(Stroke { serial: *next_serial, g, points, open: true });
    *next_serial += 1;
}

#[cfg(test)]
mod tests {
    use super::*;

    const C: [u8; 3] = [255, 0, 0];

    fn draw(board: &mut Board, author: &str, marks: &[Mark], now: f64) {
        for m in marks {
            board.apply(author, author, C, m.clone(), now);
        }
    }

    fn strokes(b: &Board, author: &str) -> Vec<Vec<f32>> {
        b.visible(0.0, None, None)
            .into_iter()
            .find(|m| m.name == author)
            .map(|m| m.strokes.iter().map(|s| s.points.to_vec()).collect())
            .unwrap_or_default()
    }

    fn stroke(g: u64, from: (f32, f32), to: (f32, f32)) -> [Mark; 3] {
        [Mark::Down { g, x: from.0, y: from.1 }, Mark::Line { g, x: to.0, y: to.1 }, Mark::Up { g }]
    }

    #[test]
    fn ink_stays() {
        let mut b = Board::default();
        draw(&mut b, "a", &stroke(1, (0.1, 0.1), (0.2, 0.2)), 0.0);
        let later = 3_600_000.0;
        assert!(b.prune(later), "the pointer idles out");
        assert_eq!(b.next_expiry(), None);
        assert_eq!(strokes(&b, "a"), vec![vec![0.1, 0.1, 0.2, 0.2]]);
        assert_eq!(b.visible(later, None, None)[0].pointer, None);
    }

    #[test]
    fn points_only_join_the_authors_open_stroke_with_the_same_gesture() {
        let mut b = Board::default();
        // No orphan starts: a line or up without its down does nothing.
        draw(&mut b, "a", &[Mark::Line { g: 1, x: 0.3, y: 0.4 }, Mark::Up { g: 1 }], 0.0);
        assert!(strokes(&b, "a").is_empty());
        draw(&mut b, "a", &[Mark::Down { g: 2, x: 0.1, y: 0.1 }, Mark::Line { g: 3, x: 0.9, y: 0.9 }], 0.0);
        draw(&mut b, "b", &[Mark::Line { g: 2, x: 0.8, y: 0.8 }], 0.0);
        draw(
            &mut b,
            "a",
            &[Mark::Line { g: 2, x: 0.2, y: 0.2 }, Mark::Up { g: 2 }, Mark::Line { g: 2, x: 0.5, y: 0.5 }],
            0.0,
        );
        assert_eq!(strokes(&b, "a"), vec![vec![0.1, 0.1, 0.2, 0.2]]);
        // A new down ends an open stroke.
        draw(
            &mut b,
            "a",
            &[
                Mark::Down { g: 4, x: 0.0, y: 0.0 },
                Mark::Down { g: 5, x: 1.0, y: 1.0 },
                Mark::Line { g: 4, x: 0.5, y: 0.5 },
            ],
            0.0,
        );
        assert_eq!(strokes(&b, "a").len(), 3);
        assert_eq!(strokes(&b, "a")[1], vec![0.0, 0.0]);
    }

    #[test]
    fn undo_takes_the_authors_last_stroke_and_clear_takes_them_all() {
        let mut b = Board::default();
        draw(&mut b, "a", &stroke(1, (0.1, 0.1), (0.2, 0.2)), 0.0);
        draw(&mut b, "b", &stroke(1, (0.5, 0.5), (0.6, 0.6)), 0.0);
        draw(&mut b, "a", &[Mark::Down { g: 2, x: 0.3, y: 0.3 }], 0.0);
        assert_eq!(b.last_stroke("a"), Some(2));
        // Undo takes an open stroke too, and later points for it go nowhere.
        draw(&mut b, "a", &[Mark::Undo, Mark::Line { g: 2, x: 0.4, y: 0.4 }], 0.0);
        assert_eq!(strokes(&b, "a"), vec![vec![0.1, 0.1, 0.2, 0.2]]);
        assert!(!b.apply("c", "c", C, Mark::Undo, 0.0), "nothing to undo");
        draw(&mut b, "a", &[Mark::Clear], 0.0);
        assert!(!b.has_ink("a"));
        assert!(b.has_ink("b"), "clear is only the author's own");
        assert!(b.has_any_ink());
        assert!(b.wipe());
        assert!(!b.has_any_ink());
        assert!(!b.wipe());
    }

    #[test]
    fn a_snapshot_rebuilds_finished_and_open_strokes() {
        let mut b = Board::default();
        let pts = |g, new, p: &[f32]| Mark::Pts { g, new, points: p.to_vec() };
        draw(&mut b, "a", &[pts(1, true, &[0.1, 0.1, 0.2, 0.2]), pts(1, false, &[0.3, 0.3]), Mark::Up { g: 1 }], 0.0);
        draw(&mut b, "a", &[pts(2, true, &[0.5, 0.5]), pts(2, false, &[0.6, 0.6])], 0.0);
        // The open stroke carries on live; pts for another gesture doesn't join it.
        draw(&mut b, "a", &[pts(9, false, &[0.9, 0.9]), Mark::Line { g: 2, x: 0.7, y: 0.7 }], 0.0);
        assert_eq!(strokes(&b, "a"), vec![vec![0.1, 0.1, 0.2, 0.2, 0.3, 0.3], vec![0.5, 0.5, 0.6, 0.6, 0.7, 0.7]]);
        // Snapshot points don't make a pointer appear.
        let b2 = {
            let mut b2 = Board::default();
            draw(&mut b2, "a", &[pts(1, true, &[0.1, 0.1])], 0.0);
            b2
        };
        assert_eq!(b2.visible(0.0, None, None)[0].pointer, None);
    }

    #[test]
    fn budgets_never_drop_what_the_tab_allows_and_erasing_frees_room() {
        let mut b = Board::default();
        // The tab's own per-stroke limit, 4000 points, fits.
        draw(&mut b, "a", &[Mark::Down { g: 1, x: 0.0, y: 0.0 }], 0.0);
        for _ in 1..4000 {
            draw(&mut b, "a", &[Mark::Line { g: 1, x: 0.5, y: 0.5 }], 0.0);
        }
        assert_eq!(strokes(&b, "a")[0].len(), 8000);
        for _ in 0..MAX_STROKE_POINTS {
            draw(&mut b, "a", &[Mark::Line { g: 1, x: 0.5, y: 0.5 }], 0.0);
        }
        assert_eq!(strokes(&b, "a")[0].len(), MAX_STROKE_POINTS * 2);
        // The whole board fills up, then undo makes room again.
        b.clear();
        let chunk = vec![0.5; MAX_PTS_POINTS * 2];
        let mut g = 0;
        while b.points < MAX_BOARD_POINTS {
            g += 1;
            draw(
                &mut b,
                &format!("m{}", g % 10 + 10_000_000),
                &[Mark::Pts { g, new: true, points: chunk.clone() }],
                0.0,
            );
        }
        assert_eq!(b.points, MAX_BOARD_POINTS);
        assert!(!b.apply("late0000", "late", C, Mark::Pts { g: 1, new: true, points: vec![0.1, 0.1] }, 0.0));
        draw(&mut b, "late0000", &[Mark::Down { g: 2, x: 0.1, y: 0.1 }], 0.0);
        assert!(!b.has_ink("late0000"));
        draw(&mut b, "m10000001", &[Mark::Undo], 0.0);
        draw(&mut b, "late0000", &[Mark::Down { g: 3, x: 0.1, y: 0.1 }], 0.0);
        assert!(b.has_ink("late0000"));
    }

    use crate::protocol::MAX_PTS_POINTS;

    #[test]
    fn more_authors_than_a_room_holds_can_still_have_ink() {
        let mut b = Board::default();
        for i in 0..MAX_AUTHORS {
            assert!(b.apply(&format!("m{i:07}"), "x", C, Mark::Move { x: 0.0, y: 0.0 }, 0.0));
        }
        assert!(!b.apply("pointer1", "x", C, Mark::Move { x: 0.0, y: 0.0 }, 0.0));
        assert!(b.apply("inker001", "x", C, Mark::Down { g: 1, x: 0.0, y: 0.0 }, 0.0));
        assert!(b.has_ink("inker001"));
        assert!(!b.apply("inker001", "x", C, Mark::Ping { x: 0.0, y: 0.0 }, 0.0));
        assert_eq!(b.visible(0.0, None, None).iter().filter(|m| m.pointer.is_some()).count(), MAX_AUTHORS);
    }

    #[test]
    fn orphan_ink_operations_do_not_add_authors() {
        let mut b = Board::default();
        for i in 0..MAX_AUTHORS {
            assert!(b.apply(&i.to_string(), "member", C, Mark::Move { x: 0.0, y: 0.0 }, 0.0));
        }
        for (i, mark) in [
            Mark::Up { g: 1 },
            Mark::Undo,
            Mark::Clear,
            Mark::Line { g: 1, x: 0.1, y: 0.2 },
            Mark::Pts { g: 1, new: false, points: vec![0.1, 0.2] },
        ]
        .into_iter()
        .enumerate()
        {
            b.apply(&format!("unknown{i}"), "unknown", C, mark, 0.0);
        }
        assert_eq!(b.visible(0.0, None, None).len(), MAX_AUTHORS);
        assert!(b.visible(0.0, None, None).iter().all(|m| m.name == "member"));
    }

    #[test]
    fn only_live_marks_use_the_pointer_and_ping_budget() {
        let mut b = Board::default();
        for i in 0..MAX_AUTHORS {
            assert!(b.apply(&i.to_string(), "artist", C, Mark::Down { g: 1, x: 0.0, y: 0.0 }, 0.0));
        }
        let now = POINTER_IDLE_MS;
        assert!(b.prune(now));
        assert!(b.has_any_ink());
        assert!(b.apply("new", "new", C, Mark::Move { x: 0.1, y: 0.2 }, now));
        assert!(b.apply("new", "new", C, Mark::Ping { x: 0.3, y: 0.4 }, now));
        let visible = b.visible(now, None, None);
        let new = visible.iter().find(|m| m.name == "new").unwrap();
        assert_eq!(new.pointer, Some((0.1, 0.2)));
        assert_eq!((new.pings[0].x, new.pings[0].y), (0.3, 0.4));
        assert_eq!(visible.iter().map(|m| m.strokes.len()).sum::<usize>(), MAX_AUTHORS);
    }

    #[test]
    fn pings_pulse_then_go_and_keep_the_picture_moving_meanwhile() {
        let mut b = Board::default();
        for i in 0..5 {
            draw(&mut b, "a", &[Mark::Ping { x: i as f32 / 10.0, y: 0.5 }], i as f64);
        }
        let v = b.visible(10.0, None, None);
        assert_eq!(v[0].pings.len(), MAX_PINGS);
        assert_eq!((v[0].pings[0].x, v[0].pings[0].age), (0.2, 8.0));
        assert!(b.animating());
        assert_eq!(b.next_expiry(), Some(2.0 + PING_MS));
        assert!(!b.prune(PING_MS + 1.0));
        assert!(b.prune(PING_MS + 4.0));
        assert!(b.is_empty());
        assert_eq!(b.next_expiry(), None);
    }

    #[test]
    fn pointers_idle_out_and_forget_takes_only_pointer_and_pings() {
        let mut b = Board::default();
        draw(&mut b, "a", &[Mark::Move { x: 0.1, y: 0.1 }], 0.0);
        assert_eq!(b.next_expiry(), Some(POINTER_IDLE_MS));
        assert!(!b.prune(POINTER_IDLE_MS - 1.0));
        assert!(b.prune(POINTER_IDLE_MS));
        assert!(b.is_empty());
        draw(&mut b, "a", &stroke(1, (0.1, 0.1), (0.2, 0.2)), 0.0);
        draw(&mut b, "a", &[Mark::Ping { x: 0.5, y: 0.5 }], 0.0);
        assert!(b.forget("a"));
        let v = b.visible(0.0, None, None);
        assert!(v[0].pointer.is_none() && v[0].pings.is_empty());
        assert_eq!(v[0].strokes.len(), 1);
        // Leave is pointer-only: it doesn't end a stroke.
        draw(
            &mut b,
            "a",
            &[Mark::Down { g: 2, x: 0.0, y: 0.0 }, Mark::Leave, Mark::Line { g: 2, x: 0.1, y: 0.0 }],
            0.0,
        );
        assert_eq!(strokes(&b, "a")[1], vec![0.0, 0.0, 0.1, 0.0]);
    }

    #[test]
    fn the_sharers_pointer_and_a_stroke_glass_paints_itself_can_be_hidden() {
        let mut b = Board::default();
        draw(&mut b, "me", &stroke(1, (0.1, 0.1), (0.2, 0.2)), 0.0);
        draw(&mut b, "me", &[Mark::Down { g: 2, x: 0.5, y: 0.5 }], 0.0);
        draw(&mut b, "you", &[Mark::Move { x: 0.9, y: 0.9 }], 0.0);
        let mine = b.stroke_serial("me", 2).unwrap();
        assert_eq!(b.stroke_serial("you", 2), None);
        let v = b.visible(0.0, Some("me"), Some(mine));
        assert_eq!(v[0].pointer, None);
        assert_eq!(v[0].strokes.len(), 1);
        assert_eq!(v[1].pointer, Some((0.9, 0.9)));
    }
}
