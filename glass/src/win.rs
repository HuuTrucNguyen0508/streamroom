//! The overlay on Windows: two layered, topmost windows on the shared monitor that never take the
//! foreground. The ink window covers the monitor and lets every click through unless the pen is on;
//! the bar window holds "Start drawing" while Glass asks. Esc and Win+Alt+P are global hotkeys,
//! registered only while they mean something. Both windows are left out of screen capture, so the
//! share's viewers see the marks once, in their own layer.
//!
//! Input fails closed: the windows take more only once the pixels that show it are up, and when a
//! native call fails the overlay comes down, handing the mouse, Esc and Win+Alt+P back to the desktop
//! before the tab hears the pen is off, and only then that nothing is placed.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io::{self, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::io::{AsRawSocket, FromRawSocket, OwnedSocket, RawSocket};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use tiny_skia::{Color, Pixmap};
use windows_sys::Win32::Foundation::{
    FALSE, GetLastError, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, SetLastError, TRUE,
    WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM,
};
use windows_sys::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, CreateCompatibleDC,
    CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors, GetMonitorInfoW, HBITMAP, HDC,
    HGDIOBJ, HMONITOR, MONITORINFO, MONITORINFOEXW, SelectObject,
};
use windows_sys::Win32::Networking::WinSock as ws;
use windows_sys::Win32::System::Console::{
    ENABLE_EXTENDED_FLAGS, ENABLE_QUICK_EDIT_MODE, GetConsoleMode, GetStdHandle, STD_INPUT_HANDLE,
    SetConsoleCtrlHandler, SetConsoleMode,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent};
use windows_sys::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows_sys::Win32::UI::HiDpi::{
    AreDpiAwarenessContextsEqual, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, GetDpiForWindow,
    GetThreadDpiAwarenessContext, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MOD_ALT, MOD_NOREPEAT, MOD_WIN, RegisterHotKey, ReleaseCapture, SetCapture, TME_LEAVE, TRACKMOUSEEVENT,
    TrackMouseEvent, UnregisterHotKey, VK_ESCAPE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EVENT_SYSTEM_FOREGROUND, GWL_EXSTYLE,
    GetWindowLongPtrW, HTCLIENT, HWND_TOPMOST, IDC_ARROW, IDC_CROSS, IDC_HAND, IsWindowVisible, KillTimer, LoadCursorW,
    MA_NOACTIVATE, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE, PeekMessageW, PostMessageW,
    PostQuitMessage, QS_ALLINPUT, RegisterClassW, SW_HIDE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SetCursor, SetTimer, SetWindowDisplayAffinity, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, TranslateMessage, ULW_ALPHA, UpdateLayeredWindow, WDA_EXCLUDEFROMCAPTURE,
    WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_CAPTURECHANGED, WM_CLOSE, WM_DISPLAYCHANGE, WM_DPICHANGED,
    WM_HOTKEY, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_QUIT, WM_SETCURSOR, WM_TIMER,
    WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

use crate::app::{App, Pen, Pointer, Target};
use crate::inbox::Inbox;
use crate::monitor::Output;
use crate::overlay::{self, Capture, Cursor};
use crate::protocol::Inbound;
use crate::render::{self, Renderer, Scene};
use crate::server::{self, Event, Outbox};
use crate::toolbar::Toolbar;

const CLASS: &str = "StreamroomGlass";
/// In Win32_UI_Controls, which Glass otherwise doesn't need.
const WM_MOUSELEAVE: u32 = 0x02A3;
/// The left button is down, in a mouse message's wParam.
const MK_LBUTTON: usize = 0x0001;
const ERROR_HOTKEY_NOT_REGISTERED: i32 = 1419;
const HOTKEY_ESC: i32 = 1;
const HOTKEY_TOGGLE: i32 = 2;
/// The next frame, or something the app has due.
const TIMER: usize = 1;
/// Server events waiting for the window thread, at most (see `Inbox`).
const INBOX: usize = 256;
/// Server events handled in one turn of the message loop, which takes one message between turns.
const BATCH: usize = 64;
/// The longest the loop sleeps without looking at the inbox, should a wake-up have gone missing.
const WAKE_MS: u32 = 1_000;
/// After Windows wouldn't let go of a hotkey: how soon to try again, and how long to keep trying
/// before Glass quits, which lets go of everything.
const RELEASE_RETRY_MS: f64 = 250.0;
const RELEASE_GIVE_UP_MS: f64 = 2_000.0;

/// The hidden window that owns the loop, for the console's Ctrl+C handler.
static HIDDEN: AtomicUsize = AtomicUsize::new(0);
/// Server events are waiting, as far as the window thread has seen. Set by the server's threads, and
/// cleared only by the window thread once it finds the inbox empty: a wake-up that goes missing
/// can't strand an event.
static PENDING: AtomicBool = AtomicBool::new(false);
/// The event that wakes the loop for PENDING.
static WAKE: AtomicUsize = AtomicUsize::new(0);
/// Counts the mouse captures Glass has set, so a capture's loss is told from an older one's.
static CAPTURES: AtomicU64 = AtomicU64::new(0);
/// The `lose-release` fault has dropped its release.
static LOST_RELEASE: AtomicBool = AtomicBool::new(false);

thread_local! {
    static GLASS: RefCell<Option<Glass>> = const { RefCell::new(None) };
    /// Messages waiting for Glass. Windows calls the window procedure again from inside the calls
    /// Glass makes (SetWindowPos, ReleaseCapture, DestroyWindow), so those wait here until it returns.
    static NOTES: RefCell<VecDeque<Note>> = const { RefCell::new(VecDeque::new()) };
    /// The cursor over Glass's windows, for WM_SETCURSOR, which can't wait.
    static CURSOR: Cell<Option<Cursor>> = const { Cell::new(None) };
}

enum Note {
    Server,
    Hotkey(i32),
    Timer,
    Displays,
    Foreground,
    Quit,
    Mouse(HWND, Mouse),
}

#[derive(Clone, Copy, PartialEq)]
enum Mouse {
    /// With whether the left button is still down.
    Move(i32, i32, bool),
    Down(i32, i32),
    Up(i32, i32),
    Leave,
    /// With the capture that was current when Windows said so.
    CaptureLost(u64),
}

/// Glass's console lines go out from a thread of their own: a console slow to take them, or a full
/// stderr pipe, must never hold up the thread that hands input back to the desktop. Past a backlog,
/// lines are dropped.
macro_rules! log {
    ($($arg:tt)*) => { log_line(Line::Text(format!($($arg)*))) };
}

enum Line {
    Text(String),
    Flush(SyncSender<()>),
}

fn log_line(line: Line) {
    static LOG: OnceLock<Option<SyncSender<Line>>> = OnceLock::new();
    let log = LOG.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<Line>(64);
        let writer = move || {
            for line in rx {
                match line {
                    Line::Text(text) => {
                        let _ = writeln!(io::stderr(), "{text}");
                    }
                    Line::Flush(done) => {
                        let _ = done.send(());
                    }
                }
            }
        };
        thread::Builder::new().name("log".into()).spawn(writer).ok()?;
        Some(tx)
    });
    if let Some(log) = log {
        let _ = log.try_send(line);
    }
}

/// Gives the lines logged so far a moment to go out before the process ends.
fn flush_log() {
    let (done, wait) = mpsc::sync_channel(1);
    log_line(Line::Flush(done));
    let _ = wait.recv_timeout(Duration::from_secs(1));
}

/// Makes the native step `step` fail on purpose, for checking failure paths by hand: the
/// `fault-injection` build reads a comma-separated list of steps from GLASS_FAULT. Release builds
/// leave the feature off, and then nothing fails on purpose.
#[cfg(feature = "fault-injection")]
fn fault(step: &str) -> bool {
    std::env::var("GLASS_FAULT").is_ok_and(|f| f.split(',').any(|s| s.trim() == step))
}

#[cfg(not(feature = "fault-injection"))]
fn fault(_: &str) -> bool {
    false
}

pub fn run(listener: TcpListener, origins: Vec<String>, wanted: Option<String>) -> Result<(), String> {
    // SAFETY: plain Win32 calls on this thread; every pointer passed lives through the call.
    let (instance, hidden, hook, hook_failed) = unsafe {
        // Before any window: positions and sizes in device pixels on every monitor. Without that,
        // Windows would scale the overlay and the clicks it takes, and they'd miss each other.
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0 {
            let why = io::Error::last_os_error();
            if AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
                == 0
            {
                return Err(format!("Can't work in each monitor's own pixels (per-monitor DPI awareness): {why}"));
            }
        }
        quiet_console();
        let instance = GetModuleHandleW(null());
        let class = wide(CLASS);
        let wc = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class.as_ptr(),
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            ..std::mem::zeroed()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(format!("Can't register the overlay's window class: {}", io::Error::last_os_error()));
        }
        // A top-level window that is never shown, unlike a message-only one, hears about monitor changes.
        let title = wide("Streamroom Glass");
        let hidden = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            class.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            instance,
            null(),
        );
        if hidden.is_null() {
            return Err(format!("Can't make the overlay's window: {}", io::Error::last_os_error()));
        }
        HIDDEN.store(hidden as usize, Ordering::SeqCst);
        SetConsoleCtrlHandler(Some(on_console_close), TRUE);
        let hook = if fault("hook") {
            null_mut()
        } else {
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                null_mut(),
                Some(on_foreground),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
        };
        let hook_failed = hook.is_null().then(io::Error::last_os_error);
        (instance, hidden, hook, hook_failed)
    };

    // SAFETY: a manual-reset event, never closed: the server's threads may set it until the process ends.
    let wake = unsafe { CreateEventW(null(), TRUE, FALSE, null()) };
    if wake.is_null() {
        return Err(format!("Can't make the overlay's wake-up event: {}", io::Error::last_os_error()));
    }
    WAKE.store(wake as usize, Ordering::SeqCst);
    let inbox = Arc::new(Inbox::new(INBOX));
    let sender = inbox.clone();
    let outbox = server::start(server::Config { origins }, listener, move |e| {
        if sender.push(e) {
            wake_window();
        }
    });
    let mut glass = Glass {
        app: App::new(wanted.map(|w| overlay::monitor_name(&w))),
        renderer: Renderer::new(render::system_font()),
        outbox,
        inbox: inbox.clone(),
        instance,
        hidden,
        monitors: Vec::new(),
        printed: String::new(),
        overlay: None,
        hotkeys: Hotkeys::default(),
        timer: None,
        dirty: false,
        last_paint: None,
        started: Instant::now(),
        pointer: Mouse::Leave,
        pressed: None,
        tracking: None,
        retry: None,
        failures: 0,
        pen: hook_failed.is_none(),
        exit: None,
        quitting: false,
    };
    match hook_failed {
        // The mouse and keyboard Windows gives every program.
        None => glass.app.set_seat(true, true, 0.0),
        // Esc is everyone's while the pen is on; without hearing that another program came to the
        // front, Glass couldn't give it back.
        Some(why) => log!(
            "The pen is off for this run: Glass can't tell when another program comes to the front ({why}). Marks still show."
        ),
    }
    GLASS.with(|g| *g.borrow_mut() = Some(glass));
    deliver(Note::Displays);

    // One message, then a batch of server events if any are waiting, in turn: neither a flood from the
    // tab nor a stream of input holds up the other. Only with nothing to do does the loop sleep.
    // SAFETY: a message loop; `msg` and `wake` outlive each call.
    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        let mut ticked = Instant::now();
        loop {
            let waited = (!PENDING.load(Ordering::SeqCst))
                .then(|| MsgWaitForMultipleObjectsEx(1, &wake, WAKE_MS, QS_ALLINPUT, MWMO_INPUTAVAILABLE));
            let woken = waited == Some(WAIT_OBJECT_0);
            // At least every WAKE_MS, idle or busy: a deadline is due whether or not its timer could be
            // set (a hotkey that won't let go must still be retried, and given up on).
            if waited == Some(WAIT_TIMEOUT) || ticked.elapsed() >= Duration::from_millis(WAKE_MS.into()) {
                ticked = Instant::now();
                deliver(Note::Timer);
            }
            if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                if msg.message == WM_QUIT {
                    break;
                }
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            if woken || PENDING.load(Ordering::SeqCst) {
                deliver(Note::Server);
            }
        }
    }
    // Takes the windows down and lets go of the hotkeys; senders waiting for room give up.
    let glass = GLASS.with(|g| g.borrow_mut().take());
    let exit = glass.as_ref().and_then(|g| g.exit.clone());
    drop(glass);
    inbox.close();
    // SAFETY: handles this function made. Ctrl+C now ends the process the default way.
    unsafe {
        SetConsoleCtrlHandler(Some(on_console_close), FALSE);
        HIDDEN.store(0, Ordering::SeqCst);
        if !hook.is_null() {
            UnhookWinEvent(hook);
        }
        DestroyWindow(hidden);
    }
    flush_log();
    exit.map_or(Ok(()), Err)
}

/// Tells the window thread server events are waiting. PENDING stays set until the window thread has
/// seen the inbox empty, and the loop looks at it at least every WAKE_MS, so even a lost wake-up
/// only delays the events.
fn wake_window() {
    PENDING.store(true, Ordering::SeqCst);
    if !fault("wake") {
        // SAFETY: the event `run` made, which is never closed.
        unsafe { SetEvent(WAKE.load(Ordering::SeqCst) as HANDLE) };
    }
}

/// Hands `note` to Glass, now or, when Glass is busy further up this thread's stack, as soon as it
/// returns.
fn deliver(note: Note) {
    NOTES.with(|q| q.borrow_mut().push_back(note));
    GLASS.with(|g| {
        let Ok(mut g) = g.try_borrow_mut() else { return };
        let Some(glass) = g.as_mut() else { return };
        while let Some(note) = NOTES.with(|q| q.borrow_mut().pop_front()) {
            glass.note(note);
        }
    });
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let at = || ((lp & 0xffff) as u16 as i16 as i32, ((lp >> 16) & 0xffff) as u16 as i16 as i32);
    let note = match msg {
        // Clicking Glass never takes the foreground from the program the sharer is using.
        WM_MOUSEACTIVATE => return MA_NOACTIVATE as LRESULT,
        WM_SETCURSOR if (lp & 0xffff) as u32 == HTCLIENT => match CURSOR.get() {
            Some(c) => {
                set_cursor(c);
                return TRUE as LRESULT;
            }
            None => return unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
        },
        WM_HOTKEY => Note::Hotkey(wp as i32),
        WM_TIMER if wp == TIMER => Note::Timer,
        WM_DISPLAYCHANGE | WM_DPICHANGED => Note::Displays,
        WM_CLOSE => Note::Quit,
        WM_MOUSEMOVE => Note::Mouse(hwnd, Mouse::Move(at().0, at().1, wp & MK_LBUTTON != 0)),
        WM_LBUTTONDOWN => Note::Mouse(hwnd, Mouse::Down(at().0, at().1)),
        // The first release goes missing, as one off Glass's windows on another monitor can.
        WM_LBUTTONUP if fault("lose-release") && !LOST_RELEASE.swap(true, Ordering::SeqCst) => return 0,
        WM_LBUTTONUP => Note::Mouse(hwnd, Mouse::Up(at().0, at().1)),
        WM_MOUSELEAVE => Note::Mouse(hwnd, Mouse::Leave),
        WM_CAPTURECHANGED => Note::Mouse(hwnd, Mouse::CaptureLost(CAPTURES.load(Ordering::SeqCst))),
        _ => return unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    };
    deliver(note);
    0
}

unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    deliver(Note::Foreground);
}

/// Ctrl+C, or the console closing: take the overlay down on the loop's thread. Once the loop is gone,
/// or the message can't be posted, the default handler ends the process, and Windows takes the
/// windows and hotkeys with it.
unsafe extern "system" fn on_console_close(_: u32) -> windows_sys::core::BOOL {
    let hidden = HIDDEN.load(Ordering::SeqCst) as HWND;
    // SAFETY: posting to a window handle is safe even if the window is gone.
    if hidden.is_null() || unsafe { PostMessageW(hidden, WM_CLOSE, 0, 0) } == 0 { FALSE } else { TRUE }
}

/// A click in the console would otherwise start a selection that blocks Glass's next log line.
unsafe fn quiet_console() {
    unsafe {
        let input = GetStdHandle(STD_INPUT_HANDLE);
        let mut mode = 0;
        if GetConsoleMode(input, &mut mode) != 0 {
            SetConsoleMode(input, (mode | ENABLE_EXTENDED_FLAGS) & !ENABLE_QUICK_EDIT_MODE);
        }
    }
}

fn set_cursor(c: Cursor) {
    let id = match c {
        Cursor::Arrow => IDC_ARROW,
        Cursor::Hand => IDC_HAND,
        Cursor::Cross => IDC_CROSS,
    };
    // SAFETY: system cursors are shared and never freed.
    unsafe { SetCursor(LoadCursorW(null_mut(), id)) };
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// Asks Windows for a WM_MOUSELEAVE when the pointer leaves `hwnd`; `tracking` is the window that
/// has asked.
fn track(tracking: &mut Option<HWND>, hwnd: HWND) {
    if *tracking == Some(hwnd) {
        return;
    }
    let mut track = TRACKMOUSEEVENT {
        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
        dwFlags: TME_LEAVE,
        hwndTrack: hwnd,
        dwHoverTime: 0,
    };
    // SAFETY: `track` is a local the call reads.
    if unsafe { TrackMouseEvent(&mut track) } != 0 {
        *tracking = Some(hwnd);
    }
}

/// A monitor, in device pixels on the virtual desktop.
struct Monitor {
    output: Output,
    origin: (i32, i32),
    /// Unless Windows wouldn't say.
    scale: Option<f32>,
}

impl Monitor {
    /// The scale for an overlay window on this monitor. The monitor's own comes first: Windows 11
    /// sends Glass's layered tool windows no WM_DPICHANGED when a monitor's scale changes, and their
    /// GetDpiForWindow keeps the old value, while GetDpiForMonitor has the new one.
    fn scale_for(&self, hwnd: HWND) -> f32 {
        self.scale.or_else(|| window_scale(hwnd)).unwrap_or(1.0)
    }
}

fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> windows_sys::core::BOOL {
        // SAFETY: `list` is the Vec below, alive for the whole enumeration.
        unsafe { (*(list as *mut Vec<HMONITOR>)).push(m) };
        TRUE
    }
    let mut handles: Vec<HMONITOR> = Vec::new();
    // SAFETY: `handles` outlives the call, and `each` is the only user of the pointer.
    unsafe { EnumDisplayMonitors(null_mut(), null(), Some(each), (&raw mut handles) as LPARAM) };
    handles
        .into_iter()
        .filter_map(|h| {
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            // SAFETY: `info` is a MONITORINFOEXW whose cbSize says so.
            if unsafe { GetMonitorInfoW(h, (&raw mut info).cast::<MONITORINFO>()) } == 0 {
                return None;
            }
            let device = &info.szDevice;
            let device = String::from_utf16_lossy(&device[..device.iter().position(|&c| c == 0).unwrap_or(32)]);
            let (mut dpi, mut dpi_y) = (0, 0);
            // SAFETY: out pointers to locals.
            let ok = unsafe { GetDpiForMonitor(h, MDT_EFFECTIVE_DPI, &mut dpi, &mut dpi_y) } == 0;
            let r = info.monitorInfo.rcMonitor;
            Some(Monitor {
                output: Output {
                    name: overlay::monitor_name(&device),
                    width: r.right - r.left,
                    height: r.bottom - r.top,
                },
                origin: (r.left, r.top),
                scale: (ok && dpi > 0).then(|| dpi as f32 / 96.0),
            })
        })
        .collect()
}

/// The scale of the monitor `hwnd` is on, as Windows last told the window.
fn window_scale(hwnd: HWND) -> Option<f32> {
    // SAFETY: a window this process owns.
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    (dpi > 0).then(|| dpi as f32 / 96.0)
}

/// A layered window and the bitmap its pixels go up from.
struct Layered {
    hwnd: HWND,
    dib: Option<Dib>,
}

struct Dib {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    bits: *mut u8,
    size: (u32, u32),
}

impl Layered {
    /// A hidden window at `at` on the virtual desktop, `size` big: on the monitor it's for from the
    /// start, so Windows gives it that monitor's DPI.
    fn new(instance: HINSTANCE, ex_style: u32, at: (i32, i32), size: (u32, u32)) -> Result<Self, String> {
        let class = wide(CLASS);
        let (w, h) = (i32::try_from(size.0).unwrap_or(1), i32::try_from(size.1).unwrap_or(1));
        // SAFETY: a window of the class `run` registered; the strings live through the call.
        let hwnd = unsafe {
            CreateWindowExW(
                ex_style,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP,
                at.0,
                at.1,
                w,
                h,
                null_mut(),
                null_mut(),
                instance,
                null(),
            )
        };
        if hwnd.is_null() {
            return Err(format!("can't make the overlay's window: {}", io::Error::last_os_error()));
        }
        // SAFETY: a window this process owns.
        if unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) } == 0 {
            log!(
                "Can't keep the overlay out of the share ({}), so viewers may see marks twice.",
                io::Error::last_os_error()
            );
        }
        Ok(Layered { hwnd, dib: None })
    }

    /// Puts `pixmap` on the screen with its top-left corner at `at`, in device pixels.
    fn upload(&mut self, pixmap: &Pixmap, alpha_floor: u8, at: (i32, i32)) -> Result<(), String> {
        let size = (pixmap.width(), pixmap.height());
        if self.dib.as_ref().is_none_or(|d| d.size != size) {
            self.dib = None;
            self.dib = Some(Dib::new(size).ok_or_else(|| format!("no memory for a {}×{} picture", size.0, size.1))?);
        }
        let dib = self.dib.as_ref().unwrap();
        // SAFETY: the DIB section holds width×height×4 bytes, and only this thread touches it.
        let bits = unsafe { std::slice::from_raw_parts_mut(dib.bits, size.0 as usize * size.1 as usize * 4) };
        overlay::to_bgra(pixmap.data(), bits, alpha_floor);
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let pos = POINT { x: at.0, y: at.1 };
        let extent = SIZE { cx: size.0 as i32, cy: size.1 as i32 };
        let origin = POINT { x: 0, y: 0 };
        if alpha_floor > 0 && fault("upload-pen") {
            return Err("can't update the overlay: fault injected".into());
        }
        // SAFETY: all pointers are to locals; the DIB is selected into `dib.dc`.
        let ok =
            unsafe { UpdateLayeredWindow(self.hwnd, null_mut(), &pos, &extent, dib.dc, &origin, 0, &blend, ULW_ALPHA) };
        if ok == 0 { Err(format!("can't update the overlay: {}", io::Error::last_os_error())) } else { Ok(()) }
    }
}

impl Drop for Layered {
    fn drop(&mut self) {
        // SAFETY: a window this process made and nothing else destroys. Hidden first, so it takes no
        // input even if destroying it failed.
        unsafe {
            ShowWindow(self.hwnd, SW_HIDE);
            if DestroyWindow(self.hwnd) == 0 {
                log!("Can't close an overlay window: {}", io::Error::last_os_error());
            }
        }
    }
}

impl Dib {
    /// A top-down 32-bit DIB section, selected into its own memory DC.
    fn new((w, h): (u32, u32)) -> Option<Self> {
        let (Ok(width), Ok(height)) = (i32::try_from(w), i32::try_from(h)) else { return None };
        if width == 0 || height == 0 {
            return None;
        }
        // SAFETY: GDI calls with a BITMAPINFO on the stack; failures are checked, and what was made
        // before one is freed.
        unsafe {
            let dc = CreateCompatibleDC(null_mut());
            if dc.is_null() {
                return None;
            }
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = width;
            // Negative: rows from the top, like tiny-skia's.
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                if !bitmap.is_null() {
                    DeleteObject(bitmap);
                }
                DeleteDC(dc);
                return None;
            }
            let old = SelectObject(dc, bitmap);
            // HGDI_ERROR is -1.
            if old.is_null() || old as isize == -1 {
                DeleteObject(bitmap);
                DeleteDC(dc);
                return None;
            }
            Some(Dib { dc, bitmap, old, bits: bits.cast(), size: (w, h) })
        }
    }
}

impl Drop for Dib {
    fn drop(&mut self) {
        // SAFETY: objects `new` made; the bitmap is deselected before it is deleted.
        unsafe {
            SelectObject(self.dc, self.old);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

struct Overlay {
    name: String,
    origin: (i32, i32),
    /// Device pixels.
    size: (u32, u32),
    scale: f32,
    ink: Layered,
    bar: Layered,
    pixmap: Option<Pixmap>,
    bar_pixmap: Option<Pixmap>,
    /// The ink window is on the screen: its first frame went up.
    shown: bool,
    /// What the windows take now.
    applied: Capture,
}

impl Overlay {
    fn logical_size(&self) -> (f32, f32) {
        overlay::logical(self.size.0 as i32, self.size.1 as i32, self.scale)
    }

    /// Makes the windows take what `to` says. Widening must wait until `to`'s pixels are up. On an
    /// error the windows may take anything, so the overlay must come down.
    fn apply(&mut self, to: Capture) -> Result<(), String> {
        let (was_all, all) = (self.applied == Capture::All, to == Capture::All);
        // SAFETY: windows this overlay owns.
        unsafe {
            if was_all != all {
                if all && fault("apply-all") {
                    return Err("can't let the overlay take clicks: fault injected".into());
                }
                let ex = GetWindowLongPtrW(self.ink.hwnd, GWL_EXSTYLE);
                if ex == 0 {
                    return Err(format!("can't read the overlay's style: {}", io::Error::last_os_error()));
                }
                let transparent = WS_EX_TRANSPARENT as isize;
                let style = if all { ex & !transparent } else { ex | transparent };
                // The previous style comes back, and only the last error tells a failure from a zero.
                SetLastError(0);
                if SetWindowLongPtrW(self.ink.hwnd, GWL_EXSTYLE, style) == 0 && GetLastError() != 0 {
                    return Err(format!("can't change where the overlay takes clicks: {}", io::Error::last_os_error()));
                }
                let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED;
                if SetWindowPos(self.ink.hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags) == 0 {
                    return Err(format!("can't apply where the overlay takes clicks: {}", io::Error::last_os_error()));
                }
            }
            match to {
                // After the ink window's z-order changes, or the ink window takes the bar's clicks.
                Capture::Bar(_) => {
                    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW;
                    if SetWindowPos(self.bar.hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags) == 0 {
                        return Err(format!("can't show the toolbar: {}", io::Error::last_os_error()));
                    }
                }
                _ => {
                    ShowWindow(self.bar.hwnd, SW_HIDE);
                    if IsWindowVisible(self.bar.hwnd) != 0 {
                        return Err("can't hide the toolbar".into());
                    }
                }
            }
        }
        self.applied = to;
        Ok(())
    }
}

#[derive(Default)]
struct Hotkeys {
    esc: bool,
    toggle: Toggle,
    /// Windows wouldn't let go of one the overlay no longer wants: since when.
    stuck: Option<f64>,
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Toggle {
    #[default]
    Off,
    On,
    /// Another program has Win+Alt+P; said so once.
    Taken,
}

struct Glass {
    app: App,
    renderer: Renderer,
    outbox: Outbox,
    inbox: Arc<Inbox>,
    instance: HINSTANCE,
    hidden: HWND,
    monitors: Vec<Monitor>,
    /// The monitor list last printed.
    printed: String,
    overlay: Option<Overlay>,
    hotkeys: Hotkeys,
    /// When the timer fires, if it's set.
    timer: Option<f64>,
    dirty: bool,
    last_paint: Option<f64>,
    started: Instant,
    /// The last pointer event on a window that takes clicks; Leave when it's elsewhere.
    pointer: Mouse,
    /// The window holding the mouse capture while the button is down.
    pressed: Option<HWND>,
    /// The window asked to report WM_MOUSELEAVE.
    tracking: Option<HWND>,
    /// After the overlay's windows failed: when they may be made again.
    retry: Option<f64>,
    /// Failures since the overlay last put up a frame.
    failures: u32,
    /// The pen can be offered: Glass hears when another program comes to the front.
    pen: bool,
    /// Why Glass gave up, once it has.
    exit: Option<String>,
    /// The run is ending: nothing more is drawn or told before the loop ends.
    quitting: bool,
}

impl Glass {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    fn note(&mut self, note: Note) {
        // Given up or quitting: nothing more goes up before the loop ends.
        if self.exit.is_some() || self.quitting {
            return;
        }
        let now = self.now();
        match note {
            Note::Server => self.drain(),
            Note::Hotkey(HOTKEY_ESC) => {
                self.app.escape(now);
                self.dirty = true;
                self.update();
            }
            Note::Hotkey(HOTKEY_TOGGLE) => {
                let answer = self.app.toggle(now);
                self.dirty = true;
                self.update();
                // Esc is armed at once here, so "waiting for keyboard focus" is already over.
                let answer = match self.app.pen {
                    _ if !self.pen => "the pen is off for this run",
                    Pen::On { .. } => "pen on",
                    Pen::Focusing { .. } => answer,
                    _ if answer == "waiting for keyboard focus" => "pen off",
                    _ => answer,
                };
                log!("Win+Alt+P: {answer}");
            }
            Note::Hotkey(_) => {}
            Note::Timer => {
                // SAFETY: the timer `wake_at` set on the hidden window.
                unsafe { KillTimer(self.hidden, TIMER) };
                self.timer = None;
                if self.retry.is_some_and(|t| now >= t) {
                    self.sync();
                } else {
                    self.update();
                }
            }
            Note::Displays => self.sync(),
            Note::Foreground => {
                // Esc is everyone's while the pen is on; another program in front needs it back.
                if overlay::wants_escape(self.app.input()) {
                    self.app.escape(now);
                    self.dirty = true;
                    self.update();
                    log!("Another window came to the front, so the pen is off.");
                }
            }
            Note::Quit => {
                self.quitting = true;
                self.drop_overlay();
                self.send_outgoing();
                // SAFETY: ends this thread's message loop.
                unsafe { PostQuitMessage(0) };
            }
            Note::Mouse(hwnd, mouse) => self.mouse(hwnd, mouse),
        }
    }

    /// Handles up to BATCH server events. With more left, PENDING stays set and the loop comes back
    /// after its next message: a flood from the tab can't hold up Esc, a click on Done, or the
    /// foreground change.
    fn drain(&mut self) {
        let (mut handled, mut placement) = (0, false);
        while handled < BATCH {
            let event = match self.inbox.pop() {
                Some(event) => event,
                None => {
                    PENDING.store(false, Ordering::SeqCst);
                    // SAFETY: the event `run` made.
                    unsafe { ResetEvent(WAKE.load(Ordering::SeqCst) as HANDLE) };
                    // One queued just before the store set PENDING again, which the store undid.
                    let Some(event) = self.inbox.pop() else { break };
                    PENDING.store(true, Ordering::SeqCst);
                    event
                }
            };
            placement |= self.receive(event);
            handled += 1;
        }
        if placement {
            self.sync();
        } else if handled > 0 {
            self.update();
        }
    }

    /// Hands one server event to the app. Returns whether it can change where the share is drawn
    /// and what the tab is told about that.
    fn receive(&mut self, event: Event) -> bool {
        let placement = matches!(
            &event,
            Event::Connected(_)
                | Event::Disconnected(_)
                | Event::Message(_, Inbound::Share { .. } | Inbound::Synced { .. } | Inbound::Stop { .. })
        );
        if self.app.handle(event, self.now()) {
            self.dirty = true;
        }
        placement
    }

    /// Makes the overlay match what the app wants and the monitors as they are now, tells the tab,
    /// then updates.
    fn sync(&mut self) {
        self.monitors = monitors();
        let outputs = self.outputs();
        let names: Vec<String> = outputs.iter().map(|o| format!("{} {}×{}", o.name, o.width, o.height)).collect();
        let names = names.join(", ");
        if names != self.printed {
            log!("Monitors: {names}");
            self.printed = names;
        }
        let want = match self.app.target(&outputs) {
            Target::On(o) => Some(o.name.clone()),
            Target::Nowhere | Target::Unplaced(_) => None,
        };
        let now = self.now();
        if self.retry.is_some_and(|t| now >= t) {
            self.retry = None;
        }
        if self.overlay.as_ref().map(|o| &o.name) != want.as_ref() {
            self.drop_overlay();
            // Letting go of the hotkeys can end the run; then no overlay comes back.
            if self.exit.is_some() {
                return;
            }
            if let Some(name) = want
                && self.retry.is_none()
                && let Some(m) = self.monitors.iter().find(|m| m.output.name == name)
            {
                match self.create_overlay(m) {
                    Ok(o) => {
                        self.overlay = Some(o);
                        log!("Drawing on {name}");
                    }
                    Err(e) => self.failed(&e),
                }
            }
        }
        self.regeometry();
        // A pen the change put off: the windows narrow and Esc goes before the tab hears it.
        self.narrow();
        self.arm_hotkeys(self.now());
        self.publish();
        self.update();
    }

    /// The same monitor, moved, resized or rescaled. Clicks mustn't be read in the new layout while
    /// the old one is still on the screen, so a press ends and the windows take nothing until the
    /// next frame is up in the new place.
    fn regeometry(&mut self) {
        let Some(o) = &self.overlay else { return };
        let Some(m) = self.monitors.iter().find(|m| m.output.name == o.name) else { return };
        let size = (m.output.width.max(1) as u32, m.output.height.max(1) as u32);
        let geometry = (m.origin, size, m.scale_for(o.ink.hwnd));
        if (o.origin, o.size, o.scale) == geometry {
            return;
        }
        self.end_press();
        let Some(o) = self.overlay.as_mut() else { return };
        match o.apply(Capture::None) {
            Ok(()) => {
                (o.origin, o.size, o.scale) = geometry;
                self.dirty = true;
            }
            Err(e) => self.failed(&e),
        }
    }

    fn outputs(&self) -> Vec<Output> {
        self.monitors.iter().map(|m| m.output.clone()).collect()
    }

    /// Tells the tab where things stand: a pen that went off first, then where the share is drawn.
    /// It's drawn once the overlay's first frame is up.
    fn publish(&mut self) {
        let placed = self.overlay.as_ref().is_some_and(|o| o.shown);
        self.app.set_overlay(placed, self.now());
        // The tab accepts pen changes only while it considers the overlay ready.
        self.send_outgoing();
        let outputs = self.outputs();
        let placed = self.overlay.as_ref().filter(|o| o.shown).map(|o| o.name.as_str());
        if let Some((conn, text)) = self.app.status(&outputs, placed) {
            if text.contains("\"why\":\"ambiguous\"") {
                log!("More than one monitor matches the share. Start again with --output and the one you share.");
            } else if text.contains("\"why\":\"no-match\"") {
                log!(
                    "The share matches none of the monitors, so nothing is drawn. Share a whole monitor, and check the name given to --output."
                );
            }
            self.outbox.send(conn, text);
        }
    }

    /// Windows that take nothing until the pen says otherwise.
    fn create_overlay(&self, m: &Monitor) -> Result<Overlay, String> {
        let ex = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let size = (m.output.width.max(1) as u32, m.output.height.max(1) as u32);
        let ink = Layered::new(self.instance, ex | WS_EX_TRANSPARENT, m.origin, size)?;
        let bar = Layered::new(self.instance, ex, m.origin, (1, 1))?;
        Ok(Overlay {
            name: m.output.name.clone(),
            origin: m.origin,
            size,
            scale: m.scale_for(ink.hwnd),
            ink,
            bar,
            pixmap: None,
            bar_pixmap: None,
            shown: false,
            applied: Capture::None,
        })
    }

    /// Takes the overlay down and gives the desktop its input back: the windows first, then the mouse
    /// capture, then Esc and Win+Alt+P. What the tab hears comes after, from `publish`.
    fn drop_overlay(&mut self) {
        let now = self.now();
        self.overlay = None;
        if self.pressed.take().is_some() {
            // SAFETY: releases this thread's capture; WM_CAPTURECHANGED waits in NOTES.
            unsafe { ReleaseCapture() };
        }
        self.renderer.clear_ink_cache();
        self.tracking = None;
        self.pointer = Mouse::Leave;
        self.last_paint = None;
        CURSOR.set(None);
        self.app.set_overlay(false, now);
        self.arm_hotkeys(now);
    }

    /// The overlay's windows failed: they come down at once, and are made again after a wait that
    /// grows with each failure in a row.
    fn failed(&mut self, why: &str) {
        self.drop_overlay();
        self.failures = self.failures.saturating_add(1);
        let wait = overlay::retry_after(self.failures);
        self.retry = Some(self.now() + wait);
        self.publish();
        log!("The overlay is taken down: {why}. Trying again in {} s.", wait / 1000.0);
    }

    /// Going off, the windows narrow first, then the mouse capture and Esc go, and only then is the tab
    /// told. Going on, Esc is registered before the windows widen, which waits for the frame.
    fn update(&mut self) {
        let now = self.now();
        self.dirty |= self.app.tick(now);
        self.narrow();
        self.arm_hotkeys(now);
        // Without Esc the pen went off again.
        self.narrow();
        let bar = self.toolbar();
        let wanted = self.wanted(bar.as_ref());
        let repaint = |g: &Self| {
            let ask = matches!(wanted, Capture::Bar(_)) && g.app.consent_due();
            g.overlay
                .as_ref()
                .is_some_and(|o| g.dirty || g.app.board.animating() || o.applied != wanted || !o.shown || ask)
        };
        if repaint(self) && now >= overlay::frame_due(self.last_paint) {
            match self.draw(now, bar.as_ref(), wanted) {
                Ok(true) => {
                    self.failures = 0;
                    self.publish();
                    self.arm_hotkeys(now);
                }
                Ok(false) => {}
                Err(e) => self.failed(&e),
            }
        }
        let release = self.hotkeys.stuck.map(|_| now + RELEASE_RETRY_MS);
        let due = [overlay::wake(self.app.next_wake(), repaint(self), self.last_paint), self.retry, release]
            .into_iter()
            .flatten()
            .reduce(f64::min);
        self.wake_at(due, now);
        self.send_outgoing();
        self.update_cursor();
    }

    /// Makes the windows take no more than the app wants now, and ends a press on one that no longer
    /// takes clicks.
    fn narrow(&mut self) {
        let bar = self.toolbar();
        let wanted = self.wanted(bar.as_ref());
        if let Some(o) = self.overlay.as_mut() {
            let narrowed = o.applied.before_frame(wanted);
            if narrowed != o.applied
                && let Err(e) = o.apply(narrowed)
            {
                self.failed(&e);
            }
        }
        self.release_lost_capture();
    }

    /// Esc while the pen is on or about to be; Win+Alt+P while a share is placed. A hotkey Windows
    /// won't let go of is tried again every RELEASE_RETRY_MS; after RELEASE_GIVE_UP_MS Glass quits,
    /// which lets go of everything, rather than keep Esc from every other program.
    fn arm_hotkeys(&mut self, now: f64) {
        let esc = overlay::wants_escape(self.app.input());
        if esc != self.hotkeys.esc {
            if !esc {
                if self.unregister(HOTKEY_ESC, "Esc") {
                    self.hotkeys.esc = false;
                }
            // SAFETY: a hotkey on the hidden window, which outlives it.
            } else if unsafe { RegisterHotKey(self.hidden, HOTKEY_ESC, MOD_NOREPEAT, VK_ESCAPE as u32) } != 0 {
                self.hotkeys.esc = true;
            } else {
                let why = io::Error::last_os_error();
                self.app.escape(now);
                self.dirty = true;
                log!("Another program holds Esc ({why}), so the pen stays off: there would be no key to stop it.");
            }
        }
        // Esc is the pen's way out; with it armed, the pen can go on.
        if self.hotkeys.esc && matches!(self.app.pen, Pen::Focusing { .. }) {
            self.app.keyboard_focus(true, now);
            self.dirty = true;
        }
        let toggle = self.app.pen != Pen::Hidden && self.overlay.is_some();
        match (toggle, self.hotkeys.toggle) {
            (true, Toggle::Off) => {
                let keys = MOD_WIN | MOD_ALT | MOD_NOREPEAT;
                // SAFETY: as above.
                if unsafe { RegisterHotKey(self.hidden, HOTKEY_TOGGLE, keys, u32::from(b'P')) } != 0 {
                    self.hotkeys.toggle = Toggle::On;
                } else {
                    log!("Win+Alt+P won't put the pen on: another program has it ({}).", io::Error::last_os_error());
                    self.hotkeys.toggle = Toggle::Taken;
                }
            }
            (false, Toggle::On) => {
                if self.unregister(HOTKEY_TOGGLE, "Win+Alt+P") {
                    self.hotkeys.toggle = Toggle::Off;
                }
            }
            (false, Toggle::Taken) => self.hotkeys.toggle = Toggle::Off,
            _ => {}
        }
        let stuck = (self.hotkeys.esc && !esc) || (self.hotkeys.toggle == Toggle::On && !toggle);
        match (stuck, self.hotkeys.stuck) {
            (false, _) => self.hotkeys.stuck = None,
            (true, None) => self.hotkeys.stuck = Some(now),
            (true, Some(since)) if now - since >= RELEASE_GIVE_UP_MS => {
                let key = if self.hotkeys.esc { "Esc" } else { "Win+Alt+P" };
                self.give_up(format!("Windows won't let go of {key}, so Glass quits, which gives it back."));
            }
            (true, Some(_)) => {}
        }
    }

    /// Lets go of a hotkey. A failure keeps it counted as held, for `arm_hotkeys` to try again.
    fn unregister(&mut self, id: i32, name: &str) -> bool {
        let why = if fault("unregister") {
            io::Error::other("fault injected")
        // SAFETY: a hotkey on the hidden window, which outlives it.
        } else if unsafe { UnregisterHotKey(self.hidden, id) } != 0 {
            return true;
        } else {
            io::Error::last_os_error()
        };
        if why.raw_os_error() == Some(ERROR_HOTKEY_NOT_REGISTERED) {
            return true;
        }
        if self.hotkeys.stuck.is_none() {
            log!("Can't let go of {name}: {why}. Trying again.");
        }
        false
    }

    /// Ends the run: the windows and the mouse capture go now, the tab hears the pen is off, and the
    /// loop ends, after which the hidden window, and every hotkey with it, goes too. `why` is the
    /// run's error, which main prints.
    fn give_up(&mut self, why: String) {
        if self.exit.is_some() {
            return;
        }
        self.exit = Some(why);
        self.overlay = None;
        if self.pressed.take().is_some() {
            // SAFETY: releases this thread's capture.
            unsafe { ReleaseCapture() };
        }
        CURSOR.set(None);
        self.app.set_overlay(false, self.now());
        self.send_outgoing();
        // SAFETY: ends this thread's message loop.
        unsafe { PostQuitMessage(1) };
    }

    fn send_outgoing(&mut self) {
        for (conn, text) in self.app.outgoing.drain(..) {
            self.outbox.send(conn, text);
        }
    }

    fn toolbar(&self) -> Option<Toolbar> {
        let view = self.app.toolbar()?;
        let (w, _) = self.overlay.as_ref()?.logical_size();
        Some(Toolbar::layout(view.kind, w, &|s| self.renderer.measure(s)))
    }

    fn wanted(&self, bar: Option<&Toolbar>) -> Capture {
        let scale = self.overlay.as_ref().map_or(1.0, |o| o.scale);
        Capture::wanted(self.app.input(), bar, scale)
    }

    /// A press on a window that no longer takes clicks ends now, not at the button's release.
    fn release_lost_capture(&mut self) {
        let Some(hwnd) = self.pressed else { return };
        let takes = self.overlay.as_ref().is_some_and(|o| match o.applied {
            Capture::All => hwnd == o.ink.hwnd,
            Capture::Bar(_) => hwnd == o.bar.hwnd,
            Capture::None => false,
        });
        if !takes {
            self.end_press();
        }
    }

    /// Ends a press Glass can no longer follow: a stroke ends where it last was, and a button press is
    /// cancelled, so a later click can't complete it.
    fn end_press(&mut self) {
        if self.pressed.take().is_none() {
            return;
        }
        // SAFETY: releases this thread's capture; WM_CAPTURECHANGED waits in NOTES.
        unsafe { ReleaseCapture() };
        let bar = self.toolbar();
        let size = self.overlay.as_ref().map_or((1.0, 1.0), |o| o.logical_size());
        if self.app.pointer(Pointer::Leave, bar.as_ref(), size, self.now()) {
            self.dirty = true;
        }
        self.pointer = Mouse::Leave;
    }

    /// Puts up the next frame, then lets the windows take what it shows. Returns whether it was the
    /// overlay's first. On an error nothing has widened, but the overlay must come down.
    fn draw(&mut self, now: f64, bar: Option<&Toolbar>, wanted: Capture) -> Result<bool, String> {
        let view = self.app.toolbar();
        let marks = self.app.visible(now);
        let provisional = self.app.provisional();
        let Some(o) = self.overlay.as_mut() else { return Ok(false) };
        let (pw, ph) = o.size;
        if o.pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (pw, ph)) {
            o.pixmap = None;
            o.pixmap = Pixmap::new(pw, ph);
        }
        let pixmap = o.pixmap.as_mut().ok_or_else(|| format!("no memory for a {pw}×{ph} picture"))?;
        let previews: Vec<_> = provisional.iter().map(|(points, color)| (points.as_slice(), *color)).collect();
        // While the pen is on, the toolbar is part of the ink window, which takes every click.
        let in_ink = if wanted == Capture::All { bar.zip(view) } else { None };
        let scene = Scene { marks: &marks, provisional: &previews, toolbar: in_ink };
        let ink_pending = self.renderer.paint(pixmap, &scene, o.scale);
        let floor = u8::from(wanted == Capture::All);
        o.ink.upload(pixmap, floor, o.origin)?;
        if let Capture::Bar(frame) = wanted {
            // The bar window never shows, or takes clicks, without its own pixels.
            let (b, v) = bar.zip(view).ok_or("no toolbar to put in its window")?;
            let (w, h) = (frame.w.max(1), frame.h.max(1));
            if o.bar_pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (w, h)) {
                o.bar_pixmap = None;
                o.bar_pixmap = Pixmap::new(w, h).filter(|_| !fault("pixmap-bar"));
            }
            let px = o.bar_pixmap.as_mut().ok_or_else(|| format!("no memory for a {w}×{h} toolbar"))?;
            px.fill(Color::TRANSPARENT);
            self.renderer.paint_toolbar(px, &frame.local(b, o.scale), &v, o.scale);
            o.bar.upload(px, 0, (o.origin.0 + frame.x, o.origin.1 + frame.y))?;
        }
        let first = !o.shown;
        if first {
            // SAFETY: a window this overlay owns. ShowWindow returns what was, so ask what is.
            let shown = unsafe {
                ShowWindow(o.ink.hwnd, SW_SHOWNOACTIVATE);
                IsWindowVisible(o.ink.hwnd) != 0
            };
            if !shown || fault("show") {
                return Err("can't show the overlay".into());
            }
            o.shown = true;
        }
        let capture_started = wanted == Capture::All && o.applied != Capture::All;
        // A new bar, or a new ask on the bar already up.
        let consent_shown = matches!(wanted, Capture::Bar(_)) && (o.applied != wanted || self.app.consent_due());
        if wanted != o.applied {
            o.apply(wanted)?;
        }
        self.dirty = ink_pending;
        self.last_paint = Some(now);
        if consent_shown {
            // The grace runs from when it's up, not from before it was painted.
            let shown = self.now();
            self.app.consent_shown(shown);
        }
        if capture_started {
            self.app.pen_capture_committed();
            self.send_outgoing();
        }
        Ok(first)
    }

    fn wake_at(&mut self, due: Option<f64>, now: f64) {
        let due = overlay::timer_due(due, now);
        if due == self.timer {
            return;
        }
        self.timer = due;
        // SAFETY: a timer on the hidden window, which outlives it.
        unsafe {
            if let Some(t) = due {
                if fault("settimer") || SetTimer(self.hidden, TIMER, ((t - now).ceil() as u32).max(1), None) == 0 {
                    // Nothing will fire; the next event tries again.
                    self.timer = None;
                }
            } else {
                KillTimer(self.hidden, TIMER);
            }
        }
    }

    fn mouse(&mut self, hwnd: HWND, mouse: Mouse) {
        if self.overlay.is_none() {
            return;
        }
        // A release Windows never delivered: it happened off Glass's windows, or the capture didn't
        // hold while Glass is in the background. The press ends before anything else happens.
        let lost = match mouse {
            Mouse::Move(_, _, held) => self.pressed == Some(hwnd) && !held,
            Mouse::Down(..) => self.pressed.is_some(),
            Mouse::Leave => self.pressed == Some(hwnd),
            // Only the loss of the capture this press set: ending a press releases its capture, and
            // the next press can set a new one before Windows' word of the release comes through.
            Mouse::CaptureLost(capture) => self.pressed == Some(hwnd) && capture == CAPTURES.load(Ordering::SeqCst),
            Mouse::Up(..) => false,
        };
        if lost {
            self.end_press();
        }
        let Some(o) = &self.overlay else { return };
        let bar = self.toolbar();
        let wanted = self.wanted(bar.as_ref());
        // Only the window whose clicks are applied, and only while that's still what the app wants.
        let at = |x, y| match o.applied {
            Capture::All if hwnd == o.ink.hwnd => Some(overlay::logical(x, y, o.scale)),
            Capture::Bar(frame) if hwnd == o.bar.hwnd => Some(frame.to_overlay(x, y, o.scale)),
            _ => None,
        };
        let applied = at(0, 0).is_some();
        let takes = applied && o.applied == wanted;
        let size = o.logical_size();
        let pressed = self.pressed == Some(hwnd);
        let events: Vec<Pointer> = match mouse {
            Mouse::Move(x, y, _) => {
                if applied {
                    track(&mut self.tracking, hwnd);
                }
                match at(x, y) {
                    Some((x, y)) if takes => vec![Pointer::Motion { x, y }],
                    _ => Vec::new(),
                }
            }
            Mouse::Down(x, y) => match at(x, y) {
                Some((x, y)) if takes && self.pressed.is_none() => {
                    // A press with no move before it still hears when the pointer leaves.
                    track(&mut self.tracking, hwnd);
                    CAPTURES.fetch_add(1, Ordering::SeqCst);
                    // SAFETY: a window this process owns, under the pointer.
                    unsafe { SetCapture(hwnd) };
                    self.pressed = Some(hwnd);
                    vec![Pointer::Motion { x, y }, Pointer::Press { x, y }]
                }
                _ => Vec::new(),
            },
            // The release's own position first: it's where the stroke ends.
            Mouse::Up(x, y) => match at(x, y) {
                Some((x, y)) if pressed => vec![Pointer::Motion { x, y }, Pointer::Release],
                None if pressed => vec![Pointer::Release],
                _ => Vec::new(),
            },
            // A window that no longer takes clicks (the bar, hidden once the pen is on) has nothing
            // to say about the pointer; a press that was on has already ended.
            Mouse::Leave => {
                if self.tracking == Some(hwnd) {
                    self.tracking = None;
                }
                if applied && !lost && self.pressed.is_none() { vec![Pointer::Leave] } else { Vec::new() }
            }
            Mouse::CaptureLost(_) => Vec::new(),
        };
        match events.last() {
            Some(Pointer::Leave) => self.pointer = Mouse::Leave,
            Some(_) => self.pointer = mouse,
            None => {}
        }
        let now = self.now();
        for event in events {
            if self.app.pointer(event, bar.as_ref(), size, now) {
                self.dirty = true;
            }
        }
        if matches!(mouse, Mouse::Up(..)) && self.pressed == Some(hwnd) {
            self.pressed = None;
            // SAFETY: releases this thread's capture; WM_CAPTURECHANGED waits in NOTES.
            unsafe { ReleaseCapture() };
        }
        self.update();
    }

    /// A crosshair to draw with, a hand over the buttons.
    fn update_cursor(&mut self) {
        let want = match (&self.overlay, self.pointer) {
            (Some(o), Mouse::Move(x, y, _) | Mouse::Down(x, y) | Mouse::Up(x, y)) => {
                let (x, y) = match o.applied {
                    Capture::Bar(frame) => frame.to_overlay(x, y, o.scale),
                    _ => overlay::logical(x, y, o.scale),
                };
                let bar = self.toolbar();
                Some(overlay::cursor(o.applied, bar.as_ref().zip(self.app.toolbar()), x, y))
            }
            _ => None,
        };
        if want != CURSOR.get() {
            CURSOR.set(want);
            if let Some(c) = want {
                set_cursor(c);
            }
        }
    }
}

impl Drop for Glass {
    fn drop(&mut self) {
        // SAFETY: hotkeys and timers on the hidden window, which outlives Glass.
        unsafe {
            UnregisterHotKey(self.hidden, HOTKEY_ESC);
            UnregisterHotKey(self.hidden, HOTKEY_TOGGLE);
            KillTimer(self.hidden, TIMER);
        }
    }
}

/// Listens on 127.0.0.1:`port` with SO_EXCLUSIVEADDRUSE set before the bind, so no other program can
/// bind the same port beside Glass and receive the tab's connections in its place.
pub fn listen(port: u16) -> io::Result<TcpListener> {
    // std starts Winsock only on its own first socket call. WSAStartup counts its callers, so a second
    // start is harmless.
    let mut data = unsafe { std::mem::zeroed::<ws::WSADATA>() };
    let started = unsafe { ws::WSAStartup(0x202, &mut data) };
    if started != 0 {
        return Err(io::Error::from_raw_os_error(started));
    }
    let flags = ws::WSA_FLAG_OVERLAPPED | ws::WSA_FLAG_NO_HANDLE_INHERIT;
    let raw =
        unsafe { ws::WSASocketW(ws::AF_INET.into(), ws::SOCK_STREAM, ws::IPPROTO_TCP, std::ptr::null(), 0, flags) };
    if raw == ws::INVALID_SOCKET {
        return Err(last_error());
    }
    // SAFETY: `raw` is a socket this function just opened and nothing else owns.
    let socket = unsafe { OwnedSocket::from_raw_socket(raw as RawSocket) };
    let s = socket.as_raw_socket() as ws::SOCKET;
    let on: i32 = 1;
    let exclusive = unsafe {
        ws::setsockopt(s, ws::SOL_SOCKET, ws::SO_EXCLUSIVEADDRUSE, (&raw const on).cast(), size_of::<i32>() as i32)
    };
    check(exclusive)?;
    let address = ws::SOCKADDR_IN {
        sin_family: ws::AF_INET,
        sin_port: port.to_be(),
        sin_addr: ws::IN_ADDR { S_un: ws::IN_ADDR_0 { S_addr: u32::from(Ipv4Addr::LOCALHOST).to_be() } },
        sin_zero: [0; 8],
    };
    check(unsafe { ws::bind(s, (&raw const address).cast(), size_of::<ws::SOCKADDR_IN>() as i32) })?;
    // The backlog std uses.
    check(unsafe { ws::listen(s, 128) })?;
    Ok(TcpListener::from(socket))
}

fn check(result: i32) -> io::Result<()> {
    if result == ws::SOCKET_ERROR { Err(last_error()) } else { Ok(()) }
}

fn last_error() -> io::Error {
    io::Error::from_raw_os_error(unsafe { ws::WSAGetLastError() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_else_can_listen_on_glass_port() {
        let first = listen(0).unwrap();
        let port = first.local_addr().unwrap().port();
        assert!(listen(port).is_err());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err());
        // Windows lets a wildcard bind share the port, but the tab's loopback connection still comes
        // to Glass, the more specific listener.
        let wildcard = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).ok();
        let _tab = std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        first.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + std::time::Duration::from_secs(2);
        while first.accept().is_err() {
            assert!(Instant::now() < deadline, "the loopback connection didn't reach Glass");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if let Some(wildcard) = wildcard {
            wildcard.set_nonblocking(true).unwrap();
            assert!(wildcard.accept().is_err());
        }
    }
}
