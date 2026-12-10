//! Paints the board the way src/web/ui/DrawLayer.tsx does (a dark edge under each coloured stroke,
//! pings as springing rings, pointers as arrows with a name pill), plus the pen toolbar.

use std::time::{Duration, Instant};

use ab_glyph::{Font, FontVec, PxScale, ScaleFont};
use tiny_skia::{Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap, Stroke, Transform};

use crate::board::{PING_FADE_MS, PING_MS, VisibleMarks, VisibleStroke};
use crate::toolbar::{self, Button, Toolbar, View};

const EDGE: [u8; 4] = [10, 9, 20, 140]; // rgb(10 9 20 / 0.55)
const ARROW_EDGE: [u8; 4] = [10, 9, 20, 217]; // rgb(10 9 20 / 0.85)
const LABEL_TEXT: [u8; 3] = [0x15, 0x13, 0x2a];
/// A ping's ring grows to full size over this long.
const PING_GROW_MS: f64 = 450.0;
/// A fainter echo rolls out from the ring this often, as long as it can finish before the ping is gone.
const PING_ECHO_MS: f64 = 900.0;

// The Streamroom palette (src/web/styles.css).
const INK: [u8; 3] = [0x15, 0x13, 0x2a];
const VELVET_HI: [u8; 3] = [0x2b, 0x26, 0x49];
const SEAM: [u8; 3] = [0x34, 0x30, 0x5a];
const PAPER: [u8; 3] = [0xed, 0xe7, 0xda];
const DUST: [u8; 3] = [0x99, 0x93, 0xb5];
const FLARE: [u8; 3] = [0xef, 0x6f, 0x5e];

/// What to paint over the cleared pixmap.
pub struct Scene<'a> {
    pub marks: &'a [VisibleMarks<'a>],
    /// The stroke Glass paints itself, in the sharer's colour.
    pub provisional: &'a [(&'a [f32], [u8; 3])],
    pub toolbar: Option<(&'a Toolbar, View)>,
}

pub struct Renderer {
    font: Option<FontVec>,
    ink: Option<InkCache>,
    /// A new prefix being painted off screen after an undo or erase, so the old picture stays up
    /// until the new one is whole instead of the board blanking and filling back in.
    rebuild: Option<(Pixmap, Vec<StrokeKey>)>,
    suffix: Suffix,
    /// Tests turn the second picture off to take the low-memory path.
    #[cfg(test)]
    no_spare: bool,
}

/// Closed strokes in start order, up to the first open one.
struct InkCache {
    pixels: Pixmap,
    scale: f32,
    strokes: Vec<StrokeKey>,
}

/// Strokes from the first open one on. Usually a few, painted straight onto the frame. When they
/// take longer than a frame's ink budget (an early stroke left open under thousands of later points),
/// they are finished across frames on a copy while the frame shows the last finished picture, so the
/// event loop, and with it Esc, is never held up by more than the budget plus one stroke.
#[derive(Default)]
struct Suffix {
    job: Option<SuffixJob>,
    shown: Option<Shown>,
}

/// The last whole picture a suffix job finished, and the strokes under and over the first open one
/// it was painted from. It stands in while anything is being rebuilt, and is the picture itself
/// only while both lists still match.
struct Shown {
    pixels: Pixmap,
    prefix: Vec<StrokeKey>,
    suffix: Vec<StrokeKey>,
}

struct SuffixJob {
    pixels: Pixmap,
    /// The prefix this job was started on.
    base: usize,
    next: usize,
    painted: Vec<StrokeKey>,
}

/// How long one frame may spend painting committed ink before the rest waits for the next frame.
const INK_BUDGET: Duration = Duration::from_millis(8);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct StrokeKey {
    serial: u64,
    len: usize,
    color: [u8; 3],
}

impl Renderer {
    pub fn new(font: Option<FontVec>) -> Self {
        Self {
            font,
            ink: None,
            rebuild: None,
            suffix: Suffix::default(),
            #[cfg(test)]
            no_spare: false,
        }
    }

    pub fn clear_ink_cache(&mut self) {
        self.ink = None;
        self.rebuild = None;
        self.suffix = Suffix::default();
    }

    /// A label's width at the toolbar's size, in logical pixels. None without a font.
    pub fn measure(&self, label: &str) -> Option<f32> {
        let font = self.font.as_ref()?.as_scaled(PxScale::from(toolbar::LABEL_PX));
        Some(label.chars().map(|c| font.h_advance(font.glyph_id(c))).sum())
    }

    /// Paints committed ink in start order. Returns true while some of it waits for a later frame.
    fn paint_ink(&mut self, pixmap: &mut Pixmap, marks: &[VisibleMarks<'_>], scale: f32) -> bool {
        let mut ordered: Vec<_> = marks
            .iter()
            .flat_map(|m| {
                m.strokes.iter().map(|s| (StrokeKey { serial: s.serial, len: s.points.len(), color: m.color }, s))
            })
            .collect();
        if ordered.is_empty() {
            self.clear_ink_cache();
            pixmap.fill(Color::TRANSPARENT);
            return false;
        }
        ordered.sort_unstable_by_key(|(key, _)| key.serial);
        let closed = ordered.iter().position(|(_, s)| s.open).unwrap_or(ordered.len());
        let size = (pixmap.width(), pixmap.height());
        let (w, h) = (size.0 as f32, size.1 as f32);
        let same_size = |p: &Pixmap| (p.width(), p.height()) == size;
        if self.ink.as_ref().is_none_or(|ink| !same_size(&ink.pixels) || ink.scale != scale) {
            self.suffix = Suffix::default();
            self.rebuild = None;
            self.ink = Pixmap::new(size.0, size.1).map(|pixels| InkCache { pixels, scale, strokes: Vec::new() });
        }
        let Some(ink) = self.ink.as_mut() else {
            // No memory for a cache: paint everything straight onto the frame.
            pixmap.fill(Color::TRANSPARENT);
            for (key, stroke) in &ordered {
                paint_stroke(pixmap, stroke.points, key.color, scale, w, h);
            }
            return false;
        };
        let deadline = Instant::now() + INK_BUDGET;
        let fits = |keys: &[StrokeKey]| keys.len() <= closed && keys.iter().zip(&ordered).all(|(c, (k, _))| c == k);
        if !fits(&ink.strokes) {
            self.suffix.job = None;
            if self.rebuild.as_ref().is_some_and(|(_, keys)| !fits(keys)) {
                let (pixels, keys) = self.rebuild.as_mut().unwrap();
                pixels.fill(Color::TRANSPARENT);
                keys.clear();
            }
            if self.rebuild.is_none() {
                let spare = Pixmap::new(size.0, size.1);
                #[cfg(test)]
                let spare = spare.filter(|_| !self.no_spare);
                self.rebuild = spare.map(|pixels| (pixels, Vec::new()));
            }
            match self.rebuild.as_mut() {
                // No memory for a second picture: start over in place.
                None => {
                    ink.pixels.fill(Color::TRANSPARENT);
                    ink.strokes.clear();
                }
                Some((pixels, keys)) => {
                    for (key, stroke) in &ordered[keys.len()..closed] {
                        paint_stroke(pixels, stroke.points, key.color, scale, w, h);
                        keys.push(*key);
                        if Instant::now() >= deadline {
                            break;
                        }
                    }
                    if keys.len() < closed {
                        show_last(pixmap, &self.suffix.shown, ink, &ordered, scale);
                        return true;
                    }
                    std::mem::swap(&mut ink.pixels, pixels);
                    ink.strokes = std::mem::take(keys);
                    self.rebuild = None;
                }
            }
        } else {
            // An undo can put the prefix back the way it was before a rebuild finished.
            self.rebuild = None;
        }

        // The prefix grows by appending; a first paint spreads over frames.
        for (key, stroke) in &ordered[ink.strokes.len()..closed] {
            paint_stroke(&mut ink.pixels, stroke.points, key.color, scale, w, h);
            ink.strokes.push(*key);
            if Instant::now() >= deadline {
                break;
            }
        }
        let suffix = &mut self.suffix;
        if ink.strokes.len() < closed {
            show_last(pixmap, &suffix.shown, ink, &ordered, scale);
            return true;
        }
        let wanted: Vec<StrokeKey> = ordered[closed..].iter().map(|(key, _)| *key).collect();
        if suffix.job.as_ref().is_some_and(|job| job.base != closed) {
            suffix.job = None;
        }

        if suffix.job.is_none() {
            if wanted.is_empty() {
                suffix.shown = None;
                pixmap.data_mut().copy_from_slice(ink.pixels.data());
                return false;
            }
            if let Some(shown) =
                suffix.shown.as_ref().filter(|s| same_size(&s.pixels) && s.suffix == wanted && s.prefix == ink.strokes)
            {
                pixmap.data_mut().copy_from_slice(shown.pixels.data());
                return false;
            }
            // Straight onto the frame while that fits the budget.
            pixmap.data_mut().copy_from_slice(ink.pixels.data());
            for (i, (key, stroke)) in ordered[closed..].iter().enumerate() {
                paint_stroke(pixmap, stroke.points, key.color, scale, w, h);
                if Instant::now() >= deadline && i + 1 < wanted.len() {
                    suffix.job = Some(SuffixJob {
                        pixels: pixmap.clone(),
                        base: closed,
                        next: i + 1,
                        painted: wanted[..=i].to_vec(),
                    });
                    show_last(pixmap, &suffix.shown, ink, &ordered, scale);
                    return true;
                }
            }
            suffix.shown = None;
            return false;
        }

        // Carry on with the job: strokes added since it started are on the end of the list.
        let job = suffix.job.as_mut().unwrap();
        while let Some((key, stroke)) = ordered.get(closed + job.next) {
            paint_stroke(&mut job.pixels, stroke.points, key.color, scale, w, h);
            job.painted.push(*key);
            job.next += 1;
            if Instant::now() >= deadline {
                break;
            }
        }
        if closed + job.next < ordered.len() {
            show_last(pixmap, &suffix.shown, ink, &ordered, scale);
            return true;
        }
        let job = suffix.job.take().unwrap();
        let behind = job.painted != wanted;
        pixmap.data_mut().copy_from_slice(job.pixels.data());
        suffix.shown = Some(Shown { pixels: job.pixels, prefix: ink.strokes.clone(), suffix: job.painted });
        behind
    }

    /// Paints `scene` over the committed ink. `scale` is device pixels per logical pixel.
    pub fn paint(&mut self, pixmap: &mut Pixmap, scene: &Scene<'_>, scale: f32) -> bool {
        let pending = self.paint_ink(pixmap, scene.marks, scale);
        let (w, h) = (pixmap.width() as f32, pixmap.height() as f32);
        for &(points, color) in scene.provisional {
            paint_stroke(pixmap, points, color, scale, w, h);
        }
        for m in scene.marks {
            for p in &m.pings {
                self.paint_ping(pixmap, p.x * w, p.y * h, p.age, m.color, m.name, scale);
            }
        }
        // Pointers above every stroke, so a pointer is never hidden by someone's line.
        for m in scene.marks {
            if let Some((x, y)) = m.pointer {
                self.paint_pointer(pixmap, x * w, y * h, m.color, m.name, scale);
            }
        }
        if let Some((bar, view)) = &scene.toolbar {
            self.paint_toolbar(pixmap, bar, view, scale);
        }
        pending
    }

    fn paint_pointer(&self, pixmap: &mut Pixmap, x: f32, y: f32, color: [u8; 3], name: &str, scale: f32) {
        let t = Transform::from_scale(scale, scale).post_translate(x, y);
        let mut pb = PathBuilder::new();
        pb.move_to(0.0, 0.0);
        for (px, py) in [(0.0, 17.0), (4.5, 13.0), (7.5, 19.5), (10.5, 18.2), (7.6, 11.8), (13.0, 11.8)] {
            pb.line_to(px, py);
        }
        pb.close();
        let Some(arrow) = pb.finish() else { return };
        pixmap.fill_path(&arrow, &paint(rgba(color, 255)), FillRule::Winding, t, None);
        let edge = Stroke { width: 1.5, line_join: LineJoin::Round, ..Stroke::default() };
        pixmap.stroke_path(&arrow, &paint(ARROW_EDGE), &edge, t, None);
        self.paint_name(pixmap, x + 14.0 * scale, y + 16.0 * scale, name, color, 1.0, scale);
    }

    /// A ring that springs open around a dot, with fainter echoes rolling outward until it fades.
    #[allow(clippy::too_many_arguments)]
    fn paint_ping(&self, pixmap: &mut Pixmap, x: f32, y: f32, age: f64, color: [u8; 3], name: &str, scale: f32) {
        let t = (age / PING_GROW_MS).min(1.0);
        let grow = (1.0 - (1.0 - t).powi(3)) as f32;
        let alpha = ((PING_MS - age) / PING_FADE_MS).clamp(0.0, 1.0) as f32;
        let r = 6.0 + 12.0 * grow;
        let ring = |pixmap: &mut Pixmap, radius: f32, width: f32, alpha: f32| {
            let Some(circle) = PathBuilder::from_circle(x, y, radius * scale) else { return };
            let line = |w: f32| Stroke { width: w * scale, ..Stroke::default() };
            pixmap.stroke_path(&circle, &paint(fade(EDGE, alpha)), &line(width + 2.5), Transform::identity(), None);
            pixmap.stroke_path(
                &circle,
                &paint(fade(rgba(color, 255), alpha)),
                &line(width),
                Transform::identity(),
                None,
            );
        };
        // An echo starts only if it can finish before the ping is gone, so none is cut off mid-roll.
        if age - age % PING_ECHO_MS + PING_ECHO_MS <= PING_MS {
            let echo = ((age % PING_ECHO_MS) / PING_ECHO_MS) as f32;
            ring(pixmap, r + 22.0 * echo, 2.0, alpha * (1.0 - echo) * 0.7);
        }
        ring(pixmap, r, 3.5, alpha);
        if let Some(dot) = PathBuilder::from_circle(x, y, 3.5 * scale) {
            pixmap.fill_path(
                &dot,
                &paint(fade(rgba(color, 255), alpha)),
                FillRule::Winding,
                Transform::identity(),
                None,
            );
            let edge = Stroke { width: 1.5 * scale, ..Stroke::default() };
            pixmap.stroke_path(&dot, &paint(fade(ARROW_EDGE, alpha)), &edge, Transform::identity(), None);
        }
        if let Some(text) = self.text_width(name, 12.0 * scale) {
            // The name goes on the left where the right edge would cut it off.
            let pill = text + 14.0 * scale;
            let left = x + 24.0 * scale + pill > pixmap.width() as f32;
            let px = if left { x - 24.0 * scale - pill } else { x + 24.0 * scale };
            self.paint_name(pixmap, px, y - 10.0 * scale, name, color, alpha, scale);
        }
    }

    fn text_width(&self, text: &str, px: f32) -> Option<f32> {
        let font = self.font.as_ref().filter(|_| !text.is_empty())?.as_scaled(PxScale::from(px));
        Some(text.chars().map(|c| font.h_advance(font.glyph_id(c))).sum())
    }

    /// A name pill with its top-left corner at (x, y), in device pixels.
    #[allow(clippy::too_many_arguments)]
    fn paint_name(&self, pixmap: &mut Pixmap, x: f32, y: f32, name: &str, color: [u8; 3], alpha: f32, scale: f32) {
        let Some(text_w) = self.text_width(name, 12.0 * scale) else { return };
        if let Some(pill) = rounded_rect(x, y, text_w + 14.0 * scale, 20.0 * scale, 10.0 * scale) {
            let fill = paint(fade(rgba(color, 255), alpha));
            pixmap.fill_path(&pill, &fill, FillRule::Winding, Transform::identity(), None);
        }
        self.paint_text(pixmap, x + 7.0 * scale, y + 10.5 * scale, name, 12.0 * scale, LABEL_TEXT, alpha);
    }

    /// Text starting at `x`, centred on `middle`, in device pixels.
    #[allow(clippy::too_many_arguments)]
    fn paint_text(&self, pixmap: &mut Pixmap, x: f32, middle: f32, text: &str, px: f32, color: [u8; 3], alpha: f32) {
        let Some(font) = &self.font else { return };
        let font = font.as_scaled(PxScale::from(px));
        // As `textBaseline = "middle"` does.
        let baseline = middle + (font.ascent() + font.descent()) / 2.0;
        let mut pen = x;
        for c in text.chars() {
            let id = font.glyph_id(c);
            let glyph = id.with_scale_and_position(font.scale(), ab_glyph::point(pen, baseline));
            pen += font.h_advance(id);
            if let Some(outline) = font.outline_glyph(glyph) {
                let b = outline.px_bounds();
                outline.draw(|gx, gy, coverage| {
                    blend(pixmap, b.min.x as i32 + gx as i32, b.min.y as i32 + gy as i32, color, coverage * alpha);
                });
            }
        }
    }

    /// The pen toolbar: a dark pill with a lamp in the sharer's colour, quiet buttons, and the way
    /// out (Done, or Start drawing) lit in that colour.
    pub fn paint_toolbar(&self, pixmap: &mut Pixmap, bar: &Toolbar, view: &View, s: f32) {
        let id = Transform::identity();
        let r = bar.pill;
        let (x, y, w, h) = (r.x * s, r.y * s, r.w * s, r.h * s);
        // A soft shadow, so the pill reads on a white page as well as a dark one.
        for (grow, a) in [(3.0, 22), (2.0, 30), (1.0, 40)] {
            let g = grow * s;
            if let Some(p) = rounded_rect(x - g, y - g + 2.0 * s, w + 2.0 * g, h + 2.0 * g, h / 2.0 + g) {
                pixmap.fill_path(&p, &paint([10, 9, 20, a]), FillRule::Winding, id, None);
            }
        }
        if let Some(p) = rounded_rect(x, y, w, h, h / 2.0) {
            pixmap.fill_path(&p, &paint(rgba(INK, 242)), FillRule::Winding, id, None);
        }
        if let Some(p) = rounded_rect(x + 0.5 * s, y + 0.5 * s, w - s, h - s, h / 2.0 - 0.5 * s) {
            pixmap.stroke_path(&p, &paint(rgba(SEAM, 255)), &Stroke { width: s, ..Stroke::default() }, id, None);
        }
        // The lamp: this is your ink.
        let (lx, ly) = (x + 19.0 * s, y + h / 2.0);
        for (radius, a) in [(9.0, 46), (4.5, 255)] {
            if let Some(c) = PathBuilder::from_circle(lx, ly, radius * s) {
                pixmap.fill_path(&c, &paint(rgba(view.accent, a)), FillRule::Winding, id, None);
            }
        }
        if let Some(sx) = bar.separator {
            let mut pb = PathBuilder::new();
            pb.move_to(sx * s, y + 12.0 * s);
            pb.line_to(sx * s, y + h - 12.0 * s);
            if let Some(line) = pb.finish() {
                pixmap.stroke_path(&line, &paint(rgba(SEAM, 255)), &Stroke { width: s, ..Stroke::default() }, id, None);
            }
        }
        for &(b, r) in &bar.buttons {
            let enabled = view.enabled(b);
            let hover = enabled && view.hover == Some(b);
            let pressed = enabled && view.pressed == Some(b);
            let danger = b == Button::ClearAll && (hover || pressed);
            let back = if b.lit() {
                Some(rgba(
                    if pressed {
                        mix(view.accent, INK, 0.2)
                    } else if hover {
                        mix(view.accent, PAPER, 0.2)
                    } else {
                        view.accent
                    },
                    255,
                ))
            } else if danger {
                Some(rgba(FLARE, if pressed { 72 } else { 41 }))
            } else if pressed {
                Some(rgba(SEAM, 255))
            } else if hover {
                Some(rgba(VELVET_HI, 255))
            } else {
                None
            };
            let (bx, by, bw, bh) = (r.x * s, r.y * s, r.w * s, r.h * s);
            if let Some(back) = back
                && let Some(p) = rounded_rect(bx, by, bw, bh, bh / 2.0)
            {
                pixmap.fill_path(&p, &paint(back), FillRule::Winding, id, None);
            }
            let (fg, alpha) = match () {
                _ if b.lit() => (INK, 1.0),
                _ if !enabled => (DUST, 0.55),
                _ if danger => (FLARE, 1.0),
                _ => (PAPER, 1.0),
            };
            let labelled = self.font.is_some();
            let icon_x = if labelled { r.x + 11.0 } else { r.x + (r.w - toolbar::ICON) / 2.0 };
            if let Some(icon) = icon(b) {
                let t = Transform::from_scale(s, s).post_translate(icon_x * s, (r.y + (r.h - toolbar::ICON) / 2.0) * s);
                let line =
                    Stroke { width: 1.75, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Stroke::default() };
                pixmap.stroke_path(&icon, &paint(fade(rgba(fg, 255), alpha)), &line, t, None);
            }
            if labelled {
                let tx = (icon_x + toolbar::ICON + toolbar::ICON_GAP) * s;
                self.paint_text(pixmap, tx, by + bh / 2.0, b.label(), toolbar::LABEL_PX * s, fg, alpha);
            }
        }
    }
}

/// Each button's icon, drawn as lines in a 16×16 box.
fn icon(b: Button) -> Option<Path> {
    let mut pb = PathBuilder::new();
    let mut poly = |points: &[(f32, f32)], close: bool| {
        pb.move_to(points[0].0, points[0].1);
        for &(x, y) in &points[1..] {
            pb.line_to(x, y);
        }
        if close {
            pb.close();
        }
    };
    match b {
        Button::Undo => {
            poly(&[(6.5, 3.0), (3.0, 6.5), (6.5, 10.0)], false);
            pb.move_to(3.0, 6.5);
            pb.line_to(10.0, 6.5);
            pb.cubic_to(13.6, 6.5, 13.6, 13.0, 10.0, 13.0);
            pb.line_to(6.0, 13.0);
        }
        Button::ClearMine => {
            poly(&[(2.5, 4.5), (13.5, 4.5)], false);
            poly(&[(6.0, 4.5), (6.0, 2.5), (10.0, 2.5), (10.0, 4.5)], false);
            poly(&[(4.0, 4.5), (4.8, 13.5), (11.2, 13.5), (12.0, 4.5)], false);
            poly(&[(6.7, 7.0), (6.9, 11.0)], false);
            poly(&[(9.3, 7.0), (9.1, 11.0)], false);
        }
        Button::ClearAll => {
            // A broom: everyone's ink, swept.
            poly(&[(13.5, 2.5), (9.4, 6.6)], false);
            poly(&[(8.0, 5.2), (10.8, 8.0), (7.6, 13.3), (2.7, 8.4)], true);
            poly(&[(6.2, 6.4), (9.6, 9.8)], false);
            poly(&[(7.3, 7.5), (4.3, 10.0)], false);
            poly(&[(8.5, 8.7), (6.0, 11.7)], false);
        }
        Button::Done => poly(&[(3.0, 8.5), (6.5, 12.0), (13.0, 4.5)], false),
        Button::Start => {
            poly(&[(10.5, 2.8), (13.2, 5.5), (5.8, 12.9), (2.5, 13.5), (3.1, 10.2)], true);
            poly(&[(9.0, 4.3), (11.7, 7.0)], false);
        }
    }
    pb.finish()
}

/// While ink is being rebuilt: the last whole picture (a finished suffix job's, else the prefix
/// cache), plus the strokes it lacks within a frame's budget. What it has too many of, such as an
/// undone stroke, stays a moment longer instead of surviving ink blinking out.
fn show_last(
    pixmap: &mut Pixmap,
    shown: &Option<Shown>,
    ink: &InkCache,
    ordered: &[(StrokeKey, &VisibleStroke<'_>)],
    scale: f32,
) {
    let size = (pixmap.width(), pixmap.height());
    let (w, h) = (size.0 as f32, size.1 as f32);
    let shown = shown.as_ref().filter(|s| (s.pixels.width(), s.pixels.height()) == size);
    let (last, have): (&Pixmap, std::collections::HashSet<StrokeKey>) = match shown {
        Some(s) => (&s.pixels, s.prefix.iter().chain(&s.suffix).copied().collect()),
        None => (&ink.pixels, ink.strokes.iter().copied().collect()),
    };
    pixmap.data_mut().copy_from_slice(last.data());
    let until = Instant::now() + INK_BUDGET;
    for (key, stroke) in ordered.iter().filter(|(key, _)| !have.contains(key)) {
        paint_stroke(pixmap, stroke.points, key.color, scale, w, h);
        if Instant::now() >= until {
            break;
        }
    }
}

fn paint_stroke(pixmap: &mut Pixmap, points: &[f32], color: [u8; 3], scale: f32, w: f32, h: f32) {
    if points.len() < 2 {
        return;
    }
    let mut pb = PathBuilder::new();
    pb.move_to(points[0] * w, points[1] * h);
    // A lone point still shows as a dot.
    if points.len() == 2 {
        pb.line_to(points[0] * w + 0.01, points[1] * h);
    }
    for p in points[2..].as_chunks::<2>().0 {
        pb.line_to(p[0] * w, p[1] * h);
    }
    let Some(path) = pb.finish() else { return };
    let line = |width: f32| Stroke {
        width: width * scale,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        ..Stroke::default()
    };
    pixmap.stroke_path(&path, &paint(EDGE), &line(6.0), Transform::identity(), None);
    pixmap.stroke_path(&path, &paint(rgba(color, 255)), &line(3.5), Transform::identity(), None);
}

fn rounded_rect(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    let r = r.min(w / 2.0).min(h / 2.0);
    // Quarter circles from cubic Béziers.
    const K: f32 = 0.552_284_8;
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + K * r, y, x + w, y + r - K * r, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + K * r, x + w - r + K * r, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - K * r, y + h, x, y + h - r + K * r, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - K * r, x + r - K * r, y, x + r, y);
    pb.close();
    pb.finish()
}

fn rgba([r, g, b]: [u8; 3], a: u8) -> [u8; 4] {
    [r, g, b, a]
}

fn fade([r, g, b, a]: [u8; 4], alpha: f32) -> [u8; 4] {
    [r, g, b, (a as f32 * alpha.clamp(0.0, 1.0)).round() as u8]
}

/// `a` moved `t` of the way to `b`.
fn mix(a: [u8; 3], b: [u8; 3], t: f32) -> [u8; 3] {
    std::array::from_fn(|i| (a[i] as f32 + (b[i] as f32 - a[i] as f32) * t).round() as u8)
}

fn paint(c: [u8; 4]) -> Paint<'static> {
    let mut p = Paint::default();
    p.set_color_rgba8(c[0], c[1], c[2], c[3]);
    p.anti_alias = true;
    p
}

/// Source-over one coloured pixel with `coverage` onto the premultiplied pixmap.
fn blend(pixmap: &mut Pixmap, x: i32, y: i32, [r, g, b]: [u8; 3], coverage: f32) {
    let (w, h) = (pixmap.width() as i32, pixmap.height() as i32);
    if x < 0 || y < 0 || x >= w || y >= h || coverage <= 0.0 {
        return;
    }
    let a = coverage.min(1.0);
    let i = (y * w + x) as usize * 4;
    let px = &mut pixmap.data_mut()[i..i + 4];
    for (dst, src) in px.iter_mut().zip([r, g, b, 255]) {
        *dst = (src as f32 * a + *dst as f32 * (1.0 - a)).round() as u8;
    }
}

/// The system's UI font, for names and the toolbar. None means pills without names and a toolbar of
/// icons.
pub fn system_font() -> Option<FontVec> {
    font_paths().into_iter().find_map(|path| FontVec::try_from_vec(std::fs::read(path).ok()?).ok())
}

#[cfg(target_os = "linux")]
fn font_paths() -> Vec<std::path::PathBuf> {
    let out = std::process::Command::new("fc-match").args(["-f", "%{file}", "sans-serif:weight=semibold"]).output();
    out.ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|p| vec![p.into()])
        .unwrap_or_default()
}

#[cfg(windows)]
fn font_paths() -> Vec<std::path::PathBuf> {
    let fonts =
        std::env::var_os("WINDIR").map(std::path::PathBuf::from).unwrap_or_else(|| "C:\\Windows".into()).join("Fonts");
    vec![fonts.join("seguisb.ttf"), fonts.join("segoeui.ttf")]
}

#[cfg(not(any(target_os = "linux", windows)))]
fn font_paths() -> Vec<std::path::PathBuf> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::{Board, Mark};
    use crate::toolbar::Kind;

    #[test]
    #[ignore = "4K rendering benchmark; run in release mode"]
    fn drag_frame_at_4k() {
        use std::{hint::black_box, time::Instant};

        let blue = [80, 146, 230];
        let orange = [235, 144, 71];
        let mut met_budget = true;
        for scale in [1.0, 2.0] {
            let mut board = Board::default();
            for author in 0..5 {
                for stroke in 0..10 {
                    if author == 4 && stroke >= 8 {
                        continue;
                    }
                    let points = (0..1000)
                        .flat_map(|i| {
                            let x = 0.02 + i as f32 * 0.00095;
                            let y = (author * 10 + stroke) as f32 * 0.019 + 0.02 + (i as f32 * 0.05).sin() * 0.008;
                            [x, y]
                        })
                        .collect();
                    let id = author.to_string();
                    let g = stroke + 1;
                    assert!(board.apply(&id, "", blue, Mark::Pts { g, new: true, points }, 0.0));
                    assert!(board.apply(&id, "", blue, Mark::Up { g }, 0.0));
                }
            }

            let mut sharer = Renderer::new(None);
            let mut friend = Renderer::new(None);
            let mut pixmap = Pixmap::new(3840, 2160).unwrap();
            let mut canvas = vec![0; pixmap.data().len()];
            let mut times = [Vec::new(), Vec::new()];
            for frame in 0..=20 {
                let x = 0.1 + frame as f32 * 0.015;
                let local = [0.1, 0.92, x, 0.92];
                let mark = if frame == 0 { Mark::Down { g: 1, x, y: 0.92 } } else { Mark::Line { g: 1, x, y: 0.92 } };
                assert!(board.apply("friend", "", orange, mark, 0.0));
                for (i, renderer) in [&mut sharer, &mut friend].into_iter().enumerate() {
                    let start = Instant::now();
                    let marks =
                        board.visible(6000.0, None, (i == 0).then(|| board.stroke_serial("friend", 1)).flatten());
                    let preview = (i == 0).then_some((&local[..], orange));
                    let scene = Scene { marks: &marks, provisional: preview.as_slice(), toolbar: None };
                    let mut pending = renderer.paint(&mut pixmap, &scene, scale);
                    if frame == 0 {
                        while pending {
                            pending = renderer.paint(&mut pixmap, &scene, scale);
                        }
                    }
                    assert!(!pending);
                    for (dst, src) in canvas.as_chunks_mut::<4>().0.iter_mut().zip(pixmap.data().as_chunks::<4>().0) {
                        *dst = [src[2], src[1], src[0], src[3]];
                    }
                    black_box(&canvas);
                    let ms = start.elapsed().as_secs_f64() * 1000.0;
                    let count = marks.iter().flat_map(|m| &m.strokes).map(|s| s.points.len() / 2).sum::<usize>();
                    assert_eq!(count, 48_000 + i * (frame + 1));
                    let offset = ((1987 * 3840) + (3840.0 * x) as usize) * 4;
                    if frame > 0 {
                        assert!(canvas[offset + 2] > 170);
                        times[i].push(ms);
                    }
                }
            }
            for (name, samples) in ["sharer", "friend"].into_iter().zip(&mut times) {
                samples.sort_by(f64::total_cmp);
                let median = (samples[9] + samples[10]) / 2.0;
                eprintln!(
                    "4K scale {scale} {name}, 48k retained points, ms: min {:.3}, median {median:.3}, max {:.3}",
                    samples[0], samples[19]
                );
                met_budget &= median < 16.0;
            }
        }
        assert!(met_budget, "the release median must fit the 16 ms frame budget");
    }

    fn rgba_at(p: &Pixmap, x: u32, y: u32) -> (u8, u8, u8, u8) {
        let c = p.pixel(x, y).unwrap().demultiply();
        (c.red(), c.green(), c.blue(), c.alpha())
    }

    fn alpha_at(p: &Pixmap, x: u32, y: u32) -> u8 {
        p.pixel(x, y).unwrap().alpha()
    }

    fn render(board: &Board, now: f64, provisional: Option<(&[f32], [u8; 3])>, size: (u32, u32)) -> Pixmap {
        let mut pixmap = Pixmap::new(size.0, size.1).unwrap();
        let marks = board.visible(now, None, None);
        Renderer::new(system_font()).paint(
            &mut pixmap,
            &Scene { marks: &marks, provisional: provisional.as_slice(), toolbar: None },
            1.0,
        );
        pixmap
    }

    #[test]
    fn cached_ink_tracks_visible_strokes_color_scale_and_size() {
        let mut board = Board::default();
        let mut renderer = Renderer::new(None);
        let paint = |r: &mut Renderer, b: &Board, hidden, size, scale| {
            let mut px = Pixmap::new(size, size).unwrap();
            let marks = b.visible(0.0, Some("me"), hidden);
            r.paint(&mut px, &Scene { marks: &marks, provisional: &[], toolbar: None }, scale);
            px
        };
        let draw = |b: &mut Board, mark, color| b.apply("me", "", color, mark, 0.0);
        let red = [255, 0, 0];
        let blue = [0, 0, 255];
        draw(&mut board, Mark::Down { g: 1, x: 0.25, y: 0.25 }, red);
        let dot = paint(&mut renderer, &board, None, 100, 1.0);
        assert!(dot.pixel(25, 25).unwrap().red() > 0);
        assert_eq!(dot, paint(&mut renderer, &board, None, 100, 1.0));
        draw(&mut board, Mark::Line { g: 1, x: 0.75, y: 0.75 }, red);
        let line = paint(&mut renderer, &board, None, 100, 1.0);
        assert!(line.pixel(50, 50).unwrap().red() > 0);
        assert_ne!(dot, line);

        let hidden = board.stroke_serial("me", 1);
        assert_eq!(paint(&mut renderer, &board, hidden, 100, 1.0), Pixmap::new(100, 100).unwrap());
        draw(&mut board, Mark::Leave, blue);
        assert!(paint(&mut renderer, &board, None, 100, 1.0).pixel(50, 50).unwrap().blue() > 0);
        assert_ne!(paint(&mut renderer, &board, None, 100, 1.0), paint(&mut renderer, &board, None, 100, 2.0));
        assert!(paint(&mut renderer, &board, None, 200, 2.0).pixel(100, 100).unwrap().blue() > 0);
        board.wipe();
        assert_eq!(paint(&mut renderer, &board, None, 200, 2.0), Pixmap::new(200, 200).unwrap());
    }

    #[test]
    fn cached_ink_composites_interleaved_authors_in_stroke_start_order() {
        let mut board = Board::default();
        let mut renderer = Renderer::new(None);
        let mut pixmap = Pixmap::new(100, 100).unwrap();
        let paint = |r: &mut Renderer, b: &Board, p: &mut Pixmap, hidden| {
            let marks = b.visible(0.0, None, hidden);
            r.paint(p, &Scene { marks: &marks, provisional: &[], toolbar: None }, 1.0);
            rgba_at(p, 50, 50)
        };
        let red = [255, 0, 0];
        let blue = [0, 0, 255];
        for (author, color, g, points) in [
            ("red", red, 1, vec![0.25, 0.5, 0.75, 0.5]),
            ("blue", blue, 1, vec![0.5, 0.25, 0.5, 0.75]),
            ("red", red, 2, vec![0.25, 0.25, 0.75, 0.75]),
        ] {
            assert!(board.apply(author, "", color, Mark::Pts { g, new: true, points }, 0.0));
        }
        // Adding to the older stroke after the last start must leave the newer stroke on top.
        assert!(board.apply("blue", "", blue, Mark::Pts { g: 1, new: false, points: vec![0.75, 0.75] }, 0.0));
        assert_eq!(paint(&mut renderer, &board, &mut pixmap, None), (255, 0, 0, 255));
        assert_eq!(paint(&mut renderer, &board, &mut pixmap, None), (255, 0, 0, 255));
        let hidden = board.stroke_serial("red", 2);
        assert_eq!(paint(&mut renderer, &board, &mut pixmap, hidden), (0, 0, 255, 255));
        assert_eq!(paint(&mut renderer, &board, &mut pixmap, None), (255, 0, 0, 255));
        assert!(board.apply("red", "", red, Mark::Undo, 0.0));
        assert_eq!(paint(&mut renderer, &board, &mut pixmap, None), (0, 0, 255, 255));
    }

    #[test]
    fn undo_and_a_stroke_coming_out_from_behind_its_preview_never_blank_surviving_ink() {
        let size = 400;
        let (red, blue) = ([255, 0, 0], [0, 0, 255]);
        let mut board = Board::default();
        for g in 1..=150 {
            let y = g as f32 / 155.0;
            let points = (0..200).flat_map(|i| [i as f32 / 200.0, y + (i as f32 * 0.3).sin() * 0.01]).collect();
            assert!(board.apply("friend00", "", blue, Mark::Pts { g, new: true, points }, 0.0));
            assert!(board.apply("friend00", "", blue, Mark::Up { g }, 0.0));
        }
        // My desktop stroke starts, a friend's later stroke finishes while mine is still a preview.
        assert!(board.apply("me000000", "", red, Mark::Pts { g: 1, new: true, points: vec![0.1, 0.1, 0.9, 0.9] }, 0.0));
        assert!(board.apply("friend00", "", blue, Mark::Down { g: 151, x: 0.9, y: 0.1 }, 0.0));
        assert!(board.apply("friend00", "", blue, Mark::Line { g: 151, x: 0.1, y: 0.9 }, 0.0));
        assert!(board.apply("friend00", "", blue, Mark::Up { g: 151 }, 0.0));
        board.apply("friend00", "", blue, Mark::Leave, 0.0);
        assert!(board.apply("me000000", "", red, Mark::Up { g: 1 }, 0.0));
        let mine = board.stroke_serial("me000000", 1);

        let mut renderer = Renderer::new(None);
        let mut pixmap = Pixmap::new(size, size).unwrap();
        let frame = |r: &mut Renderer, b: &Board, px: &mut Pixmap, hidden| {
            let marks = b.visible(0.0, None, hidden);
            r.paint(px, &Scene { marks: &marks, provisional: &[], toolbar: None }, 1.0)
        };
        let full = |b: &Board| {
            let mut px = Pixmap::new(size, size).unwrap();
            let mut r = Renderer::new(None);
            while frame(&mut r, b, &mut px, None) {}
            px
        };
        // Every pixel the finished picture has ink on, every in-between frame has ink on too.
        let keeps = |frame: &Pixmap, whole: &Pixmap| {
            frame.pixels().iter().zip(whole.pixels()).all(|(f, w)| w.alpha() == 0 || f.alpha() > 0)
        };
        while frame(&mut renderer, &board, &mut pixmap, mine) {}

        // My stroke's echo arrives: it slots in under the friend's later one.
        let whole = full(&board);
        let mut frames = 0;
        while frame(&mut renderer, &board, &mut pixmap, None) {
            frames += 1;
            assert!(keeps(&pixmap, &whole), "frame {frames} after the echo lost ink");
        }
        assert!(frames > 0, "the board should be heavy enough to take several frames");
        assert_eq!(pixmap, whole);

        // Undo of the friend's newest stroke.
        assert!(board.apply("friend00", "", blue, Mark::Undo, 0.0));
        let whole = full(&board);
        frames = 0;
        while frame(&mut renderer, &board, &mut pixmap, None) {
            frames += 1;
            assert!(keeps(&pixmap, &whole), "frame {frames} after undo lost ink");
        }
        assert_eq!(pixmap, whole);
    }

    #[test]
    fn a_finished_suffix_picture_never_outlives_the_strokes_or_scale_it_was_painted_on() {
        let size = 400;
        let (red, green, blue, gold, pink) = ([255, 0, 0], [0, 255, 0], [0, 0, 255], [200, 160, 0], [255, 0, 255]);
        let frame = |r: &mut Renderer, b: &Board, px: &mut Pixmap, hidden, scale| {
            let marks = b.visible(0.0, None, hidden);
            r.paint(px, &Scene { marks: &marks, provisional: &[], toolbar: None }, scale)
        };
        let full = |b: &Board, scale| {
            let mut px = Pixmap::new(size, size).unwrap();
            let mut r = Renderer::new(None);
            while frame(&mut r, b, &mut px, None, scale) {}
            px
        };
        // Every pixel the finished picture has ink on, every in-between frame has ink on too.
        let keeps = |frame: &Pixmap, whole: &Pixmap| {
            frame.pixels().iter().zip(whole.pixels()).all(|(f, w)| w.alpha() == 0 || f.alpha() > 0)
        };
        // A new scale moves every stroke, so only the other steps must keep the old picture up.
        let settle = |r: &mut Renderer, b: &Board, px: &mut Pixmap, hidden: Option<u64>, scale, what: &str| {
            let whole = full(b, scale);
            let mut frames = 0;
            while frame(r, b, px, hidden, scale) {
                frames += 1;
                assert!(frames < 1000, "{what}: never settled");
                assert!(
                    hidden.is_some() || what == "scale" || keeps(px, &whole),
                    "{what}: frame {frames} lost surviving ink"
                );
            }
            frames
        };
        let wave = |y: f32| (0..200).flat_map(move |i| [i as f32 / 200.0, y + (i as f32 * 0.3).sin() * 0.01]).collect();
        for no_spare in [false, true] {
            // Dave's ink and Alice's last stroke are closed under Bob's open stroke; Carol's and Erin's
            // heavy ink after it takes a suffix job over several frames. The sharer's own desktop
            // stroke started before Bob's and is still hidden behind its preview.
            let mut board = Board::default();
            for g in 1..=40 {
                assert!(board.apply(
                    "dave0000",
                    "",
                    gold,
                    Mark::Pts { g, new: true, points: wave(0.02 + g as f32 / 500.0) },
                    0.0
                ));
                assert!(board.apply("dave0000", "", gold, Mark::Up { g }, 0.0));
            }
            board.apply("dave0000", "", gold, Mark::Leave, 0.0);
            assert!(board.apply("alice000", "", red, Mark::Down { g: 1, x: 0.1, y: 0.3 }, 0.0));
            assert!(board.apply("alice000", "", red, Mark::Line { g: 1, x: 0.9, y: 0.3 }, 0.0));
            assert!(board.apply("alice000", "", red, Mark::Up { g: 1 }, 0.0));
            board.apply("alice000", "", red, Mark::Leave, 0.0);
            assert!(board.apply(
                "sharer00",
                "",
                pink,
                Mark::Pts { g: 1, new: true, points: vec![0.3, 0.35, 0.7, 0.35] },
                0.0
            ));
            assert!(board.apply("sharer00", "", pink, Mark::Up { g: 1 }, 0.0));
            board.apply("sharer00", "", pink, Mark::Leave, 0.0);
            let mine = board.stroke_serial("sharer00", 1);
            assert!(board.apply("bob00000", "", green, Mark::Down { g: 1, x: 0.5, y: 0.25 }, 0.0));
            assert!(board.apply("bob00000", "", green, Mark::Line { g: 1, x: 0.5, y: 0.28 }, 0.0));
            board.apply("bob00000", "", green, Mark::Leave, 0.0);
            for (author, color) in [("carol000", blue), ("erin0000", green)] {
                for g in 1..=90 {
                    let y = 0.4 + g as f32 / 200.0 + if author == "erin0000" { 0.002 } else { 0.0 };
                    assert!(board.apply(author, "", color, Mark::Pts { g, new: true, points: wave(y) }, 0.0));
                    assert!(board.apply(author, "", color, Mark::Up { g }, 0.0));
                }
                board.apply(author, "", color, Mark::Leave, 0.0);
            }
            let mut renderer = Renderer::new(None);
            renderer.no_spare = no_spare;
            let mut pixmap = Pixmap::new(size, size).unwrap();
            settle(&mut renderer, &board, &mut pixmap, mine, 1.0, "first paint");
            assert!(renderer.suffix.shown.is_some(), "the suffix should be heavy enough to need a job");

            // The sharer's stroke comes out from behind its preview: the prefix grows under the
            // finished suffix picture, which no longer is the picture.
            settle(&mut renderer, &board, &mut pixmap, None, 1.0, "own stroke");
            assert_eq!(pixmap, full(&board, 1.0), "own stroke missing (no_spare {no_spare})");

            // Alice undoes her stroke: the prefix is rebuilt, and nobody else's ink blinks meanwhile.
            assert!(board.apply("alice000", "", red, Mark::Undo, 0.0));
            assert!(!board.has_ink("alice000"));
            let frames = settle(&mut renderer, &board, &mut pixmap, None, 1.0, "undo");
            assert!(frames > 0, "the rebuild should take several frames");
            assert_eq!(pixmap, full(&board, 1.0), "undone prefix ink stayed up (no_spare {no_spare})");
            assert_eq!(pixmap.pixel(150, 120).unwrap().alpha(), 0);
            assert!(renderer.rebuild.is_none(), "the spare picture is let go once the rebuild is done");

            // The monitor's scale changes at the same buffer size.
            settle(&mut renderer, &board, &mut pixmap, None, 2.0, "scale");
            assert_eq!(pixmap, full(&board, 2.0), "old scale's picture stayed up (no_spare {no_spare})");
        }
    }

    #[test]
    fn a_rebuild_undone_before_it_finishes_lets_its_spare_picture_go() {
        let size = 400;
        let (red, blue) = ([255, 0, 0], [0, 0, 255]);
        let mut board = Board::default();
        // My desktop stroke starts first and stays behind its preview while a friend's ink piles on.
        assert!(board.apply("me000000", "", red, Mark::Pts { g: 1, new: true, points: vec![0.1, 0.1, 0.9, 0.9] }, 0.0));
        assert!(board.apply("me000000", "", red, Mark::Up { g: 1 }, 0.0));
        board.apply("me000000", "", red, Mark::Leave, 0.0);
        let mine = board.stroke_serial("me000000", 1);
        for g in 1..=160 {
            let points = (0..200).flat_map(|i| [i as f32 / 200.0, g as f32 / 170.0]).collect();
            assert!(board.apply("friend00", "", blue, Mark::Pts { g, new: true, points }, 0.0));
            assert!(board.apply("friend00", "", blue, Mark::Up { g }, 0.0));
        }
        board.apply("friend00", "", blue, Mark::Leave, 0.0);
        let frame = |r: &mut Renderer, b: &Board, px: &mut Pixmap, hidden| {
            let marks = b.visible(0.0, None, hidden);
            r.paint(px, &Scene { marks: &marks, provisional: &[], toolbar: None }, 1.0)
        };
        let mut renderer = Renderer::new(None);
        let mut pixmap = Pixmap::new(size, size).unwrap();
        while frame(&mut renderer, &board, &mut pixmap, mine) {}
        // It comes out from under the friend's ink, starting a rebuild, and I undo it straight away.
        assert!(frame(&mut renderer, &board, &mut pixmap, None), "the rebuild should take more than a frame");
        assert!(renderer.rebuild.is_some());
        assert!(board.apply("me000000", "", red, Mark::Undo, 0.0));
        assert!(!frame(&mut renderer, &board, &mut pixmap, None));
        assert!(renderer.rebuild.is_none(), "the spare picture outlived the rebuild it was for");
    }

    #[test]
    fn ink_under_an_early_open_stroke_is_finished_over_frames_and_matches_a_full_paint() {
        let mut board = Board::default();
        let size = 400;
        let (red, blue) = ([255, 0, 0], [0, 0, 255]);
        // An early stroke stays open while thousands of later points pile on above it.
        assert!(board.apply("early000", "", red, Mark::Down { g: 1, x: 0.1, y: 0.5 }, 0.0));
        // Ink only: no pointer arrow in the picture.
        board.apply("early000", "", red, Mark::Leave, 0.0);
        for g in 1..=120 {
            let y = g as f32 / 125.0;
            let points = (0..200).flat_map(|i| [i as f32 / 200.0, y + (i as f32 * 0.3).sin() * 0.01]).collect();
            assert!(board.apply("later000", "", blue, Mark::Pts { g, new: true, points }, 0.0));
            assert!(board.apply("later000", "", blue, Mark::Up { g }, 0.0));
        }
        let full = |b: &Board| {
            let mut px = Pixmap::new(size, size).unwrap();
            let marks = b.visible(0.0, None, None);
            let mut all: Vec<_> = marks.iter().flat_map(|m| m.strokes.iter().map(move |s| (s, m.color))).collect();
            all.sort_by_key(|(s, _)| s.serial);
            for (s, c) in all {
                paint_stroke(&mut px, s.points, c, 1.0, size as f32, size as f32);
            }
            px
        };

        let mut renderer = Renderer::new(None);
        let mut pixmap = Pixmap::new(size, size).unwrap();
        let frame = |r: &mut Renderer, b: &Board, px: &mut Pixmap| {
            let marks = b.visible(0.0, None, None);
            r.paint(px, &Scene { marks: &marks, provisional: &[], toolbar: None }, 1.0)
        };
        let mut frames = 1;
        while frame(&mut renderer, &board, &mut pixmap) {
            frames += 1;
            assert!(frames < 10_000, "the ink never finished");
        }
        assert!(frames > 1, "the board should be heavy enough to need several frames");
        assert_eq!(pixmap, full(&board));

        // The early stroke keeps growing: the picture catches up once it stops.
        for i in 0..5 {
            assert!(board.apply("early000", "", red, Mark::Line { g: 1, x: 0.2 + i as f32 * 0.1, y: 0.5 }, 0.0));
            board.apply("early000", "", red, Mark::Leave, 0.0);
            frame(&mut renderer, &board, &mut pixmap);
        }
        while frame(&mut renderer, &board, &mut pixmap) {}
        assert_eq!(pixmap, full(&board));
        assert!(!frame(&mut renderer, &board, &mut pixmap));
        assert_eq!(pixmap, full(&board));
    }

    #[test]
    fn paints_strokes_and_pointers_where_the_fractions_say_and_ink_never_fades() {
        let mut board = Board::default();
        let c = [0xef, 0x6f, 0x5e];
        for m in [Mark::Down { g: 1, x: 0.25, y: 0.5 }, Mark::Line { g: 1, x: 0.75, y: 0.5 }, Mark::Up { g: 1 }] {
            board.apply("someone1", "Sam", c, m, 0.0);
        }
        board.apply("other111", "Ola", c, Mark::Move { x: 0.1, y: 0.1 }, 0.0);
        let pixmap = render(&board, 0.0, None, (400, 200));
        // On the line, fully coloured; well off it, untouched.
        assert_eq!(rgba_at(&pixmap, 200, 100), (0xef, 0x6f, 0x5e, 255));
        assert_eq!(alpha_at(&pixmap, 200, 150), 0);
        assert_eq!(alpha_at(&pixmap, 50, 100), 0);
        // The arrow's tip sits at the pointer's spot (40, 20) and points down-right.
        assert!(alpha_at(&pixmap, 42, 30) > 0);
        assert_eq!(alpha_at(&pixmap, 36, 16), 0);
        // An hour later the ink is still all there; the pointers are gone.
        board.prune(3_600_000.0);
        let later = render(&board, 3_600_000.0, None, (400, 200));
        assert_eq!(rgba_at(&later, 200, 100), (0xef, 0x6f, 0x5e, 255));
        assert_eq!(alpha_at(&later, 42, 30), 0);
    }

    #[test]
    fn the_provisional_stroke_is_painted_in_the_sharers_colour() {
        let accent = [0x8f, 0xb4, 0xff];
        let pixmap = render(&Board::default(), 0.0, Some((&[0.1, 0.5, 0.9, 0.5], accent)), (200, 100));
        assert_eq!(rgba_at(&pixmap, 100, 50), (0x8f, 0xb4, 0xff, 255));
        assert_eq!(alpha_at(&pixmap, 100, 80), 0);
    }

    #[test]
    fn a_ping_springs_open_and_fades_out() {
        let mut board = Board::default();
        let c = [0x6f, 0xd3, 0xc4];
        board.apply("someone1", "", c, Mark::Ping { x: 0.5, y: 0.5 }, 0.0);
        // Grown (r = 18 at 450 ms) and opaque: ring and dot in the author's colour, the gap between clear.
        let grown = render(&board, PING_GROW_MS, None, (200, 200));
        assert_eq!(rgba_at(&grown, 100 + 18, 100), (0x6f, 0xd3, 0xc4, 255));
        assert_eq!(rgba_at(&grown, 100, 100), (0x6f, 0xd3, 0xc4, 255));
        assert_eq!(alpha_at(&grown, 100 + 11, 100), 0);
        // Early on the ring is still small.
        let early = render(&board, 0.0, None, (200, 200));
        assert_eq!(alpha_at(&early, 100 + 18, 100), 0);
        assert!(alpha_at(&early, 100 + 6, 100) > 0);
        // Fading near the end, then gone.
        let fading = render(&board, PING_MS - PING_FADE_MS / 2.0, None, (200, 200));
        let a = alpha_at(&fading, 100 + 18, 100);
        assert!(a > 0 && a < 255, "{a}");
        board.prune(PING_MS);
        let gone = render(&board, PING_MS, None, (200, 200));
        assert!(gone.data().iter().all(|&b| b == 0));
    }

    fn toolbar_pixmap(view: View) -> (Pixmap, Toolbar) {
        let mut r = Renderer::new(None);
        let bar = Toolbar::layout(view.kind, 600.0, &|s| r.measure(s));
        let mut pixmap = Pixmap::new(600, 100).unwrap();
        r.paint(&mut pixmap, &Scene { marks: &[], provisional: &[], toolbar: Some((&bar, view)) }, 1.0);
        (pixmap, bar)
    }

    fn view(kind: Kind) -> View {
        View { kind, accent: [0x8f, 0xb4, 0xff], hover: None, pressed: None, mine: true, any: true }
    }

    /// A point inside button `b`, left of its icon.
    fn inside(bar: &Toolbar, b: Button) -> (u32, u32) {
        let r = bar.buttons.iter().find(|x| x.0 == b).unwrap().1;
        ((r.x + 5.0) as u32, (r.y + r.h / 2.0) as u32)
    }

    #[test]
    fn the_toolbar_is_a_dark_pill_with_done_lit_in_the_sharers_colour() {
        let (pixmap, bar) = toolbar_pixmap(view(Kind::Pen));
        let (px, py) = ((bar.pill.x + bar.pill.w / 2.0) as u32, (bar.pill.y + 3.0) as u32);
        let (r, g, b, a) = rgba_at(&pixmap, px, py);
        assert!(a > 230 && r < 0x30 && g < 0x30 && b < 0x50, "{:?}", (r, g, b, a));
        let (dx, dy) = inside(&bar, Button::Done);
        assert_eq!(rgba_at(&pixmap, dx, dy), (0x8f, 0xb4, 0xff, 255));
        // The lamp.
        assert_eq!(rgba_at(&pixmap, (bar.pill.x + 19.0) as u32, (bar.pill.y + 22.0) as u32), (0x8f, 0xb4, 0xff, 255));
        // Nothing outside the pill but its shadow.
        assert_eq!(alpha_at(&pixmap, 5, 90), 0);
        let (ux, uy) = inside(&bar, Button::Undo);
        let idle = rgba_at(&pixmap, ux, uy);
        // Hover lights a button up; Clear all warns.
        let (hovered, _) = toolbar_pixmap(View { hover: Some(Button::Undo), ..view(Kind::Pen) });
        assert_ne!(rgba_at(&hovered, ux, uy), idle);
        let (cx, cy) = inside(&bar, Button::ClearAll);
        let (danger, _) = toolbar_pixmap(View { hover: Some(Button::ClearAll), ..view(Kind::Pen) });
        let (r, g, b, _) = rgba_at(&danger, cx, cy);
        assert!(r > g && r > b, "{:?}", (r, g, b));
        // A disabled button doesn't light up.
        let (disabled, _) = toolbar_pixmap(View { hover: Some(Button::Undo), mine: false, ..view(Kind::Pen) });
        assert_eq!(rgba_at(&disabled, ux, uy), idle);
    }

    #[test]
    fn asking_shows_only_start_drawing_lit() {
        let (pixmap, bar) = toolbar_pixmap(view(Kind::Ask));
        assert_eq!(bar.buttons.len(), 1);
        let (sx, sy) = inside(&bar, Button::Start);
        assert_eq!(rgba_at(&pixmap, sx, sy), (0x8f, 0xb4, 0xff, 255));
    }
}
