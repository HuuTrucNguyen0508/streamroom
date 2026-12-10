//! Smoke test for Streamroom Glass on Windows, run by the `glass-windows` CI job and by hand.
//!
//! It starts the release `streamroom-glass.exe`, talks to it the way a Streamroom tab does (hello, v2
//! `share`, `synced`), waits for the placed status, has a friend draw a stroke, and then checks what
//! the overlay does to the mouse from outside Glass's process: a full-screen window of this process sits
//! under the overlay, and SendInput clicks land on it or don't.
//!
//!   1. pen off: a click on the ink and one off it both reach the window below (click-through);
//!   2. pen on (Win+Alt+P): a click on the ink does NOT reach it and Glass reports an ink stroke, so
//!      step 1 can tell "let through" from "swallowed";
//!   3. Esc: the pen goes away and clicks pass through again.
//!
//! Before Glass starts, one click must reach that window, so a desktop that can't take injected input
//! (locked, or not the interactive session) fails as such rather than as Glass.
//!
//! What this can't show is the friend's ink under the click point: the overlay is left out of screen
//! capture, and a screen read or PrintWindow from here gets no pixels of it. The ink is checked by a
//! screenshot from outside Windows instead (the VM's own screen).
//!
//! Finally Glass is killed by its PID and must be gone, with its port closed. Needs a desktop session
//! (SendInput, layered windows); everything is bounded by a 60 s budget. Run it with:
//!   cargo build --release --locked --examples && target/release/examples/smoke.exe
//! `--glass <path>` names another streamroom-glass.exe; `--hold <secs>` waits after the stroke so you
//! can look at the screen.

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    eprintln!("smoke: the Glass smoke test needs Windows (SendInput, layered windows)");
    std::process::ExitCode::from(2)
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    smoke::main()
}

#[cfg(windows)]
mod smoke {
    use std::fmt::Display;
    use std::io::{BufRead, BufReader, ErrorKind};
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    use std::path::PathBuf;
    use std::process::{Child, Command, ExitCode, Stdio};
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread::{self, sleep};
    use std::time::{Duration, Instant};

    use serde_json::{Value, json};
    use tungstenite::client::IntoClientRequest;
    use tungstenite::{Message, WebSocket};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        COLOR_WINDOW, GetMonitorInfoW, HBRUSH, MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MONITORINFOEXW, MonitorFromPoint,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP, MOUSEEVENTF_LEFTDOWN,
        MOUSEEVENTF_LEFTUP, MOUSEINPUT, SendInput, VK_ESCAPE, VK_LWIN, VK_MENU,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, HWND_TOP, MSG, RegisterClassW, SWP_SHOWWINDOW,
        SetCursorPos, SetWindowPos, TranslateMessage, WM_LBUTTONDOWN, WNDCLASSW, WS_POPUP, WS_VISIBLE,
    };

    const PORT: u16 = 47291;
    const ORIGIN: &str = "http://smoke.test";
    /// The whole test, from start to the last assertion.
    const BUDGET: Duration = Duration::from_secs(60);
    const GENERATION: u32 = 1;
    const SHARER: &str = "smoke-sharer";
    const FRIEND: &str = "smoke-friend";

    /// Left-button presses the window under the overlay has seen, and where (client x, y).
    static CLICKS: AtomicU32 = AtomicU32::new(0);
    static CLICK_AT: AtomicU64 = AtomicU64::new(0);

    pub fn main() -> ExitCode {
        let mut run = Run { start: Instant::now(), ws: None, glass: None, log: Arc::default(), origin: (0, 0) };
        let result = run.all();
        // Glass's own account, for whoever reads the CI log.
        let log = run.log.lock().unwrap().join("\n");
        println!("--- streamroom-glass stderr ---\n{log}\n--- end ---");
        match result {
            Ok(()) => {
                run.say("PASS");
                ExitCode::SUCCESS
            }
            Err(why) => {
                eprintln!("SMOKE FAIL after {:.1} s: {why}", run.start.elapsed().as_secs_f32());
                ExitCode::FAILURE
            }
        }
    }

    struct Run {
        start: Instant,
        ws: Option<WebSocket<TcpStream>>,
        glass: Option<Child>,
        log: Arc<Mutex<Vec<String>>>,
        /// The primary monitor's top-left corner: the window under the overlay starts there.
        origin: (i32, i32),
    }

    /// A monitor in device pixels.
    struct Primary {
        name: String,
        left: i32,
        top: i32,
        w: i32,
        h: i32,
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Click {
        /// It must reach the window under the overlay.
        Through,
        /// It must not, and Glass must say it took it as the start of a stroke.
        Taken,
    }

    impl Run {
        fn say(&self, msg: impl Display) {
            println!("[{:5.1}s] {msg}", self.start.elapsed().as_secs_f32());
        }

        fn all(&mut self) -> Result<(), String> {
            // SAFETY: a plain call before this process has any window.
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
            let primary = primary_monitor()?;
            self.say(format!(
                "primary monitor {} {}×{} at ({}, {})",
                primary.name, primary.w, primary.h, primary.left, primary.top
            ));
            self.origin = (primary.left, primary.top);
            start_target_window(&primary)?;
            let middle = (primary.left + primary.w / 2, primary.top + primary.h / 2);
            self.click("a click before Glass starts", middle, Click::Through).map_err(|e| {
                format!(
                    "the desktop, not Glass: {e}. Injected input doesn't reach this session's windows (a locked \
                     screen, or no interactive desktop), so nothing here can say whether Glass lets clicks through."
                )
            })?;

            let (given, hold) = options()?;
            let exe = glass_exe(given)?;
            self.start_glass(&exe)?;
            self.connect()?;
            self.expect("Glass's hello", Duration::from_secs(5), |v| {
                (v["t"] == "hello" && v["app"] == "streamroom-glass" && v["v"] == 2).then_some(())
            })?;

            self.send(json!({ "t": "share", "gen": GENERATION, "me": SHARER, "w": primary.w, "h": primary.h, "color": "#8fb4ff" }))?;
            self.send(json!({ "t": "synced", "gen": GENERATION }))?;
            let placed = self
                .expect("a placed status", Duration::from_secs(15), |v| {
                    if v["t"] != "status" || v["gen"] != GENERATION || v["why"] == "configuring" {
                        return None;
                    }
                    Some(match v["output"].as_str() {
                        Some(name) => Ok(name.to_owned()),
                        None => Err(format!("Glass would not place the share on any monitor: {v}")),
                    })
                })?
                .map_err(|e| e.to_string())?;
            self.say(format!("placed on {placed}"));
            if !placed.starts_with("DISPLAY") || placed != primary.name {
                return Err(format!("Glass drew on {placed:?}, but the primary monitor is {:?}", primary.name));
            }
            // The overlay's first frame and its hotkeys go up just after the status.
            sleep(Duration::from_millis(700));

            // The ink: a friend draws a horizontal stroke through the middle of the monitor.
            self.stroke()?;
            sleep(Duration::from_millis(700) + hold);
            let at = |fx: f32, fy: f32| {
                (
                    primary.left + (fx * primary.w as f32).round() as i32,
                    primary.top + (fy * primary.h as f32).round() as i32,
                )
            };
            let on_ink = at(0.5, 0.5);
            let off_ink = at(0.5, 0.8);

            self.say("pen off: clicks must pass through");
            self.click("click on the ink, pen off", on_ink, Click::Through)?;
            self.click("click off the ink, pen off", off_ink, Click::Through)?;

            self.say("control: pen on (Win+Alt+P), the same click must be taken by Glass");
            send_input(&[key(VK_LWIN, false), key(VK_MENU, false), key(b'P' as u16, false), key(b'P' as u16, true)])?;
            send_input(&[key(VK_MENU, true), key(VK_LWIN, true)])?;
            self.expect("the pen going on after Win+Alt+P", Duration::from_secs(5), |v| {
                (v["t"] == "pen" && v["gen"] == GENERATION && v["on"] == true).then_some(())
            })?;
            sleep(Duration::from_millis(300));
            self.click("click on the ink, pen on", on_ink, Click::Taken)?;

            self.say("Esc: the pen goes away and clicks pass through again");
            send_input(&[key(VK_ESCAPE, false), key(VK_ESCAPE, true)])?;
            self.expect("the pen going off after Esc", Duration::from_secs(5), |v| {
                (v["t"] == "pen" && v["gen"] == GENERATION && v["on"] == false).then_some(())
            })?;
            sleep(Duration::from_millis(300));
            self.click("click on the ink, after Esc", on_ink, Click::Through)?;

            self.stop_glass()
        }

        fn start_glass(&mut self, exe: &PathBuf) -> Result<(), String> {
            self.say(format!("starting {} --origin {ORIGIN}", exe.display()));
            let mut child = Command::new(exe)
                .args(["--origin", ORIGIN])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("can't start {}: {e}", exe.display()))?;
            if let Some(stderr) = child.stderr.take() {
                let log = self.log.clone();
                thread::spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        log.lock().unwrap().push(line);
                    }
                });
            }
            self.glass = Some(child);
            Ok(())
        }

        fn connect(&mut self) -> Result<(), String> {
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
            let until = Instant::now() + Duration::from_secs(15);
            let stream = loop {
                if let Some(status) = self.glass.as_mut().and_then(|g| g.try_wait().ok().flatten()) {
                    return Err(format!("Glass exited right after starting ({status})"));
                }
                match TcpStream::connect_timeout(&addr, Duration::from_secs(1)) {
                    Ok(stream) => break stream,
                    Err(_) if Instant::now() < until => sleep(Duration::from_millis(200)),
                    Err(e) => return Err(format!("Glass never listened on {addr}: {e}")),
                }
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
            let mut request = format!("ws://127.0.0.1:{PORT}/").into_client_request().map_err(|e| e.to_string())?;
            request.headers_mut().insert("origin", ORIGIN.parse().map_err(|_| "bad origin header")?);
            let (ws, _) = tungstenite::client(request, stream)
                .map_err(|e| format!("Glass refused the WebSocket handshake with Origin {ORIGIN}: {e}"))?;
            // Short reads from here, so waits can check their deadline.
            let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(100)));
            self.say("connected");
            self.ws = Some(ws);
            Ok(())
        }

        fn send(&mut self, v: Value) -> Result<(), String> {
            let ws = self.ws.as_mut().ok_or("not connected")?;
            ws.send(Message::text(v.to_string())).map_err(|e| format!("sending {v} to Glass: {e}"))
        }

        /// Reads frames from Glass until `pick` takes one, or `within` (or the overall budget) runs out.
        fn expect<T>(
            &mut self,
            what: &str,
            within: Duration,
            mut pick: impl FnMut(&Value) -> Option<T>,
        ) -> Result<T, String> {
            let end = (Instant::now() + within).min(self.start + BUDGET);
            let ws = self.ws.as_mut().ok_or("not connected")?;
            loop {
                if Instant::now() >= end {
                    return Err(format!(
                        "timed out waiting for {what} ({}s step, {}s total budget)",
                        within.as_secs(),
                        BUDGET.as_secs()
                    ));
                }
                match ws.read() {
                    Ok(Message::Text(text)) => {
                        let v: Value =
                            serde_json::from_str(text.as_str()).map_err(|e| format!("Glass sent {text}: {e}"))?;
                        if let Some(found) = pick(&v) {
                            return Ok(found);
                        }
                    }
                    Ok(Message::Close(frame)) => {
                        return Err(format!("Glass closed the connection ({frame:?}) while waiting for {what}"));
                    }
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(e))
                        if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                    Err(e) => return Err(format!("the connection to Glass failed while waiting for {what}: {e}")),
                }
            }
        }

        /// A friend's stroke from 20 % to 80 % across, halfway down.
        fn stroke(&mut self) -> Result<(), String> {
            let mark = |m: Value| json!({ "t": "mark", "gen": GENERATION, "a": FRIEND, "name": "Smoke", "color": "#ff6b6b", "m": m });
            self.send(mark(json!({ "t": "down", "g": 1, "x": 0.2, "y": 0.5 })))?;
            for step in 1..=12 {
                self.send(mark(json!({ "t": "line", "g": 1, "x": 0.2 + 0.05 * step as f64, "y": 0.5 })))?;
                sleep(Duration::from_millis(10));
            }
            self.send(mark(json!({ "t": "up", "g": 1 })))?;
            self.say("friend's stroke sent");
            Ok(())
        }

        /// Left click at a screen position, then check where it went.
        fn click(&mut self, what: &str, (x, y): (i32, i32), want: Click) -> Result<(), String> {
            let before = CLICKS.load(Ordering::SeqCst);
            // SAFETY: plain call.
            if unsafe { SetCursorPos(x, y) } == 0 {
                return Err(format!("{what}: SetCursorPos({x}, {y}) failed: {}", std::io::Error::last_os_error()));
            }
            sleep(Duration::from_millis(150));
            send_input(&[mouse(MOUSEEVENTF_LEFTDOWN), mouse(MOUSEEVENTF_LEFTUP)])?;
            match want {
                Click::Through => {
                    let until = Instant::now() + Duration::from_secs(3);
                    while CLICKS.load(Ordering::SeqCst) == before {
                        if Instant::now() > until {
                            return Err(format!(
                                "{what}: the click at ({x}, {y}) never reached the window under the overlay, so Glass is not click-through there"
                            ));
                        }
                        sleep(Duration::from_millis(20));
                    }
                    let packed = CLICK_AT.load(Ordering::SeqCst);
                    let got = ((packed >> 32) as u32 as i32, packed as u32 as i32);
                    // The window under the overlay starts at the primary monitor's corner.
                    let want = (x - self.origin.0, y - self.origin.1);
                    if (got.0 - want.0).abs() > 2 || (got.1 - want.1).abs() > 2 {
                        return Err(format!("{what}: the click reached the window below at {got:?}, not at {want:?}"));
                    }
                    self.say(format!("{what}: reached the window below at client {got:?}"));
                }
                Click::Taken => {
                    self.expect(&format!("Glass to take the click for {what}"), Duration::from_secs(3), |v| {
                        (v["t"] == "ink" && v["gen"] == GENERATION && v["m"]["t"] == "down").then_some(())
                    })?;
                    sleep(Duration::from_millis(500));
                    if CLICKS.load(Ordering::SeqCst) != before {
                        return Err(format!(
                            "{what}: the click at ({x}, {y}) reached the window under the overlay although the pen is on"
                        ));
                    }
                    self.say(format!("{what}: Glass took it (ink down), nothing reached the window below"));
                }
            }
            Ok(())
        }

        /// Kills Glass by its PID and checks it is gone and its port free.
        fn stop_glass(&mut self) -> Result<(), String> {
            self.ws = None;
            let Some(mut child) = self.glass.take() else { return Ok(()) };
            let pid = child.id();
            child.kill().map_err(|e| format!("can't kill Glass (pid {pid}): {e}"))?;
            let until = Instant::now() + Duration::from_secs(5);
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        self.say(format!("Glass (pid {pid}) is gone ({status})"));
                        break;
                    }
                    Ok(None) if Instant::now() < until => sleep(Duration::from_millis(50)),
                    Ok(None) => return Err(format!("Glass (pid {pid}) still runs 5 s after being killed")),
                    Err(e) => return Err(format!("can't check on Glass (pid {pid}): {e}")),
                }
            }
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
            if TcpStream::connect_timeout(&addr, Duration::from_secs(1)).is_ok() {
                return Err(format!("something still listens on {addr} after Glass was killed"));
            }
            self.say("its port is closed");
            Ok(())
        }
    }

    impl Drop for Run {
        fn drop(&mut self) {
            if let Some(child) = self.glass.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    /// `--glass <exe>` names another streamroom-glass.exe, `--hold <secs>` waits after the stroke so
    /// someone can look at the screen.
    fn options() -> Result<(Option<PathBuf>, Duration), String> {
        let (mut exe, mut hold) = (None, Duration::ZERO);
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match (arg.as_str(), args.next()) {
                ("--glass", Some(path)) => exe = Some(PathBuf::from(path)),
                ("--hold", Some(secs)) => {
                    hold = Duration::from_secs(secs.parse().map_err(|_| "--hold takes whole seconds")?)
                }
                _ => return Err("usage: smoke [--glass <path to streamroom-glass.exe>] [--hold <seconds>]".into()),
            }
        }
        Ok((exe, hold))
    }

    fn glass_exe(given: Option<PathBuf>) -> Result<PathBuf, String> {
        let exe = match given {
            Some(exe) => exe,
            None => {
                // target/<profile>/examples/smoke.exe sits beside target/<profile>/streamroom-glass.exe.
                let me = std::env::current_exe().map_err(|e| e.to_string())?;
                me.parent().and_then(|p| p.parent()).ok_or("no parent directory")?.join("streamroom-glass.exe")
            }
        };
        if exe.is_file() {
            Ok(exe)
        } else {
            Err(format!("{} doesn't exist: build Glass first (cargo build --release)", exe.display()))
        }
    }

    fn primary_monitor() -> Result<Primary, String> {
        // SAFETY: `info` is a MONITORINFOEXW whose cbSize says so.
        unsafe {
            let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(monitor, (&raw mut info).cast::<MONITORINFO>()) == 0 {
                return Err(format!("GetMonitorInfoW failed: {}", std::io::Error::last_os_error()));
            }
            let device = &info.szDevice;
            let device =
                String::from_utf16_lossy(&device[..device.iter().position(|&c| c == 0).unwrap_or(device.len())]);
            let r = info.monitorInfo.rcMonitor;
            Ok(Primary {
                name: device.trim().trim_start_matches(r"\\.\").to_ascii_uppercase(),
                left: r.left,
                top: r.top,
                w: r.right - r.left,
                h: r.bottom - r.top,
            })
        }
    }

    unsafe extern "system" fn target_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if msg == WM_LBUTTONDOWN {
            let (x, y) = (lp as i16 as i32, (lp >> 16) as i16 as i32);
            CLICK_AT.store(((x as u32 as u64) << 32) | y as u32 as u64, Ordering::SeqCst);
            CLICKS.fetch_add(1, Ordering::SeqCst);
            return 0;
        }
        // SAFETY: the arguments Windows gave this procedure.
        unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
    }

    /// A plain window over the whole monitor, not topmost, so Glass's topmost overlay sits above it,
    /// with its own message loop. It counts the left-button presses it receives.
    fn start_target_window(m: &Primary) -> Result<(), String> {
        let (left, top, w, h) = (m.left, m.top, m.w, m.h);
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            // SAFETY: plain Win32 calls on this thread; the strings live through each call.
            unsafe {
                let instance = GetModuleHandleW(null());
                let class: Vec<u16> = "GlassSmokeTarget\0".encode_utf16().collect();
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(target_proc),
                    hInstance: instance,
                    lpszClassName: class.as_ptr(),
                    hbrBackground: (COLOR_WINDOW + 1) as usize as HBRUSH,
                    ..std::mem::zeroed()
                };
                if RegisterClassW(&wc) == 0 {
                    let _ = tx.send(Err(format!("RegisterClassW: {}", std::io::Error::last_os_error())));
                    return;
                }
                let hwnd = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    class.as_ptr(),
                    WS_POPUP | WS_VISIBLE,
                    left,
                    top,
                    w,
                    h,
                    null_mut(),
                    null_mut(),
                    instance,
                    null(),
                );
                if hwnd.is_null() {
                    let _ = tx.send(Err(format!("CreateWindowExW: {}", std::io::Error::last_os_error())));
                    return;
                }
                SetWindowPos(hwnd, HWND_TOP, left, top, w, h, SWP_SHOWWINDOW);
                let _ = tx.send(Ok(()));
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        });
        rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "the window under the overlay didn't start".to_string())?
    }

    fn key(vk: u16, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn mouse(flags: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 },
            },
        }
    }

    fn send_input(inputs: &[INPUT]) -> Result<(), String> {
        // SAFETY: `inputs` is valid for the count and size given.
        let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
        if sent as usize == inputs.len() {
            Ok(())
        } else {
            Err(format!("SendInput injected {sent} of {} events: {}", inputs.len(), std::io::Error::last_os_error()))
        }
    }
}
