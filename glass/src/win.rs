//! The overlay on Windows: two layered, topmost windows on the shared monitor that never take the
//! foreground. The ink window covers the monitor and lets every click through unless the pen is on;
//! the bar window holds "Start drawing" while Glass asks. Esc and Win+Alt+P are global hotkeys,
//! registered only while they mean something. Both windows are left out of screen capture, so the
//! share's viewers see the marks once, in their own layer.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io;
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::io::{AsRawSocket, FromRawSocket, OwnedSocket, RawSocket};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::Instant;

use tiny_skia::{Color, Pixmap};
use windows_sys::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, TRUE, WPARAM};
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
use windows_sys::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows_sys::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, MDT_EFFECTIVE_DPI, SetProcessDpiAwarenessContext,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MOD_ALT, MOD_NOREPEAT, MOD_WIN, RegisterHotKey, ReleaseCapture, SetCapture, TME_LEAVE, TRACKMOUSEEVENT,
    TrackMouseEvent, UnregisterHotKey, VK_ESCAPE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EVENT_SYSTEM_FOREGROUND, GWL_EXSTYLE,
    GetMessageW, GetWindowLongPtrW, HTCLIENT, HWND_TOPMOST, IDC_ARROW, IDC_CROSS, IDC_HAND, KillTimer, LoadCursorW,
    MA_NOACTIVATE, MSG, PostMessageW, PostQuitMessage, RegisterClassW, SW_HIDE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SetCursor, SetTimer, SetWindowDisplayAffinity,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, ULW_ALPHA, UpdateLayeredWindow,
    WDA_EXCLUDEFROMCAPTURE, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_APP, WM_CAPTURECHANGED, WM_CLOSE,
    WM_DISPLAYCHANGE, WM_DPICHANGED, WM_HOTKEY, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE,
    WM_SETCURSOR, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_EX_TRANSPARENT, WS_POPUP,
};

use crate::app::{App, Pen, Pointer, Target};
use crate::monitor::Output;
use crate::overlay::{self, Capture, Cursor};
use crate::protocol::Inbound;
use crate::render::{self, Renderer, Scene};
use crate::server::{self, Event, Outbox};
use crate::toolbar::Toolbar;

const CLASS: &str = "StreamroomGlass";
/// Server events are waiting.
const WM_SERVER: u32 = WM_APP + 1;
/// In Win32_UI_Controls, which Glass otherwise doesn't need.
const WM_MOUSELEAVE: u32 = 0x02A3;
const HOTKEY_ESC: i32 = 1;
const HOTKEY_TOGGLE: i32 = 2;
const TIMER: usize = 1;

/// The hidden window that owns the loop, for the console's Ctrl+C handler and the server's threads.
static HIDDEN: AtomicUsize = AtomicUsize::new(0);
/// A WM_SERVER is already on its way.
static POSTED: AtomicBool = AtomicBool::new(false);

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
    Move(i32, i32),
    Down(i32, i32),
    Up(i32, i32),
    Leave,
    CaptureLost,
}

pub fn run(listener: TcpListener, origins: Vec<String>, wanted: Option<String>) -> Result<(), String> {
    // SAFETY: plain Win32 calls on this thread; every pointer passed lives through the call.
    let (instance, hidden, hook) = unsafe {
        // Before any window: positions and sizes in device pixels on every monitor.
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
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
        let hook = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            null_mut(),
            Some(on_foreground),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        );
        (instance, hidden, hook)
    };

    let (tx, events) = mpsc::channel();
    let outbox = server::start(server::Config { origins }, listener, move |e| {
        let _ = tx.send(e);
        if !POSTED.swap(true, Ordering::SeqCst) {
            // SAFETY: posting to a window handle is safe even if the window is gone.
            unsafe { PostMessageW(HIDDEN.load(Ordering::SeqCst) as HWND, WM_SERVER, 0, 0) };
        }
    });
    let mut glass = Glass {
        app: App::new(wanted.map(|w| overlay::monitor_name(&w))),
        renderer: Renderer::new(render::system_font()),
        outbox,
        events,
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
    };
    // The mouse and keyboard Windows gives every program.
    glass.app.set_seat(true, true, 0.0);
    GLASS.with(|g| *g.borrow_mut() = Some(glass));
    deliver(Note::Displays);

    // SAFETY: the standard message loop; `msg` outlives each call.
    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    // Takes the windows down and lets go of the hotkeys.
    let glass = GLASS.with(|g| g.borrow_mut().take());
    drop(glass);
    // SAFETY: handles this function made.
    unsafe {
        if !hook.is_null() {
            UnhookWinEvent(hook);
        }
        DestroyWindow(hidden);
    }
    Ok(())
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
        WM_SERVER => Note::Server,
        WM_HOTKEY => Note::Hotkey(wp as i32),
        WM_TIMER if wp == TIMER => Note::Timer,
        WM_DISPLAYCHANGE | WM_DPICHANGED => Note::Displays,
        WM_CLOSE => Note::Quit,
        WM_MOUSEMOVE => Note::Mouse(hwnd, Mouse::Move(at().0, at().1)),
        WM_LBUTTONDOWN => Note::Mouse(hwnd, Mouse::Down(at().0, at().1)),
        WM_LBUTTONUP => Note::Mouse(hwnd, Mouse::Up(at().0, at().1)),
        WM_MOUSELEAVE => Note::Mouse(hwnd, Mouse::Leave),
        WM_CAPTURECHANGED => Note::Mouse(hwnd, Mouse::CaptureLost),
        _ => return unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    };
    deliver(note);
    0
}

unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    deliver(Note::Foreground);
}

/// Ctrl+C, or the console closing: take the overlay down on the loop's thread.
unsafe extern "system" fn on_console_close(_: u32) -> windows_sys::core::BOOL {
    // SAFETY: posting to a window handle is safe even if the window is gone.
    unsafe { PostMessageW(HIDDEN.load(Ordering::SeqCst) as HWND, WM_CLOSE, 0, 0) };
    TRUE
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

/// A monitor, in device pixels on the virtual desktop.
struct Monitor {
    output: Output,
    origin: (i32, i32),
    scale: f32,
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
            let (mut dpi, mut dpi_y) = (96, 96);
            // SAFETY: out pointers to locals.
            unsafe { GetDpiForMonitor(h, MDT_EFFECTIVE_DPI, &mut dpi, &mut dpi_y) };
            let r = info.monitorInfo.rcMonitor;
            Some(Monitor {
                output: Output {
                    name: overlay::monitor_name(&device),
                    width: r.right - r.left,
                    height: r.bottom - r.top,
                },
                origin: (r.left, r.top),
                scale: dpi.max(1) as f32 / 96.0,
            })
        })
        .collect()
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
    fn new(instance: HINSTANCE, ex_style: u32) -> Option<Self> {
        let class = wide(CLASS);
        // SAFETY: a window of the class `run` registered; the strings live through the call.
        let hwnd = unsafe {
            CreateWindowExW(
                ex_style,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                instance,
                null(),
            )
        };
        if hwnd.is_null() {
            eprintln!("Can't make the overlay's window: {}", io::Error::last_os_error());
            return None;
        }
        // SAFETY: a window this process owns.
        if unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) } == 0 {
            eprintln!(
                "Can't keep the overlay out of the share ({}), so viewers may see marks twice.",
                io::Error::last_os_error()
            );
        }
        Some(Layered { hwnd, dib: None })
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
        // SAFETY: all pointers are to locals; the DIB is selected into `dib.dc`.
        let ok =
            unsafe { UpdateLayeredWindow(self.hwnd, null_mut(), &pos, &extent, dib.dc, &origin, 0, &blend, ULW_ALPHA) };
        if ok == 0 { Err(format!("can't update the overlay: {}", io::Error::last_os_error())) } else { Ok(()) }
    }
}

impl Drop for Layered {
    fn drop(&mut self) {
        // SAFETY: a window this process made and nothing else destroys.
        unsafe { DestroyWindow(self.hwnd) };
    }
}

impl Dib {
    /// A top-down 32-bit DIB section, selected into its own memory DC.
    fn new((w, h): (u32, u32)) -> Option<Self> {
        // SAFETY: GDI calls with a BITMAPINFO on the stack; failures are checked.
        unsafe {
            let dc = CreateCompatibleDC(null_mut());
            if dc.is_null() {
                return None;
            }
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = w as i32;
            // Negative: rows from the top, like tiny-skia's.
            info.bmiHeader.biHeight = -(h as i32);
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                DeleteDC(dc);
                return None;
            }
            let old = SelectObject(dc, bitmap);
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
    /// The ink window is on the screen.
    shown: bool,
    /// What the windows take now.
    applied: Capture,
}

impl Overlay {
    fn logical_size(&self) -> (f32, f32) {
        overlay::logical(self.size.0 as i32, self.size.1 as i32, self.scale)
    }

    /// Makes the windows take what `to` says. Widening must wait until `to`'s pixels are up.
    fn apply(&mut self, to: Capture) {
        let (was_all, all) = (self.applied == Capture::All, to == Capture::All);
        // SAFETY: windows this overlay owns.
        unsafe {
            if was_all != all {
                let ex = GetWindowLongPtrW(self.ink.hwnd, GWL_EXSTYLE);
                let transparent = WS_EX_TRANSPARENT as isize;
                SetWindowLongPtrW(self.ink.hwnd, GWL_EXSTYLE, if all { ex & !transparent } else { ex | transparent });
                SetWindowPos(
                    self.ink.hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            match to {
                // After the ink window's z-order changes, or the ink window takes the bar's clicks.
                Capture::Bar(_) => {
                    SetWindowPos(
                        self.bar.hwnd,
                        HWND_TOPMOST,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    );
                }
                _ => {
                    ShowWindow(self.bar.hwnd, SW_HIDE);
                }
            }
        }
        self.applied = to;
    }
}

#[derive(Default)]
struct Hotkeys {
    esc: bool,
    toggle: Toggle,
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
    events: Receiver<Event>,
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
}

impl Glass {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1000.0
    }

    fn note(&mut self, note: Note) {
        let now = self.now();
        match note {
            Note::Server => {
                POSTED.store(false, Ordering::SeqCst);
                let mut marks = false;
                while let Ok(event) = self.events.try_recv() {
                    // Marks only change the picture; everything else may change where it goes.
                    let marks_only = matches!(
                        &event,
                        Event::Message(_, Inbound::Mark { .. } | Inbound::Forget { .. } | Inbound::Wipe { .. })
                    );
                    if self.app.handle(event, self.now()) {
                        self.dirty = true;
                    }
                    if marks_only {
                        marks = true;
                    } else {
                        self.sync();
                    }
                }
                if marks {
                    self.update();
                }
            }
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
                let answer = if matches!(self.app.pen, Pen::On { .. }) { "pen on" } else { answer };
                eprintln!("Win+Alt+P: {answer}");
            }
            Note::Hotkey(_) => {}
            Note::Timer => {
                // SAFETY: the timer `wake_at` set on the hidden window.
                unsafe { KillTimer(self.hidden, TIMER) };
                self.timer = None;
                self.update();
            }
            Note::Displays => {
                self.monitors = monitors();
                self.sync();
            }
            Note::Foreground => {
                // Esc is everyone's while the pen is on; another program in front needs it back.
                if overlay::wants_escape(self.app.input()) {
                    eprintln!("Another window came to the front, so the pen is off.");
                    self.app.escape(now);
                    self.dirty = true;
                    self.update();
                }
            }
            Note::Quit => {
                self.drop_overlay();
                self.send_outgoing();
                self.arm_hotkeys(now);
                // SAFETY: ends this thread's message loop.
                unsafe { PostQuitMessage(0) };
            }
            Note::Mouse(hwnd, mouse) => self.mouse(hwnd, mouse),
        }
    }

    /// Makes the overlay match what the app wants, sends any status that is due, then updates.
    fn sync(&mut self) {
        let outputs: Vec<Output> = self.monitors.iter().map(|m| m.output.clone()).collect();
        let names: Vec<String> = outputs.iter().map(|o| format!("{} {}×{}", o.name, o.width, o.height)).collect();
        let names = names.join(", ");
        if names != self.printed {
            eprintln!("Monitors: {names}");
            self.printed = names;
        }
        let want = match self.app.target(&outputs) {
            Target::On(o) => Some(o.name.clone()),
            Target::Nowhere | Target::Unplaced(_) => None,
        };
        if self.overlay.as_ref().map(|o| &o.name) != want.as_ref() {
            self.drop_overlay();
            if let Some(m) = self.monitors.iter().find(|m| Some(&m.output.name) == want.as_ref()) {
                self.overlay = self.create_overlay(m);
                if self.overlay.is_some() {
                    eprintln!("Drawing on {}", m.output.name);
                }
            }
        }
        // The same monitor, moved, resized or rescaled: the next frame goes up in its new place.
        if let Some(o) = self.overlay.as_mut()
            && let Some(m) = self.monitors.iter().find(|m| m.output.name == o.name)
        {
            let size = (m.output.width.max(1) as u32, m.output.height.max(1) as u32);
            if (o.origin, o.size, o.scale) != (m.origin, size, m.scale) {
                (o.origin, o.size, o.scale) = (m.origin, size, m.scale);
                self.dirty = true;
            }
        }
        let now = self.now();
        self.app.set_overlay(self.overlay.is_some(), now);
        self.send_status(&outputs);
        self.update();
    }

    fn send_status(&mut self, outputs: &[Output]) {
        // The tab accepts pen changes only while it considers the overlay ready.
        self.send_outgoing();
        let placed = self.overlay.as_ref().map(|o| o.name.as_str());
        if let Some((conn, text)) = self.app.status(outputs, placed) {
            if text.contains("\"why\":\"ambiguous\"") {
                eprintln!("More than one monitor matches the share. Start again with --output and the one you share.");
            } else if text.contains("\"why\":\"no-match\"") {
                eprintln!(
                    "The share matches none of the monitors, so nothing is drawn. Share a whole monitor, and check the name given to --output."
                );
            }
            self.outbox.send(conn, text);
        }
    }

    /// Windows that take nothing until the pen says otherwise.
    fn create_overlay(&self, m: &Monitor) -> Option<Overlay> {
        let ex = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let ink = Layered::new(self.instance, ex | WS_EX_TRANSPARENT)?;
        let bar = Layered::new(self.instance, ex)?;
        Some(Overlay {
            name: m.output.name.clone(),
            origin: m.origin,
            size: (m.output.width.max(1) as u32, m.output.height.max(1) as u32),
            scale: m.scale,
            ink,
            bar,
            pixmap: None,
            bar_pixmap: None,
            shown: false,
            applied: Capture::None,
        })
    }

    fn drop_overlay(&mut self) {
        // Destroying the windows lets go of the mouse capture.
        self.overlay = None;
        self.renderer.clear_ink_cache();
        self.pressed = None;
        self.tracking = None;
        self.pointer = Mouse::Leave;
        self.last_paint = None;
        CURSOR.set(None);
        self.app.set_overlay(false, self.now());
    }

    fn update(&mut self) {
        let now = self.now();
        self.dirty |= self.app.tick(now);
        self.arm_hotkeys(now);
        let bar = self.toolbar();
        let wanted = self.wanted(bar.as_ref());
        if let Some(o) = self.overlay.as_mut() {
            let narrowed = o.applied.before_frame(wanted);
            if narrowed != o.applied {
                o.apply(narrowed);
            }
        }
        self.release_lost_capture();
        let repaint = |g: &Self| {
            g.overlay.as_ref().is_some_and(|o| g.dirty || g.app.board.animating() || o.applied != wanted || !o.shown)
        };
        if repaint(self) && now >= overlay::frame_due(self.last_paint) {
            self.draw(now, bar.as_ref(), wanted);
        }
        let due = overlay::wake(self.app.next_wake(), repaint(self), self.last_paint);
        self.wake_at(due, now);
        self.send_outgoing();
        self.update_cursor();
    }

    /// Esc while the pen is on or about to be; Win+Alt+P while a share is placed.
    fn arm_hotkeys(&mut self, now: f64) {
        let esc = overlay::wants_escape(self.app.input());
        if esc != self.hotkeys.esc {
            // SAFETY: hotkeys on the hidden window, which outlives them.
            if !esc {
                unsafe { UnregisterHotKey(self.hidden, HOTKEY_ESC) };
                self.hotkeys.esc = false;
            } else if unsafe { RegisterHotKey(self.hidden, HOTKEY_ESC, MOD_NOREPEAT, VK_ESCAPE as u32) } != 0 {
                self.hotkeys.esc = true;
            } else {
                eprintln!(
                    "Another program holds Esc ({}), so the pen stays off: there would be no key to stop it.",
                    io::Error::last_os_error()
                );
                self.app.escape(now);
                self.dirty = true;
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
                    eprintln!(
                        "Win+Alt+P won't put the pen on: another program has it ({}).",
                        io::Error::last_os_error()
                    );
                    self.hotkeys.toggle = Toggle::Taken;
                }
            }
            (false, Toggle::On) => {
                // SAFETY: as above.
                unsafe { UnregisterHotKey(self.hidden, HOTKEY_TOGGLE) };
                self.hotkeys.toggle = Toggle::Off;
            }
            (false, Toggle::Taken) => self.hotkeys.toggle = Toggle::Off,
            _ => {}
        }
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
            self.pressed = None;
            // SAFETY: releases this thread's capture; WM_CAPTURECHANGED waits in NOTES.
            unsafe { ReleaseCapture() };
        }
    }

    fn draw(&mut self, now: f64, bar: Option<&Toolbar>, wanted: Capture) {
        let view = self.app.toolbar();
        let marks = self.app.visible(now);
        let provisional = self.app.provisional();
        let Some(o) = self.overlay.as_mut() else { return };
        let (pw, ph) = o.size;
        if o.pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (pw, ph)) {
            o.pixmap = Pixmap::new(pw, ph);
        }
        let Some(pixmap) = o.pixmap.as_mut() else { return };
        let previews: Vec<_> = provisional.iter().map(|(points, color)| (points.as_slice(), *color)).collect();
        // While the pen is on, the toolbar is part of the ink window, which takes every click.
        let in_ink = if wanted == Capture::All { bar.zip(view) } else { None };
        let scene = Scene { marks: &marks, provisional: &previews, toolbar: in_ink };
        let ink_pending = self.renderer.paint(pixmap, &scene, o.scale);
        let floor = u8::from(wanted == Capture::All);
        let mut result = o.ink.upload(pixmap, floor, o.origin);
        if let (Ok(()), Capture::Bar(frame), Some((b, v))) = (&result, wanted, bar.zip(view)) {
            if o.bar_pixmap.as_ref().is_none_or(|p| (p.width(), p.height()) != (frame.w, frame.h)) {
                o.bar_pixmap = Pixmap::new(frame.w.max(1), frame.h.max(1));
            }
            if let Some(px) = o.bar_pixmap.as_mut() {
                px.fill(Color::TRANSPARENT);
                self.renderer.paint_toolbar(px, &frame.local(b, o.scale), &v, o.scale);
                result = o.bar.upload(px, 0, (o.origin.0 + frame.x, o.origin.1 + frame.y));
            }
        }
        if let Err(e) = result {
            // Without its pixels up, the windows mustn't take more than they already do.
            return self.input_failed(&e);
        }
        if !o.shown {
            // SAFETY: a window this overlay owns.
            unsafe { ShowWindow(o.ink.hwnd, SW_SHOWNOACTIVATE) };
            o.shown = true;
        }
        let capture_started = wanted == Capture::All && o.applied != Capture::All;
        let consent_shown = matches!(wanted, Capture::Bar(_)) && o.applied != wanted;
        if wanted != o.applied {
            o.apply(wanted);
        }
        self.dirty = ink_pending;
        self.last_paint = Some(now);
        if consent_shown {
            self.app.consent_shown(now);
        }
        if capture_started {
            self.app.pen_capture_committed();
            self.send_outgoing();
        }
    }

    fn input_failed(&mut self, why: &str) {
        eprintln!("The overlay is taken down: {why}");
        self.drop_overlay();
        let outputs: Vec<Output> = self.monitors.iter().map(|m| m.output.clone()).collect();
        self.send_status(&outputs);
    }

    fn wake_at(&mut self, due: Option<f64>, now: f64) {
        let due = due.filter(|&t| t > now);
        if due == self.timer {
            return;
        }
        self.timer = due;
        // SAFETY: a timer on the hidden window, which outlives it.
        unsafe {
            if let Some(t) = due {
                SetTimer(self.hidden, TIMER, ((t - now).ceil() as u32).max(1), None);
            } else {
                KillTimer(self.hidden, TIMER);
            }
        }
    }

    fn mouse(&mut self, hwnd: HWND, mouse: Mouse) {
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
            Mouse::Move(x, y) => {
                if self.tracking != Some(hwnd) {
                    let mut track = TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    // SAFETY: `track` is a local the call reads.
                    if unsafe { TrackMouseEvent(&mut track) } != 0 {
                        self.tracking = Some(hwnd);
                    }
                }
                match at(x, y) {
                    Some((x, y)) if takes => vec![Pointer::Motion { x, y }],
                    _ => Vec::new(),
                }
            }
            Mouse::Down(x, y) => match at(x, y) {
                Some((x, y)) if takes && self.pressed.is_none() => {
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
            // While the button is down the capture keeps the pointer; a window that no longer takes
            // clicks (the bar, hidden once the pen is on) has nothing to say about it.
            Mouse::Leave => {
                if self.tracking == Some(hwnd) {
                    self.tracking = None;
                }
                if applied && self.pressed.is_none() { vec![Pointer::Leave] } else { Vec::new() }
            }
            // Something else took the mouse mid-press: the press ends here, as if it left.
            Mouse::CaptureLost if pressed => {
                self.pressed = None;
                vec![Pointer::Leave]
            }
            Mouse::CaptureLost => Vec::new(),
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
            (Some(o), Mouse::Move(x, y) | Mouse::Down(x, y) | Mouse::Up(x, y)) => {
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
        // SAFETY: hotkeys and the timer on the hidden window, which outlives Glass.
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
