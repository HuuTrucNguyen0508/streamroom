//! `streamroom-glass --toggle`: a keyboard shortcut runs it, and it asks the running Streamroom Glass
//! to put the pen on or away, over a Unix socket only this user can open.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

const REQUEST: &str = "toggle";

/// `$XDG_RUNTIME_DIR/streamroom-glass.sock`, if there is a runtime directory.
pub fn path() -> Option<PathBuf> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR").filter(|d| !d.is_empty())?;
    Some(PathBuf::from(dir).join("streamroom-glass.sock"))
}

/// The socket while Streamroom Glass runs; the file goes when this is dropped.
pub struct Listener {
    path: PathBuf,
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Listens at `path`, calling `on_toggle` for each request from another thread. The caller already
/// holds Streamroom Glass's TCP port, so a file left at `path` is from a run that was killed.
pub fn listen(path: &Path, on_toggle: impl Fn() + Send + 'static) -> std::io::Result<Listener> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    let guard = Listener { path: path.to_owned() };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
            let mut line = String::new();
            let mut reader = BufReader::new(&stream);
            if reader.read_line(&mut line).is_ok() && line.trim() == REQUEST {
                on_toggle();
                let _ = (&stream).write_all(b"ok\n");
            }
        }
    });
    Ok(guard)
}

/// Asks the Streamroom Glass listening at `path` to toggle the pen.
pub fn send(path: &Path) -> Result<(), String> {
    let not_running = |e: std::io::Error| format!("Streamroom Glass isn't running ({}: {e})", path.display());
    let mut stream = UnixStream::connect(path).map_err(not_running)?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    stream.write_all(format!("{REQUEST}\n").as_bytes()).map_err(not_running)?;
    let mut reply = String::new();
    BufReader::new(&stream).read_line(&mut reply).map_err(not_running)?;
    if reply.trim() == "ok" { Ok(()) } else { Err("Streamroom Glass didn't answer".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("streamroom-glass-test-{}-{name}.sock", std::process::id()))
    }

    #[test]
    fn a_toggle_reaches_the_running_app_over_a_private_socket() {
        let path = temp_path("roundtrip");
        // A file left behind by a killed run doesn't get in the way.
        std::fs::write(&path, b"stale").unwrap();
        let (tx, rx) = mpsc::channel();
        let listener = listen(&path, move || tx.send(()).unwrap()).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        send(&path).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        send(&path).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(listener);
        assert!(!path.exists(), "the socket goes on exit");
        assert!(send(&path).unwrap_err().starts_with("Streamroom Glass isn't running"));
    }

    #[test]
    fn anything_else_on_the_socket_is_ignored() {
        let path = temp_path("junk");
        let (tx, rx) = mpsc::channel();
        let _listener = listen(&path, move || tx.send(()).unwrap()).unwrap();
        let mut s = UnixStream::connect(&path).unwrap();
        s.write_all(b"rm -rf\n").unwrap();
        drop(s);
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn the_socket_lives_in_the_runtime_directory() {
        // Only checks the shape; the variable is the session's own.
        if let Some(p) = path() {
            assert_eq!(p.file_name().unwrap(), "streamroom-glass.sock");
        }
    }
}
