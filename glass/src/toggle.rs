//! `streamroom-glass --toggle`: a keyboard shortcut runs it, and it asks the running Streamroom Glass
//! to put the pen on or away, over a Unix socket only this user can open.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

const REQUEST: &str = "toggle";
const MAX_REQUEST_BYTES: u64 = 64;

/// `$XDG_RUNTIME_DIR/streamroom-glass.sock`, if there is a runtime directory.
pub fn path() -> Option<PathBuf> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR").filter(|d| !d.is_empty())?;
    Some(PathBuf::from(dir).join("streamroom-glass.sock"))
}

/// The socket while Streamroom Glass runs; removed on drop if the path still refers to our socket.
pub struct Listener {
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl Drop for Listener {
    fn drop(&mut self) {
        if let Ok(meta) = std::fs::symlink_metadata(&self.path)
            && meta.file_type().is_socket()
            && meta.dev() == self.dev
            && meta.ino() == self.ino
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Listens at `path`, calling `on_toggle` for each same-user request from another thread.
///
/// Refuses to listen if the parent runtime directory is a symlink, owned by another user, or
/// group/world writable, or if `path` already holds a non-socket, a symlink, or a live socket.
/// A stale socket at `path` is replaced.
pub fn listen(path: &Path, on_toggle: impl Fn() + Send + 'static) -> io::Result<Listener> {
    let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("socket path {} has no parent directory", path.display()),
        ));
    };
    if path.file_name().is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("socket path {} must name a file", path.display()),
        ));
    }
    let expected_uid = current_uid();
    check_runtime_dir_for_uid(parent, expected_uid)?;
    remove_stale_socket(path)?;

    let listener = UnixListener::bind(path)?;
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.file_type().is_socket() {
        return Err(io::Error::other(format!("{} changed after bind", path.display())));
    }
    let guard = Listener { path: path.to_owned(), dev: meta.dev(), ino: meta.ino() };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            handle_connection(stream, expected_uid, &on_toggle);
        }
    });
    Ok(guard)
}

fn check_runtime_dir_for_uid(dir: &Path, expected_uid: u32) -> io::Result<()> {
    let meta = std::fs::symlink_metadata(dir)?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("runtime directory {} must not be a symlink", dir.display()),
        ));
    }
    if !ft.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("runtime directory {} is not a directory", dir.display()),
        ));
    }
    let owner = meta.uid();
    if owner != expected_uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("runtime directory {} is owned by uid {owner}, expected {expected_uid}", dir.display()),
        ));
    }
    let mode = meta.permissions().mode() & 0o7777;
    if mode & 0o022 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "runtime directory {} has insecure permissions ({mode:04o}); must not be group- or world-writable",
                dir.display()
            ),
        ));
    }
    Ok(())
}

fn remove_stale_socket(path: &Path) -> io::Result<()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let ft = meta.file_type();
    if ft.is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("refusing to use {}: path is a symlink", path.display()),
        ));
    }
    if !ft.is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("refusing to replace {}: existing path is not a socket", path.display()),
        ));
    }
    match UnixStream::connect(path) {
        Ok(_stream) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!("another instance is already listening on {}", path.display()),
        )),
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => remove_if_same_socket(path, meta.dev(), meta.ino()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io::Error::new(
            e.kind(),
            format!("refusing to replace {}: could not probe existing socket ({e})", path.display()),
        )),
    }
}

fn remove_if_same_socket(path: &Path, dev: u64, ino: u64) -> io::Result<()> {
    let current = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if current.file_type().is_socket() && current.dev() == dev && current.ino() == ino {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    } else {
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("refusing to replace {}: path changed before removal", path.display()),
        ))
    }
}

fn handle_connection(stream: UnixStream, expected_uid: u32, on_toggle: &impl Fn()) {
    if peer_uid(&stream).ok() != Some(expected_uid) {
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let mut line = String::new();
    let mut reader = BufReader::new(&stream).take(MAX_REQUEST_BYTES);
    if reader.read_line(&mut line).is_ok() && line.trim() == REQUEST {
        on_toggle();
        let _ = (&stream).write_all(b"ok\n");
    }
}

fn current_uid() -> u32 {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` takes no arguments, has no preconditions, and cannot fail.
    unsafe { geteuid() }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    #[repr(C)]
    struct Ucred {
        pid: i32,
        uid: u32,
        gid: u32,
    }

    const SOL_SOCKET: std::ffi::c_int = 1;
    const SO_PEERCRED: std::ffi::c_int = 17;

    unsafe extern "C" {
        fn getsockopt(
            sockfd: std::ffi::c_int,
            level: std::ffi::c_int,
            optname: std::ffi::c_int,
            optval: *mut std::ffi::c_void,
            optlen: *mut u32,
        ) -> std::ffi::c_int;
    }

    let mut cred = Ucred { pid: 0, uid: u32::MAX, gid: u32::MAX };
    let mut len = std::mem::size_of::<Ucred>() as u32;
    // SAFETY: `cred` is properly aligned and `len` is its exact byte size; `getsockopt` writes at most `len` bytes.
    let rc = unsafe { getsockopt(stream.as_raw_fd(), SOL_SOCKET, SO_PEERCRED, (&raw mut cred).cast(), &raw mut len) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    if len as usize != std::mem::size_of::<Ucred>() {
        return Err(io::Error::other("unexpected SO_PEERCRED length"));
    }
    Ok(cred.uid)
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly",
))]
fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    unsafe extern "C" {
        fn getpeereid(fd: std::ffi::c_int, euid: *mut u32, egid: *mut u32) -> std::ffi::c_int;
    }
    let mut euid = u32::MAX;
    let mut egid = u32::MAX;
    // SAFETY: `euid` and `egid` are valid writable `u32` pointers.
    let rc = unsafe { getpeereid(stream.as_raw_fd(), &raw mut euid, &raw mut egid) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(euid)
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly",
)))]
fn peer_uid(_stream: &UnixStream) -> io::Result<u32> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "peer credential check is unsupported on this platform"))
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
    use std::os::unix::fs::{FileTypeExt, MetadataExt, symlink};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    struct TempRuntimeDir {
        dir: PathBuf,
    }

    impl TempRuntimeDir {
        fn new(name: &str) -> Self {
            Self::with_mode(name, 0o700)
        }

        fn with_mode(name: &str, mode: u32) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("streamroom-glass-test-{}-{id}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap();
            Self { dir }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.dir.join(name)
        }
    }

    impl Drop for TempRuntimeDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn a_toggle_reaches_the_running_app_over_a_private_socket() {
        let rt = TempRuntimeDir::new("roundtrip");
        let path = rt.path("streamroom-glass.sock");
        let (tx, rx) = mpsc::channel();
        let listener = listen(&path, move || tx.send(()).unwrap()).unwrap();
        let mode = std::fs::symlink_metadata(&path).unwrap().permissions().mode() & 0o777;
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
        let rt = TempRuntimeDir::new("junk");
        let path = rt.path("streamroom-glass.sock");
        let (tx, rx) = mpsc::channel();
        let _listener = listen(&path, move || tx.send(()).unwrap()).unwrap();
        let mut s = UnixStream::connect(&path).unwrap();
        s.write_all(b"rm -rf\n").unwrap();
        drop(s);
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn regular_file_at_path_is_refused_and_not_removed() {
        let rt = TempRuntimeDir::new("regular-file");
        let path = rt.path("streamroom-glass.sock");
        std::fs::write(&path, b"do not delete").unwrap();
        assert!(listen(&path, || {}).is_err(), "regular file must be refused");
        assert_eq!(std::fs::read(&path).unwrap(), b"do not delete");
    }

    #[test]
    fn directory_at_path_is_refused_and_not_removed() {
        let rt = TempRuntimeDir::new("dir-at-path");
        let path = rt.path("streamroom-glass.sock");
        std::fs::create_dir(&path).unwrap();
        assert!(listen(&path, || {}).is_err(), "directory must be refused");
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_dir());
    }

    #[test]
    fn symlink_at_path_is_refused_and_not_followed_or_removed() {
        let rt = TempRuntimeDir::new("symlink");

        // Symlink to an existing regular file.
        let target = rt.path("target.txt");
        std::fs::write(&target, b"keep").unwrap();
        let link = rt.path("link-to-file.sock");
        symlink(&target, &link).unwrap();
        assert!(listen(&link, || {}).is_err(), "symlink to file must be refused");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");

        // Dangling symlink.
        let missing = rt.path("does-not-exist");
        let dangling = rt.path("dangling.sock");
        symlink(&missing, &dangling).unwrap();
        assert!(listen(&dangling, || {}).is_err(), "dangling symlink must be refused");
        assert!(std::fs::symlink_metadata(&dangling).unwrap().file_type().is_symlink());
        assert!(std::fs::symlink_metadata(&missing).is_err());

        // Symlink to a stale socket.
        let stale = rt.path("stale-target.sock");
        drop(UnixListener::bind(&stale).unwrap());
        let link_to_stale = rt.path("link-to-stale.sock");
        symlink(&stale, &link_to_stale).unwrap();
        assert!(listen(&link_to_stale, || {}).is_err(), "symlink to stale socket must be refused");
        assert!(std::fs::symlink_metadata(&link_to_stale).unwrap().file_type().is_symlink());
        assert!(std::fs::symlink_metadata(&stale).unwrap().file_type().is_socket());
    }

    #[test]
    fn stale_socket_is_replaced() {
        let rt = TempRuntimeDir::new("stale");
        let path = rt.path("streamroom-glass.sock");
        drop(UnixListener::bind(&path).unwrap());
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_socket());

        let (tx, rx) = mpsc::channel();
        let listener = listen(&path, move || tx.send(()).unwrap()).unwrap();
        send(&path).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(listener);
        assert!(std::fs::symlink_metadata(&path).is_err());
    }

    #[test]
    fn live_socket_is_refused_without_disturbing_the_running_listener() {
        let rt = TempRuntimeDir::new("live");
        let path = rt.path("streamroom-glass.sock");
        let (tx, rx) = mpsc::channel();
        let first = listen(&path, move || tx.send(()).unwrap()).unwrap();

        let err = listen(&path, || {}).err().expect("second listener must be refused");
        assert_eq!(err.kind(), std::io::ErrorKind::AddrInUse);
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err(), "probing must not trigger toggle");

        send(&path).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(first);
    }

    #[test]
    fn cleanup_leaves_a_replaced_path_alone() {
        let rt = TempRuntimeDir::new("replaced");

        // Replaced by a regular file.
        let file_path = rt.path("replaced-by-file.sock");
        let first = listen(&file_path, || {}).unwrap();
        std::fs::remove_file(&file_path).unwrap();
        std::fs::write(&file_path, b"new owner").unwrap();
        drop(first);
        assert_eq!(std::fs::read(&file_path).unwrap(), b"new owner");

        // Replaced by a new socket.
        let sock_path = rt.path("replaced-by-sock.sock");
        let old = listen(&sock_path, || {}).unwrap();
        std::fs::remove_file(&sock_path).unwrap();
        let (tx, rx) = mpsc::channel();
        let newer = listen(&sock_path, move || tx.send(()).unwrap()).unwrap();
        drop(old);
        assert!(std::fs::symlink_metadata(&sock_path).unwrap().file_type().is_socket());
        send(&sock_path).unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(newer);
        assert!(std::fs::symlink_metadata(&sock_path).is_err());
    }

    #[test]
    fn insecure_runtime_dir_is_refused() {
        // Group-writable directory.
        let group_w = TempRuntimeDir::with_mode("group-w", 0o770);
        let p = group_w.path("streamroom-glass.sock");
        assert!(listen(&p, || {}).is_err(), "group-writable dir must be refused");
        assert!(std::fs::symlink_metadata(&p).is_err());

        // World-writable directory.
        let world_w = TempRuntimeDir::with_mode("world-w", 0o777);
        let p = world_w.path("streamroom-glass.sock");
        assert!(listen(&p, || {}).is_err(), "world-writable dir must be refused");
        assert!(std::fs::symlink_metadata(&p).is_err());

        // Symlinked runtime directory.
        let real = TempRuntimeDir::new("real-rt");
        let holder = TempRuntimeDir::new("link-holder");
        let linked_dir = holder.path("runtime-link");
        symlink(&real.dir, &linked_dir).unwrap();
        let p = linked_dir.join("streamroom-glass.sock");
        assert!(listen(&p, || {}).is_err(), "symlinked runtime dir must be refused");
        assert!(std::fs::symlink_metadata(real.path("streamroom-glass.sock")).is_err());

        // Directory owned by another user (mode 0755, not group/world writable).
        let my_uid = std::fs::symlink_metadata(&real.dir).unwrap().uid();
        if let Ok(usr_meta) = std::fs::symlink_metadata("/usr")
            && usr_meta.uid() != my_uid
        {
            let err = listen(Path::new("/usr/streamroom-glass-never-created.sock"), || {})
                .err()
                .expect("dir owned by another uid must be refused");
            assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        }
    }

    #[test]
    fn runtime_dir_owned_by_another_uid_is_refused() {
        let rt = TempRuntimeDir::new("owner-check");
        assert!(check_runtime_dir_for_uid(&rt.dir, current_uid()).is_ok());
        let err = check_runtime_dir_for_uid(&rt.dir, current_uid().wrapping_add(1))
            .expect_err("directory owned by another uid must be refused");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn peer_credentials_match_current_user_and_reject_mismatched_uid() {
        let (mut client, server) = UnixStream::pair().unwrap();
        assert_eq!(peer_uid(&server).unwrap(), current_uid());
        client.write_all(b"toggle\n").unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();

        let (tx, rx) = mpsc::channel();
        handle_connection(server, current_uid().wrapping_add(1), &|| tx.send(()).unwrap());
        assert!(rx.try_recv().is_err(), "mismatched peer uid must not toggle");
        let mut reply = String::new();
        match client.read_to_string(&mut reply) {
            Ok(0) => {}
            Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
            other => panic!("mismatched peer uid must get no reply, got {other:?} ({reply:?})"),
        }

        let (mut client, server) = UnixStream::pair().unwrap();
        client.write_all(b"toggle\n").unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();
        handle_connection(server, current_uid(), &|| tx.send(()).unwrap());
        rx.try_recv().expect("matching peer uid must toggle");
        let mut reply = String::new();
        client.read_to_string(&mut reply).unwrap();
        assert_eq!(reply, "ok\n");
    }

    #[test]
    fn the_socket_lives_in_the_runtime_directory() {
        // Only checks the shape; the variable is the session's own.
        if let Some(p) = path() {
            assert_eq!(p.file_name().unwrap(), "streamroom-glass.sock");
        }
    }
}
