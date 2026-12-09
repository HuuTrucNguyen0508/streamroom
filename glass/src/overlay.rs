//! The Windows overlay's decisions that don't call Windows, so every system's tests cover them: what
//! its two windows take for each `Input`, where the consent bar sits, how pointer positions become the
//! overlay's logical pixels, frame pacing, the cursor, pixel format and monitor names.

use crate::app::Input;
use crate::toolbar::{Rect, Toolbar, View};

/// At most one frame this often.
pub const FRAME_MS: f64 = 16.0;
/// How far the toolbar's shadow reaches past its pill, in logical pixels.
const SHADOW: f32 = 6.0;
/// After the overlay's windows fail, the first wait before they are made again; each failure in a
/// row doubles it, up to RETRY_MAX_MS.
const RETRY_MS: f64 = 1_000.0;
const RETRY_MAX_MS: f64 = 30_000.0;

/// What the overlay's windows take from the mouse.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Capture {
    /// The ink window lets every click through and the bar window is hidden.
    #[default]
    None,
    /// Only the bar window, showing "Start drawing" in this frame, takes clicks.
    Bar(BarFrame),
    /// The ink window takes every click: no WS_EX_TRANSPARENT, and no pixel fully transparent.
    All,
}

impl Capture {
    /// `bar` is the toolbar laid out on the overlay, `scale` its device pixels per logical pixel.
    /// Keyboard mode has no toolbar: it lasts only while Esc is being registered.
    pub fn wanted(input: Input, bar: Option<&Toolbar>, scale: f32) -> Self {
        match input {
            Input::None | Input::Keyboard => Capture::None,
            Input::Toolbar => bar.map_or(Capture::None, |b| Capture::Bar(BarFrame::around(b.pill, scale))),
            Input::All => Capture::All,
        }
    }

    /// What may stay applied until the pixels for `wanted` are up: narrowing happens at once, widening
    /// only with the frame that shows what takes the clicks.
    pub fn before_frame(self, wanted: Self) -> Self {
        if self == wanted { self } else { Capture::None }
    }
}

/// Esc is a global hotkey while the pen is on or waiting to go on.
pub fn wants_escape(input: Input) -> bool {
    matches!(input, Input::Keyboard | Input::All)
}

/// The bar window's place on the monitor, in device pixels from the monitor's top-left corner: the
/// toolbar's pill and its shadow, rounded out to whole pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BarFrame {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl BarFrame {
    pub fn around(pill: Rect, scale: f32) -> Self {
        let left = ((pill.x - SHADOW) * scale).floor();
        let top = ((pill.y - SHADOW) * scale).floor();
        let right = ((pill.x + pill.w + SHADOW) * scale).ceil();
        let bottom = ((pill.y + pill.h + SHADOW) * scale).ceil();
        BarFrame { x: left as i32, y: top as i32, w: (right - left) as u32, h: (bottom - top) as u32 }
    }

    /// A position in the bar window, in the overlay's logical pixels.
    pub fn to_overlay(self, x: i32, y: i32, scale: f32) -> (f32, f32) {
        logical(self.x + x, self.y + y, scale)
    }

    /// `bar`, moved so it paints into the bar window's own pixels.
    pub fn local(self, bar: &Toolbar, scale: f32) -> Toolbar {
        let (dx, dy) = (self.x as f32 / scale, self.y as f32 / scale);
        let shift = |r: Rect| Rect { x: r.x - dx, y: r.y - dy, ..r };
        Toolbar {
            kind: bar.kind,
            pill: shift(bar.pill),
            buttons: bar.buttons.iter().map(|&(b, r)| (b, shift(r))).collect(),
            separator: bar.separator.map(|s| s - dx),
        }
    }
}

/// A position in device pixels from the monitor's corner, in the overlay's logical pixels.
pub fn logical(x: i32, y: i32, scale: f32) -> (f32, f32) {
    (x as f32 / scale, y as f32 / scale)
}

/// When to wake for the next frame or `next_wake`, whichever is first. `last_paint` is when the
/// last frame went up, `repaint` whether another is wanted.
pub fn wake(next_wake: Option<f64>, repaint: bool, last_paint: Option<f64>) -> Option<f64> {
    let frame = repaint.then(|| frame_due(last_paint));
    match (next_wake, frame) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// When the next frame may go up.
pub fn frame_due(last_paint: Option<f64>) -> f64 {
    last_paint.map_or(f64::MIN, |t| t + FRAME_MS)
}

/// How long to wait before making the overlay again after `failures` failures in a row.
pub fn retry_after(failures: u32) -> f64 {
    (RETRY_MS * 2f64.powi(failures.saturating_sub(1).min(16) as i32)).min(RETRY_MAX_MS)
}

/// When to wake for something due at `due`: a deadline already past still gets a timer, the
/// shortest one, so nothing that's due is left waiting for an unrelated event.
pub fn timer_due(due: Option<f64>, now: f64) -> Option<f64> {
    due.map(|t| t.max(now + 1.0))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cursor {
    Arrow,
    Hand,
    Cross,
}

/// A crosshair to draw with, a hand over the buttons that do something.
pub fn cursor(capture: Capture, bar: Option<(&Toolbar, View)>, x: f32, y: f32) -> Cursor {
    match (capture, bar) {
        (_, Some((b, view))) if b.hit(x, y).is_some_and(|button| view.enabled(button)) => Cursor::Hand,
        (Capture::All, Some((b, _))) if !b.contains(x, y) => Cursor::Cross,
        (Capture::All, None) => Cursor::Cross,
        _ => Cursor::Arrow,
    }
}

/// tiny-skia's premultiplied RGBA into the premultiplied BGRA a layered window takes. No pixel's
/// alpha ends up below `floor`: at 1, the window catches clicks everywhere and shows nothing more.
pub fn to_bgra(src: &[u8], dst: &mut [u8], floor: u8) {
    for (d, s) in dst.as_chunks_mut::<4>().0.iter_mut().zip(src.as_chunks::<4>().0) {
        *d = [s[2], s[1], s[0], s[3].max(floor)];
    }
}

/// `\\.\DISPLAY1` (a monitor's GDI device name) and `display1` (from `--output`) are both DISPLAY1.
pub fn monitor_name(device: &str) -> String {
    device.trim().trim_start_matches(r"\\.\").to_ascii_uppercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::toolbar::{Button, Kind};

    fn by_chars(s: &str) -> Option<f32> {
        Some(s.chars().count() as f32 * 7.0)
    }

    #[test]
    fn each_input_has_one_capture_and_keyboard_waits_without_a_bar() {
        let bar = Toolbar::layout(Kind::Ask, 1000.0, &by_chars);
        let frame = BarFrame::around(bar.pill, 1.0);
        assert_eq!(Capture::wanted(Input::None, Some(&bar), 1.0), Capture::None);
        assert_eq!(Capture::wanted(Input::Toolbar, Some(&bar), 1.0), Capture::Bar(frame));
        assert_eq!(Capture::wanted(Input::Toolbar, None, 1.0), Capture::None);
        assert_eq!(Capture::wanted(Input::Keyboard, Some(&bar), 1.0), Capture::None);
        assert_eq!(Capture::wanted(Input::All, None, 1.0), Capture::All);
        assert!(!wants_escape(Input::None) && !wants_escape(Input::Toolbar));
        assert!(wants_escape(Input::Keyboard) && wants_escape(Input::All));
    }

    #[test]
    fn clicks_widen_only_with_their_frame_and_narrow_at_once() {
        let bar = Toolbar::layout(Kind::Ask, 1000.0, &by_chars);
        let asking = Capture::Bar(BarFrame::around(bar.pill, 1.0));
        let moved = Capture::Bar(BarFrame::around(bar.pill, 2.0));
        let off = Capture::None;
        let drawing = Capture::All;
        assert_eq!(off.before_frame(asking), off);
        assert_eq!(off.before_frame(drawing), off);
        assert_eq!(asking.before_frame(asking), asking);
        assert_eq!(asking.before_frame(moved), off);
        assert_eq!(asking.before_frame(drawing), off);
        assert_eq!(drawing.before_frame(drawing), drawing);
        assert_eq!(drawing.before_frame(off), off);
        assert_eq!(drawing.before_frame(asking), off);
    }

    #[test]
    fn the_bar_window_holds_the_pill_and_its_shadow_at_any_scale() {
        let pill = Rect { x: 400.5, y: 14.0, w: 120.0, h: 44.0 };
        let one = BarFrame::around(pill, 1.0);
        assert_eq!(one, BarFrame { x: 394, y: 8, w: 133, h: 56 });
        let big = BarFrame::around(pill, 1.5);
        assert!(big.x as f32 <= (pill.x - SHADOW) * 1.5);
        assert!((big.x + big.w as i32) as f32 >= (pill.x + pill.w + SHADOW) * 1.5);
        // A click on the bar window's pixel lands where the same pixel is on the overlay.
        assert_eq!(big.to_overlay(0, 0, 1.5), logical(big.x, big.y, 1.5));
        assert_eq!(logical(300, 150, 1.5), (200.0, 100.0));
    }

    #[test]
    fn the_local_toolbar_hit_tests_like_the_overlays() {
        let bar = Toolbar::layout(Kind::Pen, 1280.0, &by_chars);
        for scale in [1.0, 1.25, 2.0] {
            let frame = BarFrame::around(bar.pill, scale);
            let local = frame.local(&bar, scale);
            for &(button, r) in &bar.buttons {
                // The middle of the button, as a device pixel inside the bar window.
                let (px, py) = ((r.x + r.w / 2.0) * scale - frame.x as f32, (r.y + r.h / 2.0) * scale - frame.y as f32);
                assert_eq!(local.hit(px / scale, py / scale), Some(button));
                let (ox, oy) = frame.to_overlay(px as i32, py as i32, scale);
                assert_eq!(bar.hit(ox, oy), Some(button));
            }
            assert!(local.pill.x >= 0.0 && local.pill.y >= 0.0);
            assert!((local.pill.x + local.pill.w) * scale <= frame.w as f32);
            assert_eq!(local.separator.map(|s| s + frame.x as f32 / scale), bar.separator);
        }
    }

    #[test]
    fn frames_are_paced_and_the_earliest_wake_wins() {
        assert_eq!(frame_due(None), f64::MIN);
        assert_eq!(frame_due(Some(100.0)), 100.0 + FRAME_MS);
        assert_eq!(wake(None, false, Some(100.0)), None);
        assert_eq!(wake(Some(500.0), false, Some(100.0)), Some(500.0));
        assert_eq!(wake(Some(500.0), true, Some(100.0)), Some(116.0));
        assert_eq!(wake(Some(105.0), true, Some(100.0)), Some(105.0));
        assert_eq!(wake(None, true, Some(100.0)), Some(116.0));
    }

    #[test]
    fn failed_windows_are_made_again_ever_more_slowly_and_due_work_is_never_dropped() {
        assert_eq!(retry_after(1), 1_000.0);
        assert_eq!(retry_after(2), 2_000.0);
        assert_eq!(retry_after(5), 16_000.0);
        assert_eq!(retry_after(6), RETRY_MAX_MS);
        assert_eq!(retry_after(u32::MAX), RETRY_MAX_MS);
        assert_eq!(timer_due(None, 50.0), None);
        assert_eq!(timer_due(Some(80.0), 50.0), Some(80.0));
        assert_eq!(timer_due(Some(10.0), 50.0), Some(51.0), "past due still wakes");
    }

    #[test]
    fn the_cursor_draws_off_the_bar_and_points_at_live_buttons() {
        let bar = Toolbar::layout(Kind::Pen, 800.0, &|_| None);
        let mut view = View { kind: Kind::Pen, accent: [255; 3], hover: None, pressed: None, mine: false, any: false };
        let at = |button, view, capture| {
            let (_, r) = bar.buttons.iter().find(|(b, _)| *b == button).unwrap();
            cursor(capture, Some((&bar, view)), r.x + 1.0, r.y + 1.0)
        };
        assert_eq!(at(Button::Done, view, Capture::All), Cursor::Hand);
        assert_eq!(at(Button::Undo, view, Capture::All), Cursor::Arrow);
        view.mine = true;
        assert_eq!(at(Button::Undo, view, Capture::All), Cursor::Hand);
        assert_eq!(cursor(Capture::All, Some((&bar, view)), 50.0, 300.0), Cursor::Cross);
        assert_eq!(cursor(Capture::All, None, 50.0, 300.0), Cursor::Cross);
        let ask = Toolbar::layout(Kind::Ask, 800.0, &|_| None);
        let asking = View { kind: Kind::Ask, ..view };
        let start = ask.buttons[0].1;
        let frame = Capture::Bar(BarFrame::around(ask.pill, 1.0));
        assert_eq!(cursor(frame, Some((&ask, asking)), start.x + 1.0, start.y + 1.0), Cursor::Hand);
        assert_eq!(cursor(frame, Some((&ask, asking)), ask.pill.x + 2.0, ask.pill.y + 20.0), Cursor::Arrow);
    }

    #[test]
    fn pixels_swap_red_and_blue_and_floor_the_alpha() {
        let src = [10, 20, 30, 40, 0, 0, 0, 0, 200, 100, 50, 255];
        let mut dst = [9; 12];
        to_bgra(&src, &mut dst, 0);
        assert_eq!(dst, [30, 20, 10, 40, 0, 0, 0, 0, 50, 100, 200, 255]);
        to_bgra(&src, &mut dst, 1);
        assert_eq!(dst, [30, 20, 10, 40, 0, 0, 0, 1, 50, 100, 200, 255]);
    }

    #[test]
    fn monitors_are_named_like_display_settings_names_them() {
        assert_eq!(monitor_name(r"\\.\DISPLAY1"), "DISPLAY1");
        assert_eq!(monitor_name("display2"), "DISPLAY2");
        assert_eq!(monitor_name(r" \\.\display10 "), "DISPLAY10");
    }
}
