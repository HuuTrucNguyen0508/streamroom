//! Where the pen toolbar's buttons sit: a pill at the top centre of the shared monitor, in logical
//! pixels. render.rs paints it; app.rs hit-tests it.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    /// The one button while Glass asks before the pen goes on for a tab.
    Start,
    Undo,
    ClearMine,
    ClearAll,
    Done,
}

impl Button {
    pub fn label(self) -> &'static str {
        match self {
            Button::Start => "Start drawing",
            Button::Undo => "Undo",
            Button::ClearMine => "Clear mine",
            Button::ClearAll => "Clear all",
            Button::Done => "Done",
        }
    }

    /// Filled with the sharer's colour: the way out (or in).
    pub fn lit(self) -> bool {
        matches!(self, Button::Start | Button::Done)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// "Start drawing" only.
    Ask,
    Pen,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub fn contains(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

pub const TOP: f32 = 14.0;
pub const PILL_H: f32 = 44.0;
pub const BUTTON_H: f32 = 32.0;
pub const ICON: f32 = 16.0;
pub const LABEL_PX: f32 = 13.0;
/// The lamp in the sharer's colour, left of the buttons.
pub const LAMP_W: f32 = 34.0;
const PAD: f32 = 6.0;
const GAP: f32 = 2.0;
/// Gap, hairline, gap before Done.
const SEPARATOR_W: f32 = 13.0;
const BUTTON_PAD_L: f32 = 11.0;
const BUTTON_PAD_R: f32 = 14.0;
pub const ICON_GAP: f32 = 7.0;
/// A button with no label (no system font).
const ICON_ONLY_W: f32 = 34.0;

#[derive(Clone, Debug, PartialEq)]
pub struct Toolbar {
    pub kind: Kind,
    pub pill: Rect,
    pub buttons: Vec<(Button, Rect)>,
    /// The hairline before Done, if any: its x.
    pub separator: Option<f32>,
}

impl Toolbar {
    /// Lays the toolbar out on a `width`-wide monitor. `measure` gives a label's width at LABEL_PX,
    /// or None when there's no font (icons only).
    pub fn layout(kind: Kind, width: f32, measure: &dyn Fn(&str) -> Option<f32>) -> Self {
        let buttons: &[Button] = match kind {
            Kind::Ask => &[Button::Start],
            Kind::Pen => &[Button::Undo, Button::ClearMine, Button::ClearAll, Button::Done],
        };
        let button_w = |b: Button| match measure(b.label()) {
            Some(text) => BUTTON_PAD_L + ICON + ICON_GAP + text.ceil() + BUTTON_PAD_R,
            None => ICON_ONLY_W,
        };
        let mut x = LAMP_W;
        let mut placed = Vec::new();
        let mut separator = None;
        for (i, &b) in buttons.iter().enumerate() {
            if i > 0 {
                if b == Button::Done {
                    separator = Some(x + SEPARATOR_W / 2.0);
                    x += SEPARATOR_W;
                } else {
                    x += GAP;
                }
            }
            let w = button_w(b);
            placed.push((b, Rect { x, y: TOP + (PILL_H - BUTTON_H) / 2.0, w, h: BUTTON_H }));
            x += w;
        }
        let pill_w = x + PAD;
        let left = ((width - pill_w) / 2.0).round().max(0.0);
        for (_, r) in &mut placed {
            r.x += left;
        }
        Toolbar {
            kind,
            pill: Rect { x: left, y: TOP, w: pill_w, h: PILL_H },
            buttons: placed,
            separator: separator.map(|s| s + left),
        }
    }

    pub fn hit(&self, x: f32, y: f32) -> Option<Button> {
        self.buttons.iter().find(|(_, r)| r.contains(x, y)).map(|&(b, _)| b)
    }

    pub fn contains(&self, x: f32, y: f32) -> bool {
        self.pill.contains(x, y)
    }
}

/// What the toolbar shows right now.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub kind: Kind,
    /// The sharer's ink colour.
    pub accent: [u8; 3],
    pub hover: Option<Button>,
    pub pressed: Option<Button>,
    /// The sharer has ink to undo or clear.
    pub mine: bool,
    /// Anyone has ink on the share.
    pub any: bool,
}

impl View {
    pub fn enabled(&self, b: Button) -> bool {
        match b {
            Button::Undo | Button::ClearMine => self.mine,
            Button::ClearAll => self.any,
            Button::Start | Button::Done => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn by_chars(s: &str) -> Option<f32> {
        Some(s.chars().count() as f32 * 7.0)
    }

    #[test]
    fn the_pill_sits_top_centre_with_done_last_after_a_hairline() {
        let bar = Toolbar::layout(Kind::Pen, 1000.0, &by_chars);
        assert_eq!(bar.pill.y, TOP);
        let centre = bar.pill.x + bar.pill.w / 2.0;
        assert!((centre - 500.0).abs() <= 0.5, "{centre}");
        let order: Vec<Button> = bar.buttons.iter().map(|b| b.0).collect();
        assert_eq!(order, [Button::Undo, Button::ClearMine, Button::ClearAll, Button::Done]);
        // Buttons stay inside the pill and don't overlap.
        for pair in bar.buttons.windows(2) {
            assert!(pair[0].1.x + pair[0].1.w <= pair[1].1.x);
        }
        let (clear_all, done) = (bar.buttons[2].1, bar.buttons[3].1);
        let sep = bar.separator.unwrap();
        assert!(clear_all.x + clear_all.w < sep && sep < done.x);
        assert!(done.x + done.w < bar.pill.x + bar.pill.w);
        // "Clear mine" is wider than "Undo".
        assert!(bar.buttons[1].1.w > bar.buttons[0].1.w);
    }

    #[test]
    fn hit_testing_finds_buttons_and_the_gaps_between_them_are_still_the_toolbar() {
        let bar = Toolbar::layout(Kind::Pen, 1000.0, &by_chars);
        let done = bar.buttons[3].1;
        assert_eq!(bar.hit(done.x + 1.0, done.y + 1.0), Some(Button::Done));
        let lamp = (bar.pill.x + 10.0, bar.pill.y + 20.0);
        assert_eq!(bar.hit(lamp.0, lamp.1), None);
        assert!(bar.contains(lamp.0, lamp.1));
        assert!(!bar.contains(10.0, 300.0));
    }

    #[test]
    fn without_a_font_the_buttons_are_icons_and_asking_has_one_button() {
        let bar = Toolbar::layout(Kind::Pen, 800.0, &|_| None);
        assert!(bar.buttons.iter().all(|(_, r)| r.w == ICON_ONLY_W));
        let ask = Toolbar::layout(Kind::Ask, 800.0, &by_chars);
        assert_eq!(ask.buttons.len(), 1);
        assert_eq!(ask.buttons[0].0, Button::Start);
        assert_eq!(ask.separator, None);
    }
}
