//! Streamroom Glass: draws the pointers, pings and ink from a Streamroom call on the real desktop of
//! the person sharing their screen, and lets them draw there too. Their Streamroom tab and Glass talk
//! over a loopback WebSocket.

#[cfg(any(target_os = "linux", windows))]
mod app;
mod board;
#[cfg(any(target_os = "linux", windows))]
mod inbox;
mod monitor;
#[cfg(any(windows, test))]
mod overlay;
mod protocol;
mod render;
#[cfg(any(target_os = "linux", windows))]
mod server;
#[cfg(unix)]
mod toggle;
mod toolbar;
#[cfg(target_os = "linux")]
mod wayland;
#[cfg(windows)]
mod win;

use std::net::TcpListener;
use std::process::ExitCode;

const PORT: u16 = 47291;
#[cfg(not(windows))]
const USAGE: &str = "\
Usage: streamroom-glass --origin <url> [--origin <url>...] [--output <name>]
       streamroom-glass --toggle

Draws everyone's pointers and ink from a Streamroom call on the screen you share, and gives you a
pen to draw on it. Turn on \"Show marks on my desktop\" on your own share in Streamroom, then run this.

  --origin <url>   The Streamroom address you use, exactly as in the address bar, without a path,
                   for example https://streamroom.example.com. Only pages there may connect.
  --output <name>  The monitor you share, when two of them have the same shape (e.g. DP-1).
  --toggle         Put the pen on or away in the Streamroom Glass that is running. Bind it to a key.
  -h, --help       Show this help.
  -V, --version    Show the version.";
#[cfg(windows)]
const USAGE: &str = "\
Usage: streamroom-glass --origin <url> [--origin <url>...] [--output <name>]

Draws everyone's pointers and ink from a Streamroom call on the screen you share, and gives you a
pen to draw on it. Turn on \"Show marks on my desktop\" on your own share in Streamroom, then run this.
Win+Alt+P puts the pen on or away while your marks show; Esc puts it away. Ctrl+C stops Glass.

  --origin <url>   The Streamroom address you use, exactly as in the address bar, without a path,
                   for example https://streamroom.example.com. Only pages there may connect.
  --output <name>  The monitor you share, when two of them have the same shape (e.g. DISPLAY2).
  -h, --help       Show this help.
  -V, --version    Show the version.";

fn main() -> ExitCode {
    let mut origins = Vec::new();
    let mut output = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--origin" => match args.next().as_deref().map(normalize_origin) {
                Some(Ok(origin)) => origins.push(origin),
                Some(Err(e)) => return fail(&e),
                None => return fail("--origin needs a URL"),
            },
            "--output" => match args.next() {
                Some(name) => output = Some(name),
                None => return fail("--output needs a monitor name"),
            },
            "-h" | "--help" => {
                println!("{USAGE}");
                return ExitCode::SUCCESS;
            }
            "--toggle" => return toggle(),
            "-V" | "--version" => {
                println!("streamroom-glass {}", env!("CARGO_PKG_VERSION"));
                return ExitCode::SUCCESS;
            }
            other => return fail(&format!("unknown argument {other:?}")),
        }
    }
    if origins.is_empty() {
        return fail("give the Streamroom address with --origin");
    }
    let listener = match listen(PORT) {
        Ok(l) => l,
        Err(e) => {
            return error(&format!("can't listen on 127.0.0.1:{PORT}: {e} (is Streamroom Glass already running?)"));
        }
    };
    eprintln!("Streamroom Glass is listening on 127.0.0.1:{PORT} for {}", origins.join(", "));
    match run(listener, origins, output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => error(&e),
    }
}

#[cfg(unix)]
fn toggle() -> ExitCode {
    let Some(path) = toggle::path() else { return fail("--toggle needs XDG_RUNTIME_DIR, which isn't set") };
    match toggle::send(&path) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("streamroom-glass: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(windows)]
fn toggle() -> ExitCode {
    eprintln!("streamroom-glass: on Windows, press Win+Alt+P to put the pen on or away");
    ExitCode::FAILURE
}

#[cfg(not(any(unix, windows)))]
fn toggle() -> ExitCode {
    fail("--toggle isn't available on this system yet")
}

#[cfg(not(windows))]
fn listen(port: u16) -> std::io::Result<TcpListener> {
    TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
}

#[cfg(windows)]
use win::listen;

#[cfg(target_os = "linux")]
fn run(listener: TcpListener, origins: Vec<String>, output: Option<String>) -> Result<(), String> {
    wayland::run(listener, origins, output)
}

#[cfg(windows)]
fn run(listener: TcpListener, origins: Vec<String>, output: Option<String>) -> Result<(), String> {
    win::run(listener, origins, output)
}

#[cfg(not(any(target_os = "linux", windows)))]
fn run(_: TcpListener, _: Vec<String>, _: Option<String>) -> Result<(), String> {
    Err("this build has no overlay for this system yet".into())
}

/// A mistake in how Glass was started: the error, then how to start it.
fn fail(message: &str) -> ExitCode {
    eprintln!("streamroom-glass: {message}\n\n{USAGE}");
    ExitCode::FAILURE
}

/// Glass started fine but couldn't go on: the error alone.
fn error(message: &str) -> ExitCode {
    eprintln!("streamroom-glass: {message}");
    ExitCode::FAILURE
}

/// Browsers send `Origin` as scheme://host[:port], lowercase, no trailing slash.
fn normalize_origin(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/').to_ascii_lowercase();
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"));
    match rest {
        Some(host) if !host.is_empty() && !host.contains(['/', '?', '#', '@', ' ']) => Ok(url),
        _ => Err(format!("{url:?} isn't an origin like https://streamroom.example.com")),
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_origin;

    #[test]
    fn origins_are_written_the_way_browsers_send_them() {
        assert_eq!(normalize_origin("https://Streamroom.Example.com/").unwrap(), "https://streamroom.example.com");
        assert_eq!(normalize_origin("http://localhost:5173").unwrap(), "http://localhost:5173");
        assert!(normalize_origin("https://streamroom.example.com/r/abc").is_err());
        assert!(normalize_origin("streamroom.example.com").is_err());
        assert!(normalize_origin("https://").is_err());
    }
}
