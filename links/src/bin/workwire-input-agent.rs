// Sakura side. Started as SYSTEM in session 0 (scheduled task), it acts as a
// supervisor that keeps an agent copy of itself running as SYSTEM inside the
// active console session; the agent listens on TCP 4870 and injects the
// forwarded keys and mouse with SendInput on whatever desktop has input (incl. logon/UAC).
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() { eprintln!("workwire-input-agent runs on Windows only"); }

#[cfg(windows)]
fn main() { win::run(); }

#[cfg(windows)]
#[path = "../xfer.rs"]
mod xfer;

#[cfg(windows)]
#[path = "../link.rs"]
mod link;

#[cfg(windows)]
mod win {
    use super::link::{Push, REARM, TIMEOUT, WRITE_TIMEOUT};
    use std::ffi::c_void;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::os::windows::ffi::OsStrExt;
    use std::time::Duration;

    type H = *mut c_void;
    const DIR: &str = r"C:\ProgramData\WorkWire\links";

    #[repr(C)]
    struct StartupInfoW {
        cb: u32, reserved: *mut u16, desktop: *mut u16, title: *mut u16,
        x: u32, y: u32, xs: u32, ys: u32, xc: u32, yc: u32, fill: u32, flags: u32,
        show: u16, cb2: u16, r2: *mut u8, hin: H, hout: H, herr: H,
    }
    #[repr(C)]
    struct ProcInfo { hp: H, ht: H, pid: u32, tid: u32 }
    #[repr(C)]
    struct KeybdInput { vk: u16, scan: u16, flags: u32, time: u32, extra: usize }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MouseInput { dx: i32, dy: i32, data: u32, flags: u32, time: u32, extra: usize }
    #[repr(C)]
    union InputU { ki: std::mem::ManuallyDrop<KeybdInput>, mi: MouseInput }
    #[repr(C)]
    struct Input { typ: u32, u: InputU }

    #[link(name = "kernel32")]
    extern "system" {
        fn WTSGetActiveConsoleSessionId() -> u32;
        fn GetCurrentProcess() -> H;
        fn GetCurrentProcessId() -> u32;
        fn GetCurrentThreadId() -> u32;
        fn ProcessIdToSessionId(pid: u32, sid: *mut u32) -> i32;
        fn WaitForSingleObject(h: H, ms: u32) -> u32;
        fn TerminateProcess(h: H, code: u32) -> i32;
        fn CloseHandle(h: H) -> i32;
        fn GetLastError() -> u32;
        fn LoadLibraryW(n: *const u16) -> H;
        fn GetProcAddress(m: H, n: *const u8) -> *const c_void;
        fn GlobalAlloc(flags: u32, bytes: usize) -> H;
        fn GlobalLock(h: H) -> *mut c_void;
        fn GlobalUnlock(h: H) -> i32;
        fn GlobalFree(h: H) -> H;
        fn GlobalSize(h: H) -> usize;
        fn CreatePipe(r: *mut H, w: *mut H, sa: *const SecAttr, size: u32) -> i32;
        fn SetHandleInformation(h: H, mask: u32, flags: u32) -> i32;
    }

    #[repr(C)]
    struct WinMsg { hwnd: H, message: u32, w: usize, l: isize, time: u32, pt: [i32; 2], private: u32 }

    // ---- shared clipboard (text) ----
    use std::sync::atomic::{AtomicPtr, AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, OnceLock, Weak};
    static OUR_SEQ: AtomicU32 = AtomicU32::new(0);
    static OUR_WINDOW: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
    pub enum ClipReq { Text(String), Files(Vec<std::path::PathBuf>) }
    type ClipJob = (ClipReq, Option<u32>, std::sync::mpsc::Sender<bool>);
    static CLIP_TX: OnceLock<std::sync::mpsc::Sender<ClipJob>> = OnceLock::new();
    const CLIP_DIR: &str = r"C:\ProgramData\WorkWire\clip";
    const CLIP_MAX: usize = 8 << 20;

    // Owner window + message pump on its own thread (Windows sends clipboard
    // messages to the owner synchronously, so it must keep pumping).
    fn clip_thread() -> std::sync::mpsc::Sender<ClipJob> {
        let (tx, rx) = std::sync::mpsc::channel::<ClipJob>();
        std::thread::spawn(move || unsafe {
            let hwnd = CreateWindowExW(0, w("STATIC").as_ptr(), w("workwire-clip").as_ptr(), 0, 0, 0, 0, 0,
                -3isize as H, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut());
            OUR_WINDOW.store(hwnd, Ordering::SeqCst);
            let mut m: WinMsg = std::mem::zeroed();
            loop {
                while PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, 1) != 0 { TranslateMessage(&m); DispatchMessageW(&m); }
                match rx.recv_timeout(Duration::from_millis(30)) {
                    Ok((request, expected, reply)) => {
                        // A slow upload must not replace a more recent copy.
                        let ok = expected.is_some_and(|n| GetClipboardSequenceNumber() != n)
                            || match request {
                                ClipReq::Text(text) => clip_set(hwnd, &text),
                                ClipReq::Files(f) => clip_set_files(hwnd, &f),
                            };
                        let _ = reply.send(ok);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(_) => return,
                }
            }
        });
        tx
    }

    fn open_clip(h: H) -> bool {
        for _ in 0..25 { if unsafe { OpenClipboard(h) } != 0 { return true; } std::thread::sleep(Duration::from_millis(20)); }
        false
    }

    unsafe fn clip_set(hwnd: H, text: &str) -> bool {
        let t = text.replace("\r\n", "\n").replace('\n', "\r\n");
        let u: Vec<u16> = t.encode_utf16().chain(Some(0)).collect();
        let g = GlobalAlloc(2, u.len() * 2);
        if g.is_null() { return false; }
        let p = GlobalLock(g) as *mut u16;
        if p.is_null() { GlobalFree(g); return false; }
        std::ptr::copy_nonoverlapping(u.as_ptr(), p, u.len());
        GlobalUnlock(g);
        if !open_clip(hwnd) { GlobalFree(g); return false; }
        EmptyClipboard();
        let ok = !SetClipboardData(13, g).is_null();
        if !ok { GlobalFree(g); }
        CloseClipboard();
        OUR_SEQ.store(GetClipboardSequenceNumber(), Ordering::SeqCst);
        ok
    }

    // CF_HDROP: DROPFILES header (20 bytes, wide) + double-NUL-terminated path list
    unsafe fn clip_set_files(hwnd: H, files: &[std::path::PathBuf]) -> bool {
        let mut u: Vec<u16> = Vec::new();
        for f in files { u.extend(f.as_os_str().encode_wide()); u.push(0); }
        u.push(0);
        let g = GlobalAlloc(2 | 0x40, 20 + u.len() * 2);
        if g.is_null() { return false; }
        let p = GlobalLock(g) as *mut u8;
        if p.is_null() { GlobalFree(g); return false; }
        *(p as *mut u32) = 20;
        *(p.add(16) as *mut u32) = 1; // fWide
        std::ptr::copy_nonoverlapping(u.as_ptr() as *const u8, p.add(20), u.len() * 2);
        GlobalUnlock(g);
        let eff = GlobalAlloc(2, 4);
        if !eff.is_null() { let q = GlobalLock(eff) as *mut u32; if !q.is_null() { *q = 1; GlobalUnlock(eff); } } // DROPEFFECT_COPY
        if !open_clip(hwnd) {
            GlobalFree(g);
            if !eff.is_null() { GlobalFree(eff); }
            return false;
        }
        EmptyClipboard();
        let ok = !SetClipboardData(15, g).is_null();
        if !ok { GlobalFree(g); }
        if !eff.is_null() && (!ok || SetClipboardData(RegisterClipboardFormatW(w("Preferred DropEffect").as_ptr()), eff).is_null()) {
            GlobalFree(eff);
        }
        CloseClipboard();
        OUR_SEQ.store(GetClipboardSequenceNumber(), Ordering::SeqCst);
        ok
    }

    // ---- OLE clipboard reads ----
    // Explorer and most apps publish through the OLE clipboard; to this SYSTEM agent
    // the Win32 clipboard then shows only the "DataObject" format, so read through
    // OleGetClipboard -> IDataObject::GetData (falls back to Win32 below).
    #[repr(C)]
    struct FormatEtc { cf: u16, ptd: *mut c_void, aspect: u32, lindex: i32, tymed: u32 }
    #[repr(C)]
    struct StgMedium { tymed: u32, h: H, unk: *mut c_void }
    #[link(name = "ole32")]
    extern "system" {
        fn OleInitialize(r: *mut c_void) -> i32;
        fn OleGetClipboard(pp: *mut *mut c_void) -> i32;
        fn ReleaseStgMedium(m: *mut StgMedium);
    }

    fn ole_get(cf: u16) -> Option<Vec<u8>> {
        unsafe {
            OleInitialize(std::ptr::null_mut());
            let mut d: *mut c_void = std::ptr::null_mut();
            let hr = OleGetClipboard(&mut d);
            if hr < 0 || d.is_null() { log("agent", &format!("OleGetClipboard failed: {hr:#x}")); return None; }
            let vt = *(d as *const *const usize);
            let release: extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(*vt.add(2));
            let get_data: extern "system" fn(*mut c_void, *const FormatEtc, *mut StgMedium) -> i32 = std::mem::transmute(*vt.add(3));
            let fe = FormatEtc { cf, ptd: std::ptr::null_mut(), aspect: 1, lindex: -1, tymed: 1 };
            let mut m: StgMedium = std::mem::zeroed();
            let mut out = None;
            if get_data(d, &fe, &mut m) >= 0 {
                if m.tymed == 1 && !m.h.is_null() {
                    let n = GlobalSize(m.h);
                    let p = GlobalLock(m.h) as *const u8;
                    if !p.is_null() { out = Some(std::slice::from_raw_parts(p, n).to_vec()); GlobalUnlock(m.h); }
                }
                ReleaseStgMedium(&mut m);
            }
            release(d);
            out
        }
    }

    fn utf16_z(b: &[u8]) -> Vec<u16> {
        b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
    }

    // DROPFILES (wide) -> paths
    fn parse_hdrop(b: &[u8]) -> Option<Vec<String>> {
        if b.len() < 20 { return None; }
        let off = u32::from_le_bytes(b[0..4].try_into().ok()?) as usize;
        if u32::from_le_bytes(b[16..20].try_into().ok()?) == 0 || off > b.len() { return None; }
        let v: Vec<String> = utf16_z(&b[off..]).split(|&c| c == 0).take_while(|x| !x.is_empty())
            .map(String::from_utf16_lossy).collect();
        (!v.is_empty()).then_some(v)
    }

    fn clip_get_files() -> Option<Vec<String>> {
        ole_get(15).and_then(|b| parse_hdrop(&b)).or_else(clip_get_files_w32)
    }

    fn clip_get() -> Option<String> {
        ole_get(13).map(|b| {
            let u = utf16_z(&b);
            let n = u.iter().position(|&c| c == 0).unwrap_or(u.len());
            String::from_utf16_lossy(&u[..n]).replace("\r\n", "\n")
        }).filter(|t| !t.is_empty()).or_else(clip_get_w32)
    }

    fn clip_get_files_w32() -> Option<Vec<String>> {
        unsafe {
            if IsClipboardFormatAvailable(15) == 0 { return None; }
            if !open_clip(std::ptr::null_mut()) { log("agent", &format!("CF_HDROP: OpenClipboard failed, err {}", GetLastError())); return None; }
            let h = GetClipboardData(15);
            if h.is_null() { log("agent", &format!("CF_HDROP: GetClipboardData failed, err {}", GetLastError())); }
            let mut out = None;
            if !h.is_null() {
                let p = GlobalLock(h) as *const u8;
                if !p.is_null() {
                    let off = *(p as *const u32) as usize;
                    let wide = *(p.add(16) as *const u32) != 0;
                    let mut v = Vec::new();
                    if wide {
                        let mut q = p.add(off) as *const u16;
                        loop {
                            let mut n = 0usize;
                            while *q.add(n) != 0 { n += 1; }
                            if n == 0 { break; }
                            v.push(String::from_utf16_lossy(std::slice::from_raw_parts(q, n)));
                            q = q.add(n + 1);
                        }
                    }
                    out = Some(v);
                    GlobalUnlock(h);
                }
            }
            CloseClipboard();
            out.filter(|v| !v.is_empty())
        }
    }

    // TCP 4872 file service for clipboard files: 'P' = HINOKI uploads (we put them on the
    // clipboard), 'G' = HINOKI downloads paths Sakura announced.
    fn file_server(token: String) {
        let l = loop {
            match TcpListener::bind("0.0.0.0:4872") { Ok(l) => break l, Err(_) => std::thread::sleep(Duration::from_secs(2)) }
        };
        for s in l.incoming().flatten() {
            let t = token.clone();
            std::thread::spawn(move || { let r = file_conn(s, &t); if let Err(e) = r { log("agent", &format!("file transfer: {e}")); } });
        }
    }

    fn file_conn(mut s: TcpStream, token: &str) -> std::io::Result<()> {
        s.set_read_timeout(Some(Duration::from_secs(3)))?;
        let mut len = [0u8; 1];
        s.read_exact(&mut len)?;
        let mut t = vec![0u8; len[0] as usize];
        s.read_exact(&mut t)?;
        if t != token.as_bytes() { return Err(std::io::Error::other("bad token")); }
        s.write_all(b"K")?;
        s.set_read_timeout(Some(Duration::from_secs(60)))?;
        s.set_write_timeout(Some(Duration::from_secs(60)))?;
        let mut op = [0u8; 1];
        s.read_exact(&mut op)?;
        let seq = unsafe { GetClipboardSequenceNumber() };
        match op[0] {
            b'?' => s.write_all(&[b'P', 0, 0])?,
            b'T' => {
                let mut l = [0u8; 4];
                s.read_exact(&mut l)?;
                let len = u32::from_le_bytes(l) as usize;
                if len > CLIP_MAX { return Err(std::io::Error::other("text too large")); }
                let mut bytes = vec![0; len];
                s.read_exact(&mut bytes)?;
                let text = String::from_utf8(bytes).map_err(std::io::Error::other)?;
                set_clip(ClipReq::Text(text), Some(seq))?;
                s.write_all(b"K")?;
            }
            b'P' => {
                let dir = super::xfer::new_stage(std::path::Path::new(CLIP_DIR), 3)?;
                let tops = super::xfer::read_entries(&mut s, &dir)?;
                log("agent", &format!("received {} item(s) from HINOKI", tops.len()));
                set_clip(ClipReq::Files(tops), Some(seq))?;
                s.write_all(b"K")?;
            }
            b'G' => {
                let mut l = [0u8; 4];
                s.read_exact(&mut l)?;
                let len = u32::from_le_bytes(l) as usize;
                if len > CLIP_MAX { return Err(std::io::Error::other("file list too large")); }
                let mut b = vec![0u8; len];
                s.read_exact(&mut b)?;
                let paths: Vec<std::path::PathBuf> = String::from_utf8_lossy(&b).lines().filter(|x| !x.is_empty()).map(std::path::PathBuf::from).collect();
                super::xfer::write_entries(&mut s, &paths)?;
            }
            _ => {}
        }
        Ok(())
    }

    // Helper mode, started by the agent with the signed-in user's token: the clipboard
    // of OLE sources (Explorer, Office, browsers) is only readable from the user's own
    // context. Prints 'F' + path list or 'C' + text to stdout.
    fn clipread() {
        let mut out = std::io::stdout();
        if let Some(f) = clip_get_files() { let _ = out.write_all(b"F"); let _ = out.write_all(f.join("\n").as_bytes()); }
        else if let Some(t) = clip_get() { let _ = out.write_all(b"C"); let _ = out.write_all(t.as_bytes()); }
        let _ = out.flush();
    }

    #[repr(C)]
    struct SecAttr { len: u32, sd: *mut c_void, inherit: i32 }
    #[link(name = "wtsapi32")]
    extern "system" { fn WTSQueryUserToken(sid: u32, tok: *mut H) -> i32; }

    fn read_as_user() -> Option<(u8, String)> {
        use std::os::windows::io::FromRawHandle;
        unsafe {
            let mut sid = 0u32;
            ProcessIdToSessionId(GetCurrentProcessId(), &mut sid);
            let mut tok: H = std::ptr::null_mut();
            if WTSQueryUserToken(sid, &mut tok) == 0 { log("agent", &format!("WTSQueryUserToken failed: {}", GetLastError())); return None; }
            let sa = SecAttr { len: std::mem::size_of::<SecAttr>() as u32, sd: std::ptr::null_mut(), inherit: 1 };
            let (mut r, mut wr): (H, H) = (std::ptr::null_mut(), std::ptr::null_mut());
            if CreatePipe(&mut r, &mut wr, &sa, 0) == 0 { CloseHandle(tok); return None; }
            SetHandleInformation(r, 1, 0);
            let exe = std::env::current_exe().ok()?.to_string_lossy().into_owned();
            let app = w(&exe);
            let mut cmd = w(&format!("\"{exe}\" clipread"));
            let mut desk = w("winsta0\\default");
            let mut si: StartupInfoW = std::mem::zeroed();
            si.cb = std::mem::size_of::<StartupInfoW>() as u32;
            si.desktop = desk.as_mut_ptr();
            si.flags = 0x100; // STARTF_USESTDHANDLES
            si.hout = wr; si.herr = wr;
            let mut pi: ProcInfo = std::mem::zeroed();
            let ok = CreateProcessAsUserW(tok, app.as_ptr(), cmd.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut(),
                1, 0x0800_0000, std::ptr::null_mut(), std::ptr::null(), &mut si, &mut pi);
            let e = GetLastError();
            CloseHandle(wr); CloseHandle(tok);
            if ok == 0 { CloseHandle(r); log("agent", &format!("clipboard helper failed to start: {e}")); return None; }
            CloseHandle(pi.ht);
            let f = std::fs::File::from_raw_handle(r as _);
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || { let mut b = Vec::new(); let _ = f.take(CLIP_MAX as u64 + 1).read_to_end(&mut b); let _ = tx.send(b); });
            let b = match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(b) => b,
                Err(_) => { TerminateProcess(pi.hp, 1); log("agent", "clipboard helper timed out"); Vec::new() }
            };
            CloseHandle(pi.hp);
            let (&k, body) = b.split_first()?;
            (k == b'F' || k == b'C').then(|| (k, String::from_utf8_lossy(body).into_owned()))
        }
    }

    // CloseClipboard may publish another sequence number. Check the owner
    // as well, including while the writer is finishing a multi-format copy.
    fn our_clipboard(seq: u32) -> bool {
        let window = OUR_WINDOW.load(Ordering::SeqCst);
        seq == OUR_SEQ.load(Ordering::SeqCst)
            || (!window.is_null() && unsafe { GetClipboardOwner() } == window)
    }

    // Announce a new Sakura copy to HINOKI: 'F' + path list for files, 'C' + text.
    // Returns false once the link is gone.
    fn clip_check(back: &Mutex<TcpStream>, last: &mut u32) -> bool {
        let seq = unsafe { GetClipboardSequenceNumber() };
        if seq == *last { return true; }
        *last = seq;
        if our_clipboard(seq) { return true; }
        let (kind, body) = if let Some(kb) = read_as_user().filter(|(_, b)| !b.is_empty() && b.len() <= CLIP_MAX) {
            kb
        } else if let Some(files) = clip_get_files() {
            (b'F', files.join("\n"))
        } else if let Some(t) = clip_get().filter(|t| !t.is_empty() && t.len() <= CLIP_MAX) {
            (b'C', t)
        } else {
            let mut fmts = Vec::new();
            unsafe {
                let opened = open_clip(std::ptr::null_mut());
                let mut f = 0u32;
                if opened { loop { f = EnumClipboardFormats(f); if f == 0 { break; } fmts.push(f); } CloseClipboard(); }
                log("agent", &format!("clipboard seq {seq}: nothing usable (opened={opened}, count={}, formats={fmts:?}, owner={:?}, err {})",
                    CountClipboardFormats(), GetClipboardOwner(), GetLastError()));
            }
            return true;
        };
        if body.len() > CLIP_MAX || our_clipboard(seq) || seq != unsafe { GetClipboardSequenceNumber() } { return true; }
        let mut m = vec![kind, 0, 0];
        m.extend_from_slice(&(body.len() as u32).to_le_bytes());
        m.extend_from_slice(body.as_bytes());
        let ok = back.lock().unwrap().write_all(&m).is_ok();
        if kind == b'F' { log("agent", &format!("clipboard seq {seq}: {} files (sent={ok})", body.lines().count())); }
        else { log("agent", &format!("clipboard seq {seq}: text {} bytes (sent={ok})", body.len())); }
        ok
    }

    fn clip_get_w32() -> Option<String> {
        unsafe {
            if !open_clip(std::ptr::null_mut()) { return None; }
            let h = GetClipboardData(13);
            let mut out = None;
            if !h.is_null() {
                let p = GlobalLock(h) as *const u16;
                if !p.is_null() {
                    let mut n = 0usize;
                    while n < CLIP_MAX && *p.add(n) != 0 { n += 1; }
                    out = Some(String::from_utf16_lossy(std::slice::from_raw_parts(p, n)).replace("\r\n", "\n"));
                    GlobalUnlock(h);
                }
            }
            CloseClipboard();
            out
        }
    }

    fn set_clip(request: ClipReq, expected: Option<u32>) -> std::io::Result<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        let queue = CLIP_TX.get_or_init(clip_thread);
        if queue.send((request, expected, tx)).is_ok() && rx.recv_timeout(TIMEOUT) == Ok(true) {
            Ok(())
        } else {
            Err(std::io::Error::other("clipboard unavailable"))
        }
    }
    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(p: H, acc: u32, t: *mut H) -> i32;
        fn DuplicateTokenEx(t: H, acc: u32, sa: *mut c_void, lvl: u32, typ: u32, out: *mut H) -> i32;
        fn SetTokenInformation(t: H, class: u32, info: *const c_void, len: u32) -> i32;
        fn CreateProcessAsUserW(t: H, app: *const u16, cmd: *mut u16, pa: *mut c_void, ta: *mut c_void,
            inherit: i32, flags: u32, env: *mut c_void, cwd: *const u16, si: *mut StartupInfoW, pi: *mut ProcInfo) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn SendInput(n: u32, inputs: *const Input, cb: i32) -> u32;
        fn OpenInputDesktop(flags: u32, inherit: i32, acc: u32) -> H;
        fn GetThreadDesktop(tid: u32) -> H;
        fn SetThreadDesktop(d: H) -> i32;
        fn CloseDesktop(d: H) -> i32;
        fn GetSystemMetrics(i: i32) -> i32;
        fn GetKeyState(vk: i32) -> i16;
        fn OpenClipboard(h: H) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(fmt: u32, h: H) -> H;
        fn GetClipboardData(fmt: u32) -> H;
        fn GetClipboardSequenceNumber() -> u32;
        fn IsClipboardFormatAvailable(fmt: u32) -> i32;
        fn EnumClipboardFormats(fmt: u32) -> u32;
        fn CountClipboardFormats() -> i32;
        fn GetClipboardOwner() -> H;
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
        fn CreateWindowExW(ex: u32, class: *const u16, name: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32,
            parent: H, menu: H, inst: H, param: *mut c_void) -> H;
        fn PeekMessageW(m: *mut WinMsg, h: H, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(m: *const WinMsg) -> i32;
        fn DispatchMessageW(m: *const WinMsg) -> isize;
        fn SetCursorPos(x: i32, y: i32) -> i32;
        fn GetCursorPos(p: *mut [i32; 2]) -> i32;
        fn CreateCursor(inst: H, xh: i32, yh: i32, w: i32, h: i32, and: *const u8, xor: *const u8) -> H;
        fn SetSystemCursor(c: H, id: u32) -> i32;
        fn SystemParametersInfoW(a: u32, b: u32, c: *mut c_void, d: u32) -> i32;
    }

    // Sakura has no mouse of its own, so Mouse Keys keeps Windows drawing the pointer.
    // While HINOKI has control every system cursor is swapped for a transparent one,
    // and the user's scheme is reloaded (SPI_SETCURSORS) when control comes back.
    fn pointer_visible(show: bool) {
        static HIDDEN: Mutex<Option<bool>> = Mutex::new(None);
        let mut hidden = HIDDEN.lock().unwrap();
        if *hidden == Some(!show) { return; }
        let failed = on_input_desktop(|| unsafe {
            if show {
                return if SystemParametersInfoW(0x57, 0, std::ptr::null_mut(), 0) != 0 { String::new() } else { format!("SPI {}", GetLastError()) };
            }
            let (and, xor) = ([0xFFu8; 128], [0u8; 128]);
            let mut failed = String::new();
            for id in [32512u32, 32513, 32514, 32515, 32516, 32631, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651] {
                let c = CreateCursor(std::ptr::null_mut(), 0, 0, 32, 32, and.as_ptr(), xor.as_ptr());
                if c.is_null() || SetSystemCursor(c, id) == 0 { failed += &format!(" {id}:{}", GetLastError()); }
            }
            failed
        });
        if failed.is_empty() { *hidden = Some(!show); } else { log("agent", &format!("pointer_visible({show}) failed:{failed}")); }
    }

    fn read_locks() -> u8 {
        on_input_desktop(|| unsafe { ((GetKeyState(0x90) & 1) as u8) | (((GetKeyState(0x14) & 1) as u8) << 1) })
    }

    fn on_input_desktop<T>(f: impl FnOnce() -> T) -> T {
        unsafe {
            // Windows refuses to close a desktop that is still attached to
            // this thread. Return to its original desktop before releasing it.
            let previous = GetThreadDesktop(GetCurrentThreadId());
            if previous.is_null() { return f(); }
            let d = OpenInputDesktop(0, 0, 0x1000_0000);
            let attached = !d.is_null() && SetThreadDesktop(d) != 0;
            let r = f();
            if attached { SetThreadDesktop(previous); }
            if !d.is_null() { CloseDesktop(d); }
            r
        }
    }

    // virtual screen: x, y, w, h
    fn vscreen() -> (i32, i32, i32, i32) {
        unsafe { (GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78).max(1), GetSystemMetrics(79).max(1)) }
    }

    fn w(s: &str) -> Vec<u16> { std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect() }

    fn log(name: &str, m: &str) {
        let path = format!(r"{DIR}\{name}.log");
        if std::fs::metadata(&path).map(|md| md.len() > 1 << 20).unwrap_or(false) { let _ = std::fs::write(&path, b""); }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(format!(r"{DIR}\{name}.log")) {
            let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let _ = writeln!(f, "{t} {m}");
        }
    }

    pub fn run() {
        let _ = std::fs::create_dir_all(DIR);
        let mut sid = 0u32;
        unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut sid) };
        let arg = std::env::args().nth(1);
        if arg.as_deref() == Some("clipread") { return clipread(); }
        if arg.as_deref() == Some("agent") || sid != 0 { agent() } else { supervisor() }
    }

    fn supervisor() {
        log("supervisor", "start");
        let exe = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        loop {
            let sid = unsafe { WTSGetActiveConsoleSessionId() };
            if sid == u32::MAX || sid == 0 { std::thread::sleep(Duration::from_secs(2)); continue; }
            match spawn_in_session(&exe, sid) {
                Ok(hp) => {
                    log("supervisor", &format!("agent started in session {sid}"));
                    loop {
                        if unsafe { WaitForSingleObject(hp, 1000) } == 0 { log("supervisor", "agent exited"); break; }
                        if unsafe { WTSGetActiveConsoleSessionId() } != sid {
                            unsafe { TerminateProcess(hp, 0) };
                            log("supervisor", "console session changed");
                            break;
                        }
                    }
                    unsafe { CloseHandle(hp) };
                }
                Err(e) => log("supervisor", &format!("spawn failed: {e}")),
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }

    fn spawn_in_session(exe: &str, sid: u32) -> Result<H, u32> {
        unsafe {
            let mut tok: H = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), 0xF01FF, &mut tok) == 0 { return Err(GetLastError()); }
            let mut dup: H = std::ptr::null_mut();
            let ok = DuplicateTokenEx(tok, 0x02000000, std::ptr::null_mut(), 2, 1, &mut dup);
            CloseHandle(tok);
            if ok == 0 { return Err(GetLastError()); }
            if SetTokenInformation(dup, 12, &sid as *const u32 as *const c_void, 4) == 0 { let e = GetLastError(); CloseHandle(dup); return Err(e); }
            let app = w(exe);
            let mut cmd = w(&format!("\"{exe}\" agent"));
            let mut desk = w("winsta0\\default");
            let mut si: StartupInfoW = std::mem::zeroed();
            si.cb = std::mem::size_of::<StartupInfoW>() as u32;
            si.desktop = desk.as_mut_ptr();
            let mut pi: ProcInfo = std::mem::zeroed();
            let ok = CreateProcessAsUserW(dup, app.as_ptr(), cmd.as_mut_ptr(), std::ptr::null_mut(), std::ptr::null_mut(),
                0, 0x0800_0000, std::ptr::null_mut(), std::ptr::null(), &mut si, &mut pi);
            let e = GetLastError();
            CloseHandle(dup);
            if ok == 0 { return Err(e); }
            CloseHandle(pi.ht);
            Ok(pi.hp)
        }
    }

    fn agent() {
        log("agent", "start");
        let token = std::fs::read_to_string(format!(r"{DIR}\token")).unwrap_or_default().trim().to_string();
        if token.is_empty() { log("agent", "no token"); return; }
        pointer_visible(false);
        { let t = token.clone(); std::thread::spawn(move || file_server(t)); }
        let l = loop {
            match TcpListener::bind("0.0.0.0:4870") { Ok(l) => break l, Err(e) => { log("agent", &format!("bind: {e}")); std::thread::sleep(Duration::from_secs(2)); } }
        };
        for s in l.incoming().flatten() {
            let t = token.clone();
            std::thread::spawn(move || { let p = s.peer_addr().map(|a| a.to_string()).unwrap_or_default(); let r = conn(s, &t); log("agent", &format!("{p} closed: {r:?}")); });
        }
    }

    fn conn(mut s: TcpStream, token: &str) -> std::io::Result<()> {
        s.set_nodelay(true)?;
        s.set_read_timeout(Some(Duration::from_secs(3)))?;
        let mut len = [0u8; 1];
        s.read_exact(&mut len)?;
        let mut t = vec![0u8; len[0] as usize];
        s.read_exact(&mut t)?;
        if t != token.as_bytes() { return Err(std::io::Error::other("bad token")); }
        s.write_all(b"K")?;
        s.set_write_timeout(Some(WRITE_TIMEOUT))?;
        let mut m = [0u8; 5];
        s.read_exact(&mut m)?;
        if m[0] == 8 {
            // Exercise the same desktop attachment as the pointer path, read
            // only. Never replace a running session for a health check.
            let mut p = [0; 2];
            let ok = on_input_desktop(|| unsafe { GetCursorPos(&mut p) }) != 0;
            return s.write_all(&[if ok { b'P' } else { b'E' }, 0, 0]);
        }
        let watchdog = m[0] == 7;
        s.set_read_timeout(watchdog.then_some(TIMEOUT))?;
        let clipboard = !watchdog || m[1] != 0;
        // Weak ownership avoids retaining the last closed socket. Serialize
        // injection so the previous session's key-ups finish before new input.
        static CURRENT: Mutex<Weak<TcpStream>> = Mutex::new(Weak::new());
        static INPUT: Mutex<()> = Mutex::new(());
        let s = Arc::new(s);
        if let Some(old) = std::mem::replace(&mut *CURRENT.lock().unwrap(), Arc::downgrade(&s)).upgrade() {
            let _ = old.shutdown(std::net::Shutdown::Both);
        }
        let _input = INPUT.lock().unwrap();
        pointer_visible(true);
        let mut reader = &*s;
        let back = Arc::new(Mutex::new(s.try_clone()?));
        // Closing the sender wakes the watcher for one last check. The input
        // loop never waits for an OLE owner to finish rendering its clipboard.
        let (finish, done) = std::sync::mpsc::channel::<()>();
        if clipboard {
            let back = back.clone();
            let mut last = unsafe { GetClipboardSequenceNumber() };
            std::thread::spawn(move || loop {
                let ending = !matches!(done.recv_timeout(Duration::from_millis(200)),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout));
                if !clip_check(&back, &mut last) || ending { break; }
            });
        }
        // Vertical calibration: Sakura y = y0 + fraction_of_HINOKI_height * span
        // (C:\ProgramData\WorkWire\links\ymap = "y0 span"; default: full screen).
        let (vx0, vy0, vw0, vh0) = vscreen();
        let _ = (vx0, vw0);
        let ymap: (f64, f64) = std::fs::read_to_string(format!(r"{DIR}\ymap")).ok()
            .and_then(|t| { let v: Vec<f64> = t.split_whitespace().filter_map(|x| x.parse().ok()).collect(); (v.len() == 2 && v[1] > 0.0).then(|| (v[0], v[1])) })
            .unwrap_or((vy0 as f64, (vh0 - 1) as f64));
        let mut side: Option<i16> = None; // 0: Sakura is right of HINOKI (shared edge = our left)
        let mut left = false;
        let mut push: i32 = 0;   // outward travel needed at the shared edge (from HINOKI)
        let mut pressure = Push::default();
        let mut push_ms: u128 = 0;
        let mut rearm = std::time::Instant::now();
        let mut held = std::collections::BTreeSet::new();
        let mut first = true;
        while first || reader.read_exact(&mut m).is_ok() {
            first = false;
            if left { continue; }
            let a = u16::from_le_bytes([m[1], m[2]]);
            let b = i16::from_le_bytes([m[3], m[4]]);
            match m[0] {
                1 => {
                    let dx = a as i16 as i32;
                    let mut p = [0i32; 2];
                    let moved = on_input_desktop(|| {
                        let i = mouse_input(dx, b as i32, 0, 0x1);
                        unsafe {
                            SendInput(1, &i, std::mem::size_of::<Input>() as i32) == 1 && GetCursorPos(&mut p) != 0
                        }
                    });
                    if let Some(sd) = side {
                        let (vx, _, vw, _) = vscreen();
                        let at_edge = if sd == 0 { p[0] <= vx } else { p[0] >= vx + vw - 1 };
                        let now = std::time::Instant::now();
                        if !moved || !at_edge || !held.is_empty() || now < rearm {
                            pressure = Push::default();
                            continue;
                        }
                        let outward = if sd == 0 { -dx } else { dx };
                        if pressure.advance(outward, now, push, push_ms) {
                            let y = (((p[1] as f64 - ymap.0) / ymap.1).clamp(0.0, 1.0) * 65534.0) as u16;
                            let yb = y.to_le_bytes();
                            if back.lock().unwrap().write_all(&[b'L', yb[0], yb[1]]).is_err() { break; }
                            left = true;
                            pointer_visible(false);
                        }
                    }
                    continue;
                }
                7 => {
                    if back.lock().unwrap().write_all(&[b'P', 0, 0]).is_err() { break; }
                    continue;
                }
                6 => {
                    // HINOKI clipboard text: length in a (low 16) | b (high 16), then UTF-8 bytes
                    let len = (a as usize) | ((b as u16 as usize) << 16);
                    if len > CLIP_MAX { break; }
                    let mut t = vec![0u8; len];
                    if reader.read_exact(&mut t).is_err() { break; }
                    if let Ok(t) = String::from_utf8(t) { let _ = set_clip(ClipReq::Text(t), None); }
                    continue;
                }
                5 => { push = a as i32; push_ms = b.max(0) as u128; continue; }
                4 => {
                    // match HINOKI's Num Lock (bit0) / Caps Lock (bit1)
                    for (bit, vk, code) in [(1u16, 0x90, 69u16), (2, 0x14, 58)] {
                        let on = on_input_desktop(|| unsafe { GetKeyState(vk) } & 1) != 0;
                        if on != (a & bit != 0) { inject(code, true); inject(code, false); }
                    }
                    continue;
                }
                3 => {
                    side = Some(b);
                    rearm = std::time::Instant::now() + REARM;
                    if a != 0xFFFF {
                        let (vx, vy, vw, vh) = vscreen();
                        let x = if b == 0 { vx + 2 } else { vx + vw - 3 };
                        let y = ((ymap.0 + (a as f64 / 65534.0) * ymap.1) as i32).clamp(vy, vy + vh - 1);
                        on_input_desktop(|| unsafe { SetCursorPos(x, y) });
                    }
                    continue;
                }
                2 => {
                    if a != 0 { mouse(0, 0, a as i16 as i32 as u32, 0x800); }
                    if b != 0 { mouse(0, 0, b as i32 as u32, 0x1000); }
                    continue;
                }
                0 => {}
                _ => continue,
            }
            let code = a;
            let down = b != 0;
            if down && b == 1 && (code == 69 || code == 58) {
                // after the toggle lands, report Sakura's real lock state back (fresh thread = fresh key-state snapshot)
                let w = back.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(60));
                    let l = read_locks();
                    let _ = w.lock().unwrap().write_all(&[b'S', l, 0]);
                });
            }
            if down { held.insert(code); } else { held.remove(&code); }
            if down && code == 111 && (held.contains(&29) || held.contains(&97)) && (held.contains(&56) || held.contains(&100)) {
                send_sas();
                continue;
            }
            inject(code, down);
        }
        for k in held { inject(k, false); }
        pointer_visible(false);
        drop(finish);
        Ok(())
    }

    // evdev keycode -> (set-1 scancode, extended)
    fn map(code: u16) -> Option<(u16, bool)> {
        Some(match code {
            1..=68 | 71..=83 | 87 | 88 => (code, false),
            69 => (0x45, true), // Num Lock
            86 => (0x56, false),
            89 => (0x73, false),
            96 => (0x1C, true), 97 => (0x1D, true), 98 => (0x35, true), 99 => (0x37, true),
            100 => (0x38, true), 102 => (0x47, true), 103 => (0x48, true), 104 => (0x49, true),
            105 => (0x4B, true), 106 => (0x4D, true), 107 => (0x4F, true), 108 => (0x50, true),
            109 => (0x51, true), 110 => (0x52, true), 111 => (0x53, true),
            113 => (0x20, true), 114 => (0x2E, true), 115 => (0x30, true),
            124 => (0x7D, false),
            125 => (0x5B, true), 126 => (0x5C, true), 127 => (0x5D, true),
            163 => (0x19, true), 164 => (0x22, true), 165 => (0x10, true), 166 => (0x24, true),
            _ => return None,
        })
    }

    fn send(i: &Input) {
        on_input_desktop(|| unsafe { SendInput(1, i, std::mem::size_of::<Input>() as i32) });
    }

    fn mouse_input(dx: i32, dy: i32, data: u32, flags: u32) -> Input {
        Input { typ: 0, u: InputU { mi: MouseInput { dx, dy, data, flags, time: 0, extra: 0 } } }
    }

    fn mouse(dx: i32, dy: i32, data: u32, flags: u32) {
        send(&mouse_input(dx, dy, data, flags));
    }

    fn inject(code: u16, down: bool) {
        // mouse buttons: BTN_LEFT..BTN_EXTRA
        let btn = match code {
            272 => Some((if down { 0x2 } else { 0x4 }, 0)),
            273 => Some((if down { 0x8 } else { 0x10 }, 0)),
            274 => Some((if down { 0x20 } else { 0x40 }, 0)),
            275 | 277 => Some((if down { 0x80 } else { 0x100 }, 1)),
            276 | 278 => Some((if down { 0x80 } else { 0x100 }, 2)),
            _ => None,
        };
        if let Some((f, x)) = btn { mouse(0, 0, x, f); return; }
        let mut ki = KeybdInput { vk: 0, scan: 0, flags: 0, time: 0, extra: 0 };
        if code == 119 { // Pause
            ki.vk = 0x13;
            ki.flags = if down { 0 } else { 2 };
        } else if code == 69 { // Num Lock
            ki.vk = 0x90;
            ki.scan = 0x45;
            ki.flags = 0x1 | if down { 0 } else { 2 };
        } else if let Some((sc, ext)) = map(code) {
            ki.scan = sc;
            ki.flags = 0x8 | if ext { 0x1 } else { 0 } | if down { 0 } else { 0x2 };
        } else { return; }
        send(&Input { typ: 1, u: InputU { ki: std::mem::ManuallyDrop::new(ki) } });
    }

    fn send_sas() {
        unsafe {
            let m = LoadLibraryW(w("sas.dll").as_ptr());
            if m.is_null() { return; }
            let f = GetProcAddress(m, b"SendSAS\0".as_ptr());
            if f.is_null() { return; }
            let f: extern "system" fn(i32) = std::mem::transmute(f);
            f(0);
        }
    }
}
