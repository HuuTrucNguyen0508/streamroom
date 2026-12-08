//! Messages between Streamroom Glass and the sharer's Streamroom tab (src/web/rtc/glass.ts), one JSON
//! text frame each. Version 2: the tab mirrors its share's board here and Glass submits the sharer's
//! own pen strokes back to it.
//!
//! A frame of a known type with bad fields is a protocol error: the app drops the connection and
//! clears. A `mark` whose `m.t` this version doesn't know is skipped, so a newer tab can add kinds.

use serde_json::{Value, json};

use crate::board::Mark;

pub const APP: &str = "streamroom-glass";
pub const VERSION: u32 = 2;
pub const MAX_FRAME_BYTES: usize = 8192;
const MAX_NAME_CHARS: usize = 32;
/// Points in one snapshot `pts` frame.
pub const MAX_PTS_POINTS: usize = 250;
/// Gesture numbers are JavaScript integers.
const MAX_GESTURE: u64 = (1 << 53) - 1;

pub type Color = [u8; 3];

#[derive(Clone, Debug, PartialEq)]
pub enum Inbound {
    /// A monitor share started, a snapshot attempt began, or the tab (re)connected during one. Glass
    /// clears its board and keeps the pen away until `Synced`. `me` is the sharer's member id, `w`×`h`
    /// the captured picture (to find the monitor), `color` the sharer's ink colour.
    Share { generation: u32, me: String, w: u32, h: u32, color: Color },
    /// Everything on the board when this generation began has been sent.
    Synced { generation: u32 },
    /// That share stopped.
    Stop { generation: u32 },
    Mark {
        generation: u32,
        author: String,
        name: String,
        color: Color,
        mark: Mark,
        /// Desktop gesture ID on the echo of a Glass-originated down.
        glass_g: Option<u64>,
    },
    /// The sharer cleared everyone's ink.
    Wipe { generation: u32 },
    /// That member left: its pointer and pings go; its ink stays.
    Forget { generation: u32, author: String },
    /// The tab has handled Glass's gesture `g` (taken or refused).
    InkEnd { generation: u32, g: u64 },
    /// Gesture `g` was refused; it won't appear on the board.
    InkRejected { generation: u32, g: u64 },
    /// The sharer pressed "Pen on desktop" in the tab.
    Pen { generation: u32, on: bool },
}

#[derive(Debug, PartialEq)]
pub struct Malformed;

pub fn hello() -> String {
    json!({ "t": "hello", "app": APP, "v": VERSION }).to_string()
}

/// Where share `generation` is drawn: on `output`, or nowhere and why, with the monitors to pick from.
pub fn status(generation: u32, output: Result<&str, (&str, &[String])>) -> String {
    let v = match output {
        Ok(name) => json!({ "t": "status", "gen": generation, "output": name }),
        Err((why, outputs)) => {
            json!({ "t": "status", "gen": generation, "output": null, "why": why, "outputs": outputs })
        }
    };
    v.to_string()
}

/// One step of the sharer's pen on the desktop, for the tab to submit as its own ink.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ink {
    Down { g: u64, x: f32, y: f32 },
    Line { g: u64, x: f32, y: f32 },
    Up { g: u64 },
    Undo,
    Clear,
    Wipe,
}

pub fn ink(generation: u32, ink: Ink) -> String {
    let v = match ink {
        Ink::Down { g, x, y } => {
            json!({ "t": "ink", "gen": generation, "g": g, "m": { "t": "down", "x": x4(x), "y": x4(y) } })
        }
        Ink::Line { g, x, y } => {
            json!({ "t": "ink", "gen": generation, "g": g, "m": { "t": "line", "x": x4(x), "y": x4(y) } })
        }
        Ink::Up { g } => json!({ "t": "ink", "gen": generation, "g": g, "m": { "t": "up" } }),
        Ink::Undo => json!({ "t": "ink", "gen": generation, "m": { "t": "undo" } }),
        Ink::Clear => json!({ "t": "ink", "gen": generation, "m": { "t": "clear" } }),
        Ink::Wipe => json!({ "t": "ink", "gen": generation, "m": { "t": "wipe" } }),
    };
    v.to_string()
}

pub fn pen(generation: u32, on: bool) -> String {
    json!({ "t": "pen", "gen": generation, "on": on }).to_string()
}

/// A picture fraction to 4 decimals, as the browser rounds it.
pub fn round4(v: f32) -> f32 {
    ((v.clamp(0.0, 1.0) as f64 * 10_000.0).round() / 10_000.0) as f32
}

/// The shortest decimal for a rounded fraction (an f32 widened to f64 would print 0.12340000271…).
fn x4(v: f32) -> f64 {
    (round4(v) as f64 * 10_000.0).round() / 10_000.0
}

/// `Ok(None)`: a well-formed frame this version skips.
pub fn parse(frame: &str) -> Result<Option<Inbound>, Malformed> {
    if frame.len() > MAX_FRAME_BYTES {
        return Err(Malformed);
    }
    let v: Value = serde_json::from_str(frame).map_err(|_| Malformed)?;
    parse_value(&v).ok_or(Malformed)
}

fn parse_value(v: &Value) -> Option<Option<Inbound>> {
    let generation = || v.get("gen")?.as_u64().and_then(|g| u32::try_from(g).ok());
    let msg = match v.get("t")?.as_str()? {
        "share" => {
            let dim = |k| v.get(k)?.as_u64().filter(|&d| (1..=16_384).contains(&d)).map(|d| d as u32);
            Inbound::Share {
                generation: generation()?,
                me: member(v.get("me")?)?,
                w: dim("w")?,
                h: dim("h")?,
                color: color(v.get("color")?)?,
            }
        }
        "synced" => Inbound::Synced { generation: generation()? },
        "stop" => Inbound::Stop { generation: generation()? },
        "mark" => {
            let (generation, author) = (generation()?, member(v.get("a")?)?);
            let name = v.get("name")?.as_str()?.chars().take(MAX_NAME_CHARS).collect();
            let color = color(v.get("color")?)?;
            let Some(mark) = mark(v.get("m")?)? else { return Some(None) };
            let glass_g = match (&mark, v.get("glassG")) {
                (Mark::Down { .. }, Some(g)) => Some(gesture(g)?),
                _ => None,
            };
            Inbound::Mark { generation, author, name, color, mark, glass_g }
        }
        "wipe" => Inbound::Wipe { generation: generation()? },
        "forget" => Inbound::Forget { generation: generation()?, author: member(v.get("a")?)? },
        "inkEnd" => Inbound::InkEnd { generation: generation()?, g: gesture(v.get("g")?)? },
        "inkRejected" => Inbound::InkRejected { generation: generation()?, g: gesture(v.get("g")?)? },
        "pen" => Inbound::Pen { generation: generation()?, on: v.get("on")?.as_bool()? },
        _ => return None,
    };
    Some(Some(msg))
}

/// Same rule as `isMemberId` in src/shared/protocol.ts.
fn member(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    let ok = (8..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| s.to_owned())
}

fn color(v: &Value) -> Option<Color> {
    let hex = v.as_str()?.strip_prefix('#').filter(|h| h.len() == 6 && h.bytes().all(|b| b.is_ascii_hexdigit()))?;
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([byte(0)?, byte(2)?, byte(4)?])
}

fn gesture(v: &Value) -> Option<u64> {
    v.as_u64().filter(|g| (1..=MAX_GESTURE).contains(g))
}

fn fraction(v: &Value) -> Option<f32> {
    v.as_f64().filter(|n| n.is_finite()).map(|n| n.clamp(0.0, 1.0) as f32)
}

/// `Some(None)`: a kind this version doesn't know.
fn mark(v: &Value) -> Option<Option<Mark>> {
    let at = || Some((fraction(v.get("x")?)?, fraction(v.get("y")?)?));
    let g = || gesture(v.get("g")?);
    let mark = match v.get("t")?.as_str()? {
        "move" => {
            let (x, y) = at()?;
            Mark::Move { x, y }
        }
        "leave" => Mark::Leave,
        "ping" => {
            let (x, y) = at()?;
            Mark::Ping { x, y }
        }
        "down" => {
            let (x, y) = at()?;
            Mark::Down { g: g()?, x, y }
        }
        "line" => {
            let (x, y) = at()?;
            Mark::Line { g: g()?, x, y }
        }
        "up" => Mark::Up { g: g()? },
        "undo" => Mark::Undo,
        "clear" => Mark::Clear,
        "pts" => {
            let new = match v.get("n") {
                None => false,
                Some(n) => n.as_u64().filter(|&n| n == 1).map(|_| true)?,
            };
            let p = v.get("p")?.as_array()?;
            if p.is_empty() || p.len() % 2 != 0 || p.len() > MAX_PTS_POINTS * 2 {
                return None;
            }
            let points = p.iter().map(fraction).collect::<Option<Vec<f32>>>()?;
            Mark::Pts { g: g()?, new, points }
        }
        _ => return Some(None),
    };
    Some(Some(mark))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "abcDEF12_-";

    fn mark_frame(m: &str) -> String {
        format!(r##"{{"t":"mark","gen":3,"a":"{ID}","name":"Aden","color":"#f4b860","m":{m}}}"##)
    }

    fn parsed_mark(m: &str) -> Mark {
        match parse(&mark_frame(m)) {
            Ok(Some(Inbound::Mark { mark, .. })) => mark,
            other => panic!("{m}: {other:?}"),
        }
    }

    #[test]
    fn parses_each_message() {
        let ok = |s: &str| parse(s).unwrap().unwrap();
        assert_eq!(
            ok(&format!(r##"{{"t":"share","gen":3,"me":"{ID}","w":2560,"h":1072,"color":"#8FB4FF"}}"##)),
            Inbound::Share { generation: 3, me: ID.into(), w: 2560, h: 1072, color: [0x8f, 0xb4, 0xff] }
        );
        assert_eq!(ok(r#"{"t":"synced","gen":3}"#), Inbound::Synced { generation: 3 });
        assert_eq!(ok(r#"{"t":"stop","gen":3}"#), Inbound::Stop { generation: 3 });
        assert_eq!(ok(r#"{"t":"wipe","gen":3}"#), Inbound::Wipe { generation: 3 });
        assert_eq!(
            ok(&format!(r#"{{"t":"forget","gen":3,"a":"{ID}"}}"#)),
            Inbound::Forget { generation: 3, author: ID.into() }
        );
        assert_eq!(ok(r#"{"t":"inkEnd","gen":3,"g":7}"#), Inbound::InkEnd { generation: 3, g: 7 });
        assert_eq!(ok(r#"{"t":"inkRejected","gen":3,"g":7}"#), Inbound::InkRejected { generation: 3, g: 7 });
        assert_eq!(ok(r#"{"t":"pen","gen":3,"on":true}"#), Inbound::Pen { generation: 3, on: true });
        assert_eq!(
            ok(&mark_frame(r#"{"t":"line","g":2,"x":0.25,"y":1.5}"#)),
            Inbound::Mark {
                generation: 3,
                author: ID.into(),
                name: "Aden".into(),
                color: [0xf4, 0xb8, 0x60],
                mark: Mark::Line { g: 2, x: 0.25, y: 1.0 },
                glass_g: None,
            }
        );
    }

    #[test]
    fn parses_every_mark_shape() {
        assert_eq!(parsed_mark(r#"{"t":"move","x":0.1,"y":0.2}"#), Mark::Move { x: 0.1, y: 0.2 });
        assert_eq!(parsed_mark(r#"{"t":"leave"}"#), Mark::Leave);
        assert_eq!(parsed_mark(r#"{"t":"ping","x":0.1,"y":0.2}"#), Mark::Ping { x: 0.1, y: 0.2 });
        assert_eq!(parsed_mark(r#"{"t":"down","g":1,"x":0.1,"y":0.2}"#), Mark::Down { g: 1, x: 0.1, y: 0.2 });
        assert_eq!(parsed_mark(r#"{"t":"up","g":9}"#), Mark::Up { g: 9 });
        assert_eq!(parsed_mark(r#"{"t":"undo"}"#), Mark::Undo);
        assert_eq!(parsed_mark(r#"{"t":"clear"}"#), Mark::Clear);
        assert_eq!(
            parsed_mark(r#"{"t":"pts","g":4,"n":1,"p":[0.1,0.2,-1,2]}"#),
            Mark::Pts { g: 4, new: true, points: vec![0.1, 0.2, 0.0, 1.0] }
        );
        assert_eq!(
            parsed_mark(r#"{"t":"pts","g":4,"p":[0.3,0.4]}"#),
            Mark::Pts { g: 4, new: false, points: vec![0.3, 0.4] }
        );
    }

    #[test]
    fn glass_g_is_optional_and_independent_of_the_canonical_g() {
        let down = mark_frame(r#"{"t":"down","g":42,"x":0.1,"y":0.2}"#);
        let tagged = |g| format!(r#"{},"glassG":{g}}}"#, &down[..down.len() - 1]);
        assert!(matches!(parse(&down), Ok(Some(Inbound::Mark { glass_g: None, .. }))));
        assert!(matches!(
            parse(&tagged(7)),
            Ok(Some(Inbound::Mark { glass_g: Some(7), mark: Mark::Down { g: 42, .. }, .. }))
        ));
        assert_eq!(parse(&tagged(0)), Err(Malformed));
    }

    #[test]
    fn skips_marks_of_kinds_it_does_not_know() {
        assert_eq!(parse(&mark_frame(r#"{"t":"laser","x":0.1,"y":0.2}"#)), Ok(None));
        // The rest of the frame still has to be right.
        let bad_author = r##"{"t":"mark","gen":3,"a":"x","name":"A","color":"#ffffff","m":{"t":"laser"}}"##;
        assert_eq!(parse(bad_author), Err(Malformed));
    }

    #[test]
    fn rejects_bad_input() {
        for bad in [
            "",
            "not json",
            r#"{"t":"bogus"}"#,
            r##"{"t":"share","gen":1,"me":"short","w":10,"h":10,"color":"#ffffff"}"##,
            r##"{"t":"share","gen":1,"me":"abcDEF12","w":0,"h":10,"color":"#ffffff"}"##,
            r#"{"t":"share","gen":1,"me":"abcDEF12","w":10,"h":10}"#,
            r#"{"t":"stop","gen":-1}"#,
            r#"{"t":"forget","a":"abcDEF12"}"#,
            r#"{"t":"inkEnd","gen":1,"g":0}"#,
            r#"{"t":"inkEnd","gen":1,"g":1.5}"#,
            r#"{"t":"pen","gen":1,"on":1}"#,
            r##"{"t":"mark","gen":1,"a":"abcDEF12","name":"x","color":"red","m":{"t":"undo"}}"##,
            r##"{"t":"mark","gen":1,"a":"abc DEF12","name":"x","color":"#ffffff","m":{"t":"undo"}}"##,
        ] {
            assert_eq!(parse(bad), Err(Malformed), "{bad}");
        }
        for m in [
            r#"{"t":"line","x":null,"y":0}"#,
            r#"{"t":"down","x":0.1,"y":0.1}"#,
            r#"{"t":"up"}"#,
            r#"{"t":"pts","g":1,"p":[]}"#,
            r#"{"t":"pts","g":1,"p":[0.1]}"#,
            r#"{"t":"pts","g":1,"n":2,"p":[0.1,0.1]}"#,
            r#"{"t":"pts","g":1,"p":[0.1,"0.1"]}"#,
        ] {
            assert_eq!(parse(&mark_frame(m)), Err(Malformed), "{m}");
        }
        let too_many = vec!["0.5"; MAX_PTS_POINTS * 2 + 2].join(",");
        assert_eq!(parse(&mark_frame(&format!(r#"{{"t":"pts","g":1,"p":[{too_many}]}}"#))), Err(Malformed));
        let long = format!(r#"{{"t":"stop","gen":1,"pad":"{}"}}"#, "x".repeat(MAX_FRAME_BYTES));
        assert_eq!(parse(&long), Err(Malformed));
    }

    #[test]
    fn the_largest_snapshot_frame_fits() {
        // 250 points at 4 decimals, the longest name escaped as surrogate pairs, the largest numbers.
        let p = vec!["0.1234"; MAX_PTS_POINTS * 2].join(",");
        let name = "\\ud83d\\ude00".repeat(32);
        let frame = format!(
            r##"{{"t":"mark","gen":4294967295,"a":"{}","name":"{name}","color":"#ffffff","m":{{"t":"pts","g":9007199254740991,"n":1,"p":[{p}]}}}}"##,
            "x".repeat(32)
        );
        assert!(frame.len() <= MAX_FRAME_BYTES, "{}", frame.len());
        assert!(matches!(parse(&frame), Ok(Some(Inbound::Mark { mark: Mark::Pts { .. }, .. }))));
    }

    #[test]
    fn long_names_are_cut_to_32_characters() {
        let name = "é".repeat(40);
        let frame =
            format!(r##"{{"t":"mark","gen":1,"a":"{ID}","name":"{name}","color":"#ffffff","m":{{"t":"undo"}}}}"##);
        let Ok(Some(Inbound::Mark { name, .. })) = parse(&frame) else { panic!() };
        assert_eq!(name.chars().count(), 32);
    }

    #[test]
    fn builds_what_glass_sends() {
        assert_eq!(hello(), r#"{"app":"streamroom-glass","t":"hello","v":2}"#);
        assert_eq!(status(2, Ok("DP-2")), r#"{"gen":2,"output":"DP-2","t":"status"}"#);
        let outputs = ["DP-2".to_owned(), "DP-3".to_owned()];
        assert_eq!(
            status(2, Err(("ambiguous", &outputs))),
            r#"{"gen":2,"output":null,"outputs":["DP-2","DP-3"],"t":"status","why":"ambiguous"}"#
        );
        assert_eq!(
            ink(5, Ink::Down { g: 3, x: 0.123_456, y: 1.2 }),
            r#"{"g":3,"gen":5,"m":{"t":"down","x":0.1235,"y":1.0},"t":"ink"}"#
        );
        assert_eq!(
            ink(5, Ink::Line { g: 3, x: 0.1, y: 0.0 }),
            r#"{"g":3,"gen":5,"m":{"t":"line","x":0.1,"y":0.0},"t":"ink"}"#
        );
        assert_eq!(ink(5, Ink::Up { g: 3 }), r#"{"g":3,"gen":5,"m":{"t":"up"},"t":"ink"}"#);
        assert_eq!(ink(5, Ink::Undo), r#"{"gen":5,"m":{"t":"undo"},"t":"ink"}"#);
        assert_eq!(ink(5, Ink::Clear), r#"{"gen":5,"m":{"t":"clear"},"t":"ink"}"#);
        assert_eq!(ink(5, Ink::Wipe), r#"{"gen":5,"m":{"t":"wipe"},"t":"ink"}"#);
        assert_eq!(pen(5, true), r#"{"gen":5,"on":true,"t":"pen"}"#);
    }
}
