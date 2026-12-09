//! The WebSocket the sharer's Streamroom tab connects to: loopback only, allowed origins only, and one
//! tab at a time (the newest; the one it replaces is told so and stops retrying).

use std::io::{self, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use polling::{Events, PollMode, Poller};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, WebSocket};

use crate::PORT;
use crate::protocol::{self, Inbound, MAX_FRAME_BYTES};

/// Close code for a tab whose place another Streamroom tab took.
pub const REPLACED: u16 = 4001;

/// Cap on simultaneous connection handler threads (active tab, closing tabs, and handshakes).
const MAX_CONNECTIONS: usize = 8;
/// Cap on simultaneous connections still in the WebSocket handshake.
const MAX_PENDING_HANDSHAKES: usize = 6;
/// Bound on how long a client may hold a thread during the HTTP/WebSocket handshake.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Minimum interval between repeated refusal or capacity warning lines on stderr.
const LOG_THROTTLE: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Connected(u64),
    Message(u64, Inbound),
    /// Closed, replaced, or sent something malformed: everything it drew goes.
    Disconnected(u64),
}

enum Out {
    Text(String),
    Replaced,
}

/// Wakes a socket's thread out of its blocking read when there is something to send. `pending` is
/// the truth: a wait that reports the socket readable can swallow the poller's notification.
struct Wake {
    poller: Poller,
    pending: AtomicBool,
}

impl Wake {
    fn ring(&self) {
        self.pending.store(true, Ordering::SeqCst);
        let _ = self.poller.notify();
    }
}

/// One WebSocket owns reads and writes, including tungstenite's automatic pong and close replies.
/// A pending send interrupts its next socket read with WouldBlock, preserving any partial frame.
struct Socket {
    stream: TcpStream,
    wake: Option<Arc<Wake>>,
    events: Events,
    readable: bool,
    /// While set, no read or write may run past it: the handshake's bound, however slowly a client
    /// trickles its bytes.
    deadline: Option<Instant>,
}

impl Socket {
    fn new(stream: TcpStream) -> Self {
        Socket { stream, wake: None, events: Events::with_capacity(NonZeroUsize::MIN), readable: false, deadline: None }
    }

    /// The time left before the deadline, as a socket timeout; an error once it has passed.
    fn remaining(&self) -> io::Result<Option<Duration>> {
        let Some(deadline) = self.deadline else { return Ok(None) };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() { Err(ErrorKind::TimedOut.into()) } else { Ok(Some(left)) }
    }

    fn watch(&mut self) -> io::Result<Arc<Wake>> {
        let poller = Poller::new()?;
        // SAFETY: `unwatch` deletes the stream from the poller before the stream drops.
        unsafe { poller.add_with_mode(&self.stream, polling::Event::readable(0), PollMode::Level)? };
        let wake = Arc::new(Wake { poller, pending: AtomicBool::new(false) });
        self.wake = Some(wake.clone());
        Ok(wake)
    }

    fn unwatch(&mut self) {
        if let Some(wake) = self.wake.take() {
            let _ = wake.poller.delete(&self.stream);
        }
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.unwatch();
    }
}

impl Read for Socket {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if let Some(wake) = &self.wake {
            loop {
                if wake.pending.swap(false, Ordering::SeqCst) {
                    return Err(ErrorKind::WouldBlock.into());
                }
                if std::mem::take(&mut self.readable) {
                    break;
                }
                self.events.clear();
                wake.poller.wait(&mut self.events, None)?;
                self.readable = !self.events.is_empty();
            }
        }
        if let Some(left) = self.remaining()? {
            self.stream.set_read_timeout(Some(left))?;
        }
        self.stream.read(buffer)
    }
}

impl Write for Socket {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if let Some(left) = self.remaining()? {
            self.stream.set_write_timeout(Some(left))?;
        }
        self.stream.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

struct Current {
    id: u64,
    out: Sender<Out>,
    wake: Arc<Wake>,
}

impl Current {
    fn send(&self, out: Out) {
        if self.out.send(out).is_ok() {
            self.wake.ring();
        }
    }
}

/// Sends to the connected tab, if it is still the one `id` names.
#[derive(Clone)]
pub struct Outbox(Arc<Mutex<Option<Current>>>);

impl Outbox {
    pub fn send(&self, id: u64, text: String) {
        if let Some(c) = self.0.lock().unwrap().as_ref().filter(|c| c.id == id) {
            c.send(Out::Text(text));
        }
    }
}

pub struct Config {
    pub origins: Vec<String>,
}

#[derive(Clone, Copy)]
struct Limits {
    max_total: usize,
    max_pending: usize,
    handshake_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { max_total: MAX_CONNECTIONS, max_pending: MAX_PENDING_HANDSHAKES, handshake_timeout: HANDSHAKE_TIMEOUT }
    }
}

struct Slots {
    total: AtomicUsize,
    pending: AtomicUsize,
    max_total: usize,
    max_pending: usize,
}

struct TotalGuard(Arc<Slots>);

impl Drop for TotalGuard {
    fn drop(&mut self) {
        self.0.total.fetch_sub(1, Ordering::AcqRel);
    }
}

struct PendingGuard(Arc<Slots>);

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::AcqRel);
    }
}

struct ConnGuards {
    _total: TotalGuard,
    pending: Option<PendingGuard>,
}

impl ConnGuards {
    fn handshake_done(&mut self) {
        self.pending.take();
    }
}

fn try_acquire(counter: &AtomicUsize, max: usize) -> bool {
    let mut current = counter.load(Ordering::Acquire);
    while current < max {
        match counter.compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
    false
}

impl Slots {
    fn new(max_total: usize, max_pending: usize) -> Self {
        Self { total: AtomicUsize::new(0), pending: AtomicUsize::new(0), max_total, max_pending }
    }

    fn try_reserve(self: &Arc<Self>) -> Option<ConnGuards> {
        if !try_acquire(&self.total, self.max_total) {
            return None;
        }
        let total = TotalGuard(self.clone());
        if !try_acquire(&self.pending, self.max_pending) {
            return None;
        }
        Some(ConnGuards { _total: total, pending: Some(PendingGuard(self.clone())) })
    }
}

struct LogState {
    last: Option<Instant>,
    suppressed: usize,
}

struct LogThrottle {
    state: Mutex<LogState>,
    interval: Duration,
}

impl LogThrottle {
    fn new(interval: Duration) -> Self {
        Self { state: Mutex::new(LogState { last: None, suppressed: 0 }), interval }
    }

    fn log(&self, emit: impl FnOnce(usize)) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        match s.last {
            Some(prev) if now.duration_since(prev) < self.interval => {
                s.suppressed += 1;
            }
            _ => {
                let suppressed = std::mem::take(&mut s.suppressed);
                s.last = Some(now);
                drop(s);
                emit(suppressed);
            }
        }
    }
}

struct Shared {
    current: Arc<Mutex<Option<Current>>>,
    /// Held by a tab taking over until its Connected is out, so those arrive in the order tabs took
    /// over. Only connection threads take it: `emit` can wait for the app, and the app's own sends
    /// (through `current`) must never wait behind that.
    takeover: Mutex<()>,
    origins: Vec<String>,
    slots: Arc<Slots>,
    refusal_log: LogThrottle,
    cap_log: LogThrottle,
    handshake_timeout: Duration,
}

/// Starts listening. Events arrive on `emit` from other threads.
pub fn start(config: Config, listener: TcpListener, emit: impl Fn(Event) + Send + Clone + 'static) -> Outbox {
    start_with(config, listener, Limits::default(), emit).0
}

fn start_with(
    config: Config,
    listener: TcpListener,
    limits: Limits,
    emit: impl Fn(Event) + Send + Clone + 'static,
) -> (Outbox, Arc<Slots>) {
    let current: Arc<Mutex<Option<Current>>> = Arc::default();
    let outbox = Outbox(current.clone());
    let slots = Arc::new(Slots::new(limits.max_total, limits.max_pending));
    let shared = Arc::new(Shared {
        current,
        takeover: Mutex::new(()),
        origins: config.origins,
        slots: slots.clone(),
        refusal_log: LogThrottle::new(LOG_THROTTLE),
        cap_log: LogThrottle::new(LOG_THROTTLE),
        handshake_timeout: limits.handshake_timeout,
    });
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(PORT);
    let spawned = thread::Builder::new().name("glass-accept".into()).spawn(move || {
        let mut next_id = 0;
        for stream in listener.incoming().flatten() {
            next_id += 1;
            accept_one(next_id, stream, port, &shared, &emit, |name, task| {
                thread::Builder::new().name(name).spawn(task).map(|_| ())
            });
        }
    });
    if let Err(err) = spawned {
        eprintln!("Streamroom Glass: could not start accept thread: {err}");
    }
    (outbox, slots)
}

fn accept_one<E, F>(id: u64, stream: TcpStream, port: u16, shared: &Arc<Shared>, emit: &E, spawn: F)
where
    E: Fn(Event) + Send + Clone + 'static,
    F: FnOnce(String, Box<dyn FnOnce() + Send>) -> io::Result<()>,
{
    let Some(guards) = shared.slots.try_reserve() else {
        shared.cap_log.log(|suppressed| {
            if suppressed > 0 {
                eprintln!("Refused a connection: too many concurrent connections ({suppressed} more suppressed)");
            } else {
                eprintln!("Refused a connection: too many concurrent connections");
            }
        });
        drop(stream);
        return;
    };
    let shared_conn = shared.clone();
    let emit_conn = emit.clone();
    let task: Box<dyn FnOnce() + Send> = Box::new(move || {
        serve(id, stream, port, &shared_conn, &emit_conn, guards);
    });
    if let Err(err) = spawn(format!("glass-ws-{id}"), task) {
        shared.cap_log.log(|suppressed| {
            if suppressed > 0 {
                eprintln!("Could not spawn connection thread: {err} ({suppressed} more suppressed)");
            } else {
                eprintln!("Could not spawn connection thread: {err}");
            }
        });
    }
}

fn websocket_config() -> tungstenite::protocol::WebSocketConfig {
    tungstenite::protocol::WebSocketConfig::default()
        .read_buffer_size(MAX_FRAME_BYTES)
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES))
}

fn serve(id: u64, stream: TcpStream, port: u16, shared: &Shared, emit: &impl Fn(Event), mut guards: ConnGuards) {
    let _ = stream.set_nodelay(true);
    let mut socket = Socket::new(stream);
    socket.deadline = Some(Instant::now() + shared.handshake_timeout);
    #[allow(clippy::result_large_err)] // tungstenite's callback type
    let check = |req: &Request, res: Response| -> Result<Response, ErrorResponse> {
        let header = |k| req.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
        let host_ok = [format!("127.0.0.1:{port}"), format!("localhost:{port}")].iter().any(|h| h == header("host"));
        let origin_ok = shared.origins.iter().any(|o| o == header("origin"));
        if host_ok && origin_ok {
            Ok(res)
        } else {
            shared.refusal_log.log(|suppressed| {
                if suppressed > 0 {
                    eprintln!(
                        "Refused a connection from origin {:?} (host {:?}). Allowed: {:?} ({suppressed} more suppressed)",
                        header("origin"),
                        header("host"),
                        shared.origins
                    );
                } else {
                    eprintln!(
                        "Refused a connection from origin {:?} (host {:?}). Allowed: {:?}",
                        header("origin"),
                        header("host"),
                        shared.origins
                    );
                }
            });
            let mut refusal = ErrorResponse::new(Some("Origin not allowed".into()));
            *refusal.status_mut() = tungstenite::http::StatusCode::FORBIDDEN;
            Err(refusal)
        }
    };
    let Ok(mut ws) = tungstenite::accept_hdr_with_config(socket, check, Some(websocket_config())) else {
        return;
    };
    guards.handshake_done();
    let (out, outgoing) = mpsc::channel();
    let socket = ws.get_mut();
    socket.deadline = None;
    let Ok(wake) = socket.watch() else { return };
    // Bounds the close handshake and any write to a tab that stops reading.
    let _ = socket.stream.set_read_timeout(Some(Duration::from_millis(50)));
    let _ = socket.stream.set_write_timeout(Some(Duration::from_secs(1)));

    {
        let _order = shared.takeover.lock().unwrap();
        let old = shared.current.lock().unwrap().replace(Current { id, out, wake });
        if let Some(old) = old {
            old.send(Out::Replaced);
        }
        // Outside `current`: the app may be sending while this waits for it to take events.
        emit(Event::Connected(id));
    }
    if ws.send(Message::text(protocol::hello())).is_ok() {
        run(id, &mut ws, &outgoing, emit);
    }
    {
        let mut cur = shared.current.lock().unwrap();
        if cur.as_ref().is_some_and(|c| c.id == id) {
            *cur = None;
        }
    }
    emit(Event::Disconnected(id));
}

fn run(id: u64, ws: &mut WebSocket<Socket>, outgoing: &Receiver<Out>, emit: &impl Fn(Event)) {
    loop {
        for out in outgoing.try_iter() {
            match out {
                Out::Text(text) => {
                    if ws.send(Message::text(text)).is_err() {
                        return;
                    }
                }
                Out::Replaced => {
                    close(ws, REPLACED, "replaced by another Streamroom tab");
                    return;
                }
            }
        }
        match ws.read() {
            Ok(Message::Text(text)) => match protocol::parse(&text) {
                Ok(Some(msg)) => emit(Event::Message(id, msg)),
                // A kind of mark from a newer tab.
                Ok(None) => {}
                Err(_) => {
                    close(ws, 1008, "malformed message");
                    return;
                }
            },
            Ok(Message::Close(_)) => {
                // Sends the close reply tungstenite queued.
                let _ = ws.flush();
                return;
            }
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return,
            Ok(Message::Binary(_)) => {
                close(ws, 1003, "text only");
                return;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
    }
}

fn close(ws: &mut WebSocket<Socket>, code: u16, reason: &str) {
    ws.get_mut().unwatch();
    let _ = ws.close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.to_owned().into() }));
    // Let the close frame go out before the socket drops.
    for _ in 0..20 {
        match ws.read() {
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Ok(_) => {}
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use tungstenite::client::IntoClientRequest;

    const ORIGIN: &str = "https://streamroom.example";
    const TEST_TIMEOUT: Duration = Duration::from_secs(5);

    fn server() -> (u16, Outbox, mpsc::Receiver<Event>) {
        let (port, outbox, rx, _slots) = server_with(Limits::default());
        (port, outbox, rx)
    }

    fn server_with(limits: Limits) -> (u16, Outbox, mpsc::Receiver<Event>, Arc<Slots>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let tx = Arc::new(Mutex::new(tx));
        let (outbox, slots) = start_with(Config { origins: vec![ORIGIN.into()] }, listener, limits, move |e| {
            let _ = tx.lock().unwrap().send(e);
        });
        (port, outbox, rx, slots)
    }

    fn connect(port: u16, origin: &str, host: &str) -> Result<WebSocket<TcpStream>, tungstenite::Error> {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let stream = TcpStream::connect_timeout(&addr, TEST_TIMEOUT)?;
        stream.set_read_timeout(Some(TEST_TIMEOUT))?;
        stream.set_write_timeout(Some(TEST_TIMEOUT))?;
        let mut req = format!("ws://127.0.0.1:{port}/").into_client_request().unwrap();
        req.headers_mut().insert("origin", origin.parse().unwrap());
        req.headers_mut().insert("host", host.parse().unwrap());
        tungstenite::client(req, stream).map(|(ws, _)| ws).map_err(|e| match e {
            tungstenite::HandshakeError::Failure(err) => err,
            tungstenite::HandshakeError::Interrupted(_) => tungstenite::Error::Io(ErrorKind::WouldBlock.into()),
        })
    }

    fn next(rx: &mpsc::Receiver<Event>) -> Event {
        rx.recv_timeout(TEST_TIMEOUT).unwrap()
    }

    fn read_text(ws: &mut WebSocket<TcpStream>) -> String {
        match ws.read().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("{other:?}"),
        }
    }

    fn read_close_code(ws: &mut WebSocket<TcpStream>, deadline: Duration) -> Option<u16> {
        let end = Instant::now() + deadline;
        loop {
            let remaining = end.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            ws.get_ref().set_read_timeout(Some(remaining)).unwrap();
            match ws.read() {
                Ok(Message::Close(frame)) => return frame.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(_) => return None,
            }
        }
    }

    fn wait_until(deadline: Duration, cond: impl Fn() -> bool) -> bool {
        let end = Instant::now() + deadline;
        while Instant::now() < end {
            if cond() {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        cond()
    }

    #[test]
    fn says_hello_forwards_messages_and_replies() {
        let (port, outbox, rx) = server();
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        assert_eq!(read_text(&mut ws), protocol::hello());
        let Event::Connected(id) = next(&rx) else { panic!() };
        ws.send(Message::text(r#"{"t":"stop","gen":7}"#)).unwrap();
        assert_eq!(next(&rx), Event::Message(id, Inbound::Stop { generation: 7 }));
        outbox.send(id, "reply".into());
        assert_eq!(read_text(&mut ws), "reply");
        ws.close(None).unwrap();
        assert_eq!(next(&rx), Event::Disconnected(id));
    }

    #[test]
    fn outgoing_messages_do_not_wait_for_an_incomplete_incoming_frame() {
        let (port, outbox, rx) = server();
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        assert_eq!(read_text(&mut ws), protocol::hello());
        let Event::Connected(id) = next(&rx) else { panic!() };
        ws.get_ref().set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        ws.get_ref().set_nodelay(true).unwrap();
        let payload = br#"{"t":"stop","gen":7}"#;
        for reply in ["first", "second", "third"] {
            // Write the start of a masked text frame, then let the server settle into its read.
            ws.get_mut().write_all(&[0x81]).unwrap();
            thread::sleep(Duration::from_millis(20));
            outbox.send(id, reply.into());
            // Must arrive under the bounded read timeout while the inbound frame is still incomplete.
            assert_eq!(read_text(&mut ws), reply);
            assert!(rx.try_recv().is_err(), "inbound frame should still be incomplete");
            ws.get_mut().write_all(&[0x80 | payload.len() as u8, 0, 0, 0, 0]).unwrap();
            ws.get_mut().write_all(payload).unwrap();
            assert_eq!(next(&rx), Event::Message(id, Inbound::Stop { generation: 7 }));
        }
    }

    #[test]
    fn a_queued_send_interrupts_a_read_even_with_data_waiting_and_the_data_stays() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut tab = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let mut socket = Socket::new(listener.accept().unwrap().0);
        let wake = socket.watch().unwrap();
        tab.write_all(b"frame").unwrap();
        thread::sleep(Duration::from_millis(20));
        wake.ring();
        // The reads wait on the poller with no timeout of their own, so they run where a regression
        // fails the test instead of hanging it.
        let (done, result) = mpsc::channel();
        thread::spawn(move || {
            let mut buffer = [0; 16];
            let first = socket.read(&mut buffer).map_err(|e| e.kind());
            let second = socket.read(&mut buffer).map(|n| buffer[..n].to_vec());
            let _ = done.send((first, second.ok()));
        });
        let (first, second) = result.recv_timeout(TEST_TIMEOUT).expect("the reads didn't return");
        assert_eq!(first, Err(ErrorKind::WouldBlock));
        assert_eq!(second.as_deref(), Some(&b"frame"[..]));
    }

    #[test]
    fn refuses_other_origins_and_hosts() {
        let (port, _outbox, rx) = server();
        let host = format!("127.0.0.1:{port}");
        assert!(connect(port, "https://evil.example", &host).is_err());
        assert!(connect(port, "", &host).is_err());
        // DNS rebinding: an allowed-looking page reached through some other name.
        assert!(connect(port, ORIGIN, &format!("rebind.example:{port}")).is_err());
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
        assert!(connect(port, ORIGIN, &format!("localhost:{port}")).is_ok());
    }

    #[test]
    fn a_malformed_message_drops_the_connection() {
        let (port, _outbox, rx) = server();
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        read_text(&mut ws);
        let Event::Connected(id) = next(&rx) else { panic!() };
        ws.send(Message::text("{\"t\":\"nope\"}")).unwrap();
        assert_eq!(next(&rx), Event::Disconnected(id));
        assert_eq!(read_close_code(&mut ws, TEST_TIMEOUT), Some(1008));
    }

    #[test]
    fn a_mark_of_an_unknown_kind_is_skipped_and_the_connection_stays() {
        let (port, _outbox, rx) = server();
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        read_text(&mut ws);
        let Event::Connected(id) = next(&rx) else { panic!() };
        let laser =
            r##"{"t":"mark","gen":1,"a":"abcDEF12","name":"A","color":"#ffffff","m":{"t":"laser","x":0,"y":0}}"##;
        ws.send(Message::text(laser)).unwrap();
        ws.send(Message::text(r#"{"t":"stop","gen":7}"#)).unwrap();
        assert_eq!(next(&rx), Event::Message(id, Inbound::Stop { generation: 7 }));
    }

    #[test]
    fn websocket_caps_frames_and_reassembled_messages_at_the_protocol_limit() {
        let config = websocket_config();
        assert_eq!(config.max_frame_size, Some(MAX_FRAME_BYTES));
        assert_eq!(config.max_message_size, Some(MAX_FRAME_BYTES));

        // The size in the header is enough to reject an over-limit frame without its payload.
        use std::io::Cursor;
        use tungstenite::error::CapacityError;
        use tungstenite::protocol::{
            Role,
            frame::FrameHeader,
            frame::coding::{Data, OpCode},
        };
        let mut bytes = Vec::new();
        let size = MAX_FRAME_BYTES + 1;
        let header =
            FrameHeader { opcode: OpCode::Data(Data::Text), mask: Some([1, 2, 3, 4]), ..FrameHeader::default() };
        header.format(size as u64, &mut bytes).unwrap();
        let mut ws = WebSocket::from_raw_socket(Cursor::new(bytes), Role::Server, Some(config));
        assert!(matches!(ws.read(), Err(tungstenite::Error::Capacity(CapacityError::MessageTooLong {
            size: actual, max_size: MAX_FRAME_BYTES,
        })) if actual == size));
    }

    #[test]
    fn a_full_snapshot_frame_gets_through() {
        let (port, _outbox, rx) = server();
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        read_text(&mut ws);
        let Event::Connected(id) = next(&rx) else { panic!() };
        let p = vec!["0.1234"; protocol::MAX_PTS_POINTS * 2].join(",");
        let frame = format!(
            r##"{{"t":"mark","gen":1,"a":"abcDEF12","name":"A","color":"#ffffff","m":{{"t":"pts","g":1,"n":1,"p":[{p}]}}}}"##
        );
        assert!(frame.len() > 1024);
        ws.send(Message::text(frame)).unwrap();
        assert!(matches!(next(&rx), Event::Message(i, Inbound::Mark { .. }) if i == id));
    }

    #[test]
    fn tabs_connecting_at_once_end_with_the_app_following_the_tab_that_stayed() {
        for _ in 0..8 {
            let (port, _outbox, rx) = server();
            let host = format!("127.0.0.1:{port}");
            let tabs: Vec<_> = (0..2)
                .map(|_| {
                    let host = host.clone();
                    thread::spawn(move || {
                        let mut ws = connect(port, ORIGIN, &host).unwrap();
                        read_text(&mut ws);
                        ws
                    })
                })
                .collect();
            let mut tabs: Vec<_> = tabs.into_iter().map(|t| t.join().unwrap()).collect();
            let mut last_connected = None;
            while let Ok(e) = rx.recv_timeout(Duration::from_millis(300)) {
                if let Event::Connected(id) = e {
                    last_connected = Some(id);
                }
            }
            // Exactly one tab was replaced; the app's tab is the other one, which still gets replies.
            let replaced: Vec<bool> = tabs
                .iter_mut()
                .map(|ws| {
                    ws.get_ref().set_read_timeout(Some(Duration::from_millis(200))).unwrap();
                    matches!(ws.read(), Ok(Message::Close(Some(f))) if u16::from(f.code) == REPLACED)
                })
                .collect();
            assert_eq!(replaced.iter().filter(|&&r| r).count(), 1);
            let id = last_connected.unwrap();
            _outbox.send(id, "you".into());
            let stayed = replaced.iter().position(|&r| !r).unwrap();
            tabs[stayed].get_ref().set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
            assert_eq!(read_text(&mut tabs[stayed]), "you");
        }
    }

    #[test]
    fn the_newest_tab_wins_and_the_old_one_is_told() {
        let (port, outbox, rx) = server();
        let host = format!("127.0.0.1:{port}");
        let mut first = connect(port, ORIGIN, &host).unwrap();
        read_text(&mut first);
        let Event::Connected(a) = next(&rx) else { panic!() };
        let mut second = connect(port, ORIGIN, &host).unwrap();
        read_text(&mut second);
        let Event::Connected(b) = next(&rx) else { panic!() };
        assert_eq!(read_close_code(&mut first, TEST_TIMEOUT), Some(REPLACED));
        assert_eq!(next(&rx), Event::Disconnected(a));
        // Replies for the old tab go nowhere; the new one still gets its own.
        outbox.send(a, "stale".into());
        outbox.send(b, "fresh".into());
        assert_eq!(read_text(&mut second), "fresh");
    }

    #[test]
    fn caps_concurrent_pending_handshakes_and_recovers_when_slots_free() {
        let (port, _outbox, rx, slots) = server_with(Limits::default());
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut idle: Vec<TcpStream> = (0..MAX_PENDING_HANDSHAKES).map(|_| TcpStream::connect(addr).unwrap()).collect();
        assert!(wait_until(TEST_TIMEOUT, || slots.pending.load(Ordering::Acquire) == MAX_PENDING_HANDSHAKES));

        // Excess connections are closed immediately without waiting for the 5 s handshake timeout.
        let mut extra = TcpStream::connect_timeout(&addr, TEST_TIMEOUT).unwrap();
        extra.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let mut buf = [0u8; 1];
        match extra.read(&mut buf) {
            Ok(0) => {}
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {}
            other => panic!("expected immediate rejection over pending cap, got {other:?}"),
        }
        assert!(slots.pending.load(Ordering::Acquire) <= MAX_PENDING_HANDSHAKES);

        // Dropping one idle client frees a pending slot for a legitimate tab.
        drop(idle.pop());
        assert!(wait_until(TEST_TIMEOUT, || slots.pending.load(Ordering::Acquire) < MAX_PENDING_HANDSHAKES));
        let mut ws = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        assert_eq!(read_text(&mut ws), protocol::hello());
        assert!(matches!(next(&rx), Event::Connected(_)));
        // Once upgraded, the live tab no longer occupies a pending handshake slot.
        assert!(wait_until(TEST_TIMEOUT, || slots.pending.load(Ordering::Acquire) == MAX_PENDING_HANDSHAKES - 1));
    }

    #[test]
    fn the_app_can_send_while_a_takeover_waits_for_it_to_take_events() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Room for one event, like a full inbox the app hasn't drained yet.
        let (tx, rx) = mpsc::sync_channel(1);
        let config = Config { origins: vec![ORIGIN.into()] };
        let (outbox, _slots) = start_with(config, listener, Limits::default(), move |e| {
            let _ = tx.send(e);
        });
        let host = format!("127.0.0.1:{port}");
        let mut first = connect(port, ORIGIN, &host).unwrap();
        assert_eq!(read_text(&mut first), protocol::hello());
        // Connected(1) fills the inbox. The second tab's Connected(2) waits for room.
        let mut second = connect(port, ORIGIN, &host).unwrap();
        assert_eq!(read_close_code(&mut first, TEST_TIMEOUT), Some(REPLACED));

        // The app sends before it takes any event, as its window thread may.
        let (done, sent) = mpsc::channel();
        let app = outbox.clone();
        thread::spawn(move || {
            app.send(1, "stale".into());
            app.send(2, "fresh".into());
            let _ = done.send(());
        });
        assert!(sent.recv_timeout(TEST_TIMEOUT).is_ok(), "the app's send waited for the takeover");

        let mut events = Vec::new();
        while events.len() < 3 {
            events.push(rx.recv_timeout(TEST_TIMEOUT).unwrap());
        }
        assert_eq!(events[0], Event::Connected(1));
        assert!(events.contains(&Event::Connected(2)) && events.contains(&Event::Disconnected(1)));
        assert_eq!(read_text(&mut second), protocol::hello());
        assert_eq!(read_text(&mut second), "fresh");
    }

    #[test]
    fn caps_total_connections_including_active_tabs() {
        let limits = Limits { max_total: 2, max_pending: 2, handshake_timeout: HANDSHAKE_TIMEOUT };
        let (port, _outbox, rx, slots) = server_with(limits);
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut active = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        assert_eq!(read_text(&mut active), protocol::hello());
        assert!(matches!(next(&rx), Event::Connected(_)));
        let pending = TcpStream::connect(addr).unwrap();
        assert!(wait_until(TEST_TIMEOUT, || slots.total.load(Ordering::Acquire) == 2));

        // Total is at cap (1 active + 1 pending), so a 3rd connection is dropped immediately.
        let mut extra = TcpStream::connect_timeout(&addr, TEST_TIMEOUT).unwrap();
        extra.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let mut buf = [0u8; 1];
        match extra.read(&mut buf) {
            Ok(0) => {}
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {}
            other => panic!("expected immediate rejection over total cap, got {other:?}"),
        }
        assert_eq!(slots.total.load(Ordering::Acquire), 2);

        drop(pending);
        assert!(wait_until(TEST_TIMEOUT, || slots.total.load(Ordering::Acquire) == 1));
        let mut replacement = connect(port, ORIGIN, &format!("127.0.0.1:{port}")).unwrap();
        assert_eq!(read_text(&mut replacement), protocol::hello());
    }

    #[test]
    fn handshake_timeout_releases_idle_slots_and_default_is_five_seconds() {
        assert_eq!(Limits::default().handshake_timeout, Duration::from_secs(5));
        let limits = Limits { max_total: 2, max_pending: 1, handshake_timeout: Duration::from_millis(150) };
        let (port, _outbox, _rx, slots) = server_with(limits);
        let _idle = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
        assert!(wait_until(TEST_TIMEOUT, || slots.pending.load(Ordering::Acquire) == 1));
        assert!(wait_until(Duration::from_secs(2), || {
            slots.pending.load(Ordering::Acquire) == 0 && slots.total.load(Ordering::Acquire) == 0
        }));
    }

    #[test]
    fn the_handshake_bound_holds_however_slowly_a_client_sends() {
        let limits = Limits { max_total: 2, max_pending: 1, handshake_timeout: Duration::from_millis(300) };
        let (port, _outbox, _rx, slots) = server_with(limits);
        let mut slow = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
        slow.write_all(b"GET / HTTP/1.1\r\nX-Slow: ").unwrap();
        let started = Instant::now();
        let trickle = thread::spawn(move || {
            // A byte every 50 ms, each well inside any per-read timeout.
            while started.elapsed() < Duration::from_secs(2) && slow.write_all(b"a").is_ok() {
                thread::sleep(Duration::from_millis(50));
            }
        });
        assert!(wait_until(TEST_TIMEOUT, || slots.pending.load(Ordering::Acquire) == 1));
        assert!(wait_until(Duration::from_millis(1500), || {
            slots.pending.load(Ordering::Acquire) == 0 && slots.total.load(Ordering::Acquire) == 0
        }));
        assert!(started.elapsed() < Duration::from_secs(2), "released only once the client stopped");
        trickle.join().unwrap();
    }

    #[test]
    fn failed_thread_spawn_releases_slots_and_keeps_accepting() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let tx = Arc::new(Mutex::new(tx));
        let emit = move |e| {
            let _ = tx.lock().unwrap().send(e);
        };
        let slots = Arc::new(Slots::new(2, 2));
        let shared = Arc::new(Shared {
            current: Arc::default(),
            takeover: Mutex::new(()),
            origins: vec![ORIGIN.into()],
            slots: slots.clone(),
            refusal_log: LogThrottle::new(LOG_THROTTLE),
            cap_log: LogThrottle::new(LOG_THROTTLE),
            handshake_timeout: HANDSHAKE_TIMEOUT,
        });

        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut first_client = TcpStream::connect(addr).unwrap();
        let (first_server, _) = listener.accept().unwrap();
        accept_one(1, first_server, port, &shared, &emit, |_name, _task| {
            Err(io::Error::new(ErrorKind::WouldBlock, "simulated spawn failure"))
        });
        assert_eq!(slots.total.load(Ordering::Acquire), 0);
        assert_eq!(slots.pending.load(Ordering::Acquire), 0);
        first_client.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        let mut buf = [0u8; 1];
        match first_client.read(&mut buf) {
            Ok(0) => {}
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => {}
            other => panic!("expected dropped socket after spawn failure, got {other:?}"),
        }

        // The next connection is still accepted and served normally.
        let host = format!("127.0.0.1:{port}");
        let client_handle = thread::spawn(move || connect(port, ORIGIN, &host));
        let (second_server, _) = listener.accept().unwrap();
        accept_one(2, second_server, port, &shared, &emit, |name, task| {
            thread::Builder::new().name(name).spawn(task).map(|_| ())
        });
        let mut ws = client_handle.join().unwrap().unwrap();
        assert_eq!(read_text(&mut ws), protocol::hello());
        assert!(matches!(next(&rx), Event::Connected(2)));
    }
}
