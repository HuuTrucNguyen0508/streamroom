//! The WebSocket the sharer's Streamroom tab connects to: loopback only, allowed origins only, and one
//! tab at a time (the newest; the one it replaces is told so and stops retrying).

use std::io::{self, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use polling::{Events, PollMode, Poller};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, WebSocket};

use crate::PORT;
use crate::protocol::{self, Inbound, MAX_FRAME_BYTES};

/// Close code for a tab whose place another Streamroom tab took.
pub const REPLACED: u16 = 4001;

#[derive(Debug, PartialEq)]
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
}

impl Socket {
    fn new(stream: TcpStream) -> Self {
        Socket { stream, wake: None, events: Events::with_capacity(NonZeroUsize::MIN), readable: false }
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
        self.stream.read(buffer)
    }
}

impl Write for Socket {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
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

/// Starts listening. Events arrive on `emit` from other threads.
pub fn start(config: Config, listener: TcpListener, emit: impl Fn(Event) + Send + Clone + 'static) -> Outbox {
    let current: Arc<Mutex<Option<Current>>> = Arc::default();
    let outbox = Outbox(current.clone());
    let origins = Arc::new(config.origins);
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(PORT);
    thread::spawn(move || {
        let mut next_id = 0;
        for stream in listener.incoming().flatten() {
            next_id += 1;
            let (id, current, origins, emit) = (next_id, current.clone(), origins.clone(), emit.clone());
            thread::spawn(move || serve(id, stream, port, &origins, &current, &emit));
        }
    });
    outbox
}

fn websocket_config() -> tungstenite::protocol::WebSocketConfig {
    tungstenite::protocol::WebSocketConfig::default()
        .read_buffer_size(MAX_FRAME_BYTES)
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES))
}

fn serve(
    id: u64,
    stream: TcpStream,
    port: u16,
    origins: &[String],
    current: &Mutex<Option<Current>>,
    emit: &impl Fn(Event),
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_nodelay(true);
    #[allow(clippy::result_large_err)] // tungstenite's callback type
    let check = |req: &Request, res: Response| -> Result<Response, ErrorResponse> {
        let header = |k| req.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
        let host_ok = [format!("127.0.0.1:{port}"), format!("localhost:{port}")].iter().any(|h| h == header("host"));
        let origin_ok = origins.iter().any(|o| o == header("origin"));
        if host_ok && origin_ok {
            Ok(res)
        } else {
            eprintln!(
                "Refused a connection from origin {:?} (host {:?}). Allowed: {origins:?}",
                header("origin"),
                header("host")
            );
            let mut refusal = ErrorResponse::new(Some("Origin not allowed".into()));
            *refusal.status_mut() = tungstenite::http::StatusCode::FORBIDDEN;
            Err(refusal)
        }
    };
    let Ok(mut ws) = tungstenite::accept_hdr_with_config(Socket::new(stream), check, Some(websocket_config())) else {
        return;
    };
    let (out, outgoing) = mpsc::channel();
    let socket = ws.get_mut();
    let Ok(wake) = socket.watch() else { return };
    // Bounds the close handshake and any write to a tab that stops reading.
    let _ = socket.stream.set_read_timeout(Some(Duration::from_millis(50)));
    let _ = socket.stream.set_write_timeout(Some(Duration::from_secs(1)));

    {
        // Under the lock, so Connected events arrive in the order tabs took over.
        let mut cur = current.lock().unwrap();
        if let Some(old) = cur.replace(Current { id, out, wake }) {
            old.send(Out::Replaced);
        }
        emit(Event::Connected(id));
    }
    if ws.send(Message::text(protocol::hello())).is_ok() {
        run(id, &mut ws, &outgoing, emit);
    }
    {
        let mut cur = current.lock().unwrap();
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
    use std::time::Instant;
    use tungstenite::client::IntoClientRequest;

    const ORIGIN: &str = "https://streamroom.example";

    fn server() -> (u16, Outbox, mpsc::Receiver<Event>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let tx = Arc::new(Mutex::new(tx));
        let outbox = start(Config { origins: vec![ORIGIN.into()] }, listener, move |e| {
            let _ = tx.lock().unwrap().send(e);
        });
        (port, outbox, rx)
    }

    fn connect(
        port: u16,
        origin: &str,
        host: &str,
    ) -> Result<WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>, tungstenite::Error> {
        let mut req = format!("ws://127.0.0.1:{port}/").into_client_request().unwrap();
        req.headers_mut().insert("origin", origin.parse().unwrap());
        req.headers_mut().insert("host", host.parse().unwrap());
        tungstenite::connect(req).map(|(ws, _)| ws)
    }

    fn next(rx: &mpsc::Receiver<Event>) -> Event {
        rx.recv_timeout(Duration::from_secs(5)).unwrap()
    }

    fn read_text(ws: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>) -> String {
        match ws.read().unwrap() {
            Message::Text(t) => t.to_string(),
            other => panic!("{other:?}"),
        }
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
        #[allow(irrefutable_let_patterns)] // Only TLS builds have other variants.
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
            s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            s.set_nodelay(true).unwrap();
        }
        let payload = br#"{"t":"stop","gen":7}"#;
        let mut delays = Vec::new();
        for reply in ["first", "second", "third"] {
            // Write the start of a masked text frame, then let the server settle into its read.
            ws.get_mut().write_all(&[0x81]).unwrap();
            thread::sleep(Duration::from_millis(10));
            let queued = Instant::now();
            outbox.send(id, reply.into());
            assert_eq!(read_text(&mut ws), reply);
            delays.push(queued.elapsed());
            ws.get_mut().write_all(&[0x80 | payload.len() as u8, 0, 0, 0, 0]).unwrap();
            ws.get_mut().write_all(payload).unwrap();
            assert_eq!(next(&rx), Event::Message(id, Inbound::Stop { generation: 7 }));
        }
        delays.sort_unstable();
        assert!(delays[1] < Duration::from_millis(10), "queue-to-receive timings: {delays:?}");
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
        let mut buffer = [0; 16];
        assert_eq!(socket.read(&mut buffer).unwrap_err().kind(), ErrorKind::WouldBlock);
        assert_eq!(socket.read(&mut buffer).unwrap(), 5);
        assert_eq!(&buffer[..5], b"frame");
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
        let closed = loop {
            match ws.read() {
                Ok(Message::Close(frame)) => break frame.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(_) => break None,
            }
        };
        assert_eq!(closed, Some(1008));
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
                    #[allow(irrefutable_let_patterns)] // Only TLS builds have other variants.
                    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
                        let _ = s.set_read_timeout(Some(Duration::from_millis(200)));
                    }
                    matches!(ws.read(), Ok(Message::Close(Some(f))) if u16::from(f.code) == REPLACED)
                })
                .collect();
            assert_eq!(replaced.iter().filter(|&&r| r).count(), 1);
            let id = last_connected.unwrap();
            _outbox.send(id, "you".into());
            let stayed = replaced.iter().position(|&r| !r).unwrap();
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
        let closed = loop {
            match first.read() {
                Ok(Message::Close(frame)) => break frame.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(_) => break None,
            }
        };
        assert_eq!(closed, Some(REPLACED));
        assert_eq!(next(&rx), Event::Disconnected(a));
        // Replies for the old tab go nowhere; the new one still gets its own.
        outbox.send(a, "stale".into());
        outbox.send(b, "fresh".into());
        assert_eq!(read_text(&mut second), "fresh");
    }
}
