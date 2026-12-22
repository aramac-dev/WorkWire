// HINOKI side: reads the physical keyboard and mouse via evdev. Scroll Lock
// toggles "remote" mode: both devices are grabbed (HINOKI stops seeing them)
// and their events are forwarded to Sakura. Toggle again (or any link error)
// releases them.
//
// Wire format (5 bytes per message):
//   [0, code u16, value i16]  key / mouse button (0 up, 1 down, 2 repeat)
//   [1, dx i16,   dy i16]     relative pointer motion
//   [2, v i16,    h i16]      wheel, 120 units per notch
//   [4, locks u16, 0]         lock sync: bit0 Num Lock, bit1 Caps Lock
//   [5, push u16, ms i16]     edge resistance: cross after `push` outward travel or `ms` of steady pushing
//   [6, len lo,   len hi]     followed by len bytes: HINOKI clipboard text (UTF-8)
//   [7, clipboard, 0]         heartbeat, reply 'P'. First packet enables the watchdog.
//   [8, 0, 0]                 non-interactive check, reply 'P' without claiming input
//   [3, y u16,    side i16]   enter: y = height fraction*65535 (0xFFFF = keep
//                             cursor), side 0 = Sakura is right of HINOKI, 1 = left
// Sakura -> HINOKI: [b'L', y u16]  pointer left Sakura through the shared edge.
//                   [b'S', locks, 0]  real lock state;  [b'C', 0, 0, len u32, bytes]  Sakura clipboard text.
//
// Edge switching (Synergy style) uses the GNOME InputCapture portal: a pointer
// barrier on HINOKI's outer edge activates capture, we grab evdev and go remote;
// when Sakura reports the pointer leaving, capture is released at the matching y.
#[cfg(not(target_os = "linux"))]
fn main() { eprintln!("kbdlink-send runs on Linux only"); }

#[cfg(target_os = "linux")]
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--clip-test") => linux::clip_test(),
        Some("--check") => linux::check(),
        Some("--restore-cursor") => pointer::restore(),
        _ => linux::run(),
    }
}

#[cfg(target_os = "linux")]
#[path = "../link.rs"]
mod link;

// HINOKI's pointer is hidden while Sakura has control by the GNOME Shell extension in
// gnome-extension/ (kbdlink-pointer@aramac.dev), which inhibits cursor visibility in the
// compositor. Nothing reloads in the apps, and the extension shows the pointer again if
// this process leaves the bus. `~/.config/kbdlink/hide_cursor` = off disables.
#[cfg(target_os = "linux")]
pub mod pointer {
    use std::process::Command;
    use std::sync::mpsc::{channel, Sender};
    use std::sync::OnceLock;

    /// An earlier build switched the cursor theme instead; put a theme it left behind back.
    pub fn restore() {
        let get = Command::new("gsettings").args(["get", "org.gnome.desktop.interface", "cursor-theme"]).output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
        if get == "'kbdlink-blank'" {
            let _ = Command::new("gsettings").args(["set", "org.gnome.desktop.interface", "cursor-theme", "Adwaita"]).status();
        }
        let home = std::env::var("HOME").unwrap_or_default();
        let _ = std::fs::remove_dir_all(format!("{home}/.local/share/icons/kbdlink-blank"));
        let _ = std::fs::remove_file(format!("{home}/.config/kbdlink/cursor-theme"));
    }

    fn worker() -> Option<&'static Sender<bool>> {
        static TX: OnceLock<Option<Sender<bool>>> = OnceLock::new();
        TX.get_or_init(|| {
            let home = std::env::var("HOME").unwrap_or_default();
            if std::fs::read_to_string(format!("{home}/.config/kbdlink/hide_cursor")).map(|t| t.trim() == "off").unwrap_or(false) { return None; }
            let (tx, rx) = channel::<bool>();
            std::thread::spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
                let mut conn: Option<zbus::Connection> = None;
                let mut warned = false;
                while let Ok(mut hide) = rx.recv() {
                    while let Ok(h) = rx.try_recv() { hide = h; } // only the latest state matters
                    if conn.is_none() { conn = rt.block_on(zbus::Connection::session()).ok(); }
                    let Some(c) = conn.as_ref() else { continue };
                    let r = rt.block_on(c.call_method(Some("org.gnome.Shell"), "/dev/aramac/KbdLink/Pointer",
                        Some("dev.aramac.KbdLink.Pointer"), "SetHidden", &(hide,)));
                    match r {
                        Ok(_) => warned = false,
                        Err(e) if !warned => { eprintln!("kbdlink-send: pointer extension unavailable: {e}"); warned = true; }
                        Err(_) => {}
                    }
                }
            });
            Some(tx)
        }).as_ref()
    }

    pub fn init() { restore(); hide(false); }
    pub fn hide(on: bool) { if let Some(tx) = worker() { let _ = tx.send(on); } }
}

#[cfg(target_os = "linux")]
#[path = "../xfer.rs"]
mod xfer;

#[cfg(target_os = "linux")]
pub mod linux {
    use std::collections::BTreeSet;
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::os::unix::io::AsRawFd;
    use std::sync::mpsc::{channel, Sender};
    use std::time::{Duration, Instant};
    use super::link::{PING, TIMEOUT, WRITE_TIMEOUT, REARM, Push};

    extern "C" { fn ioctl(fd: i32, req: u64, ...) -> i32; }
    const EVIOCGRAB: u64 = 0x4004_4590;
    const EV_SYN: u16 = 0;
    const EV_KEY: u16 = 1;
    const EV_REL: u16 = 2;
    const EV_LED: u16 = 0x11;
    const LED_SCROLLL: u16 = 2;
    const KEY_SCROLLLOCK: u16 = 70;

    // Every physical keyboard and mouse under /dev/input/by-id is used; plugging
    // in another one is picked up within 2 s.
    fn device_kind(name: &str, names: &[String]) -> Option<bool> {
        if name.ends_with("-event-kbd") { return Some(true); }
        if name.ends_with("-event-mouse") { return Some(false); }
        // Some USB keyboards put volume, playback and horizontal scroll on
        // a second interface. Do not take a webcam or unrelated input device.
        let (base, _) = name.rsplit_once("-event-if")?;
        if !names.contains(&format!("{base}-event-kbd")) { return None; }
        let path = std::fs::canonicalize(format!("/dev/input/by-id/{name}")).ok()?;
        let label = std::fs::read_to_string(std::path::Path::new("/sys/class/input")
            .join(path.file_name()?).join("device/name")).ok()?;
        label.trim_end().ends_with("Consumer Control").then_some(false)
    }

    pub enum Msg {
        Opened(usize, File, bool), Closed(usize), Ev(u16, u16, i32),
        EdgeEnter(f64, f64), EdgeClosed, Leave(u64, f64), Lost(u64),
        Locks(u64, u8), Clip(u64, String), ClipFiles(u64, Vec<String>),
    }

    /// What the edge thread should do with an active capture.
    pub enum Rel { Entry(f64) /* release where it hit, shifted by dy px */, Frac(f64) /* land at HINOKI height fraction */ }

    fn push_threshold() -> i32 {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(format!("{home}/.config/kbdlink/push")).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(150)
    }

    fn push_ms() -> u128 {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(format!("{home}/.config/kbdlink/push_ms")).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(400)
    }

    struct Pending { y: f64, zh: f64, push: Push, back: i32, vert: i32, last: Instant }

    fn side_right() -> bool {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(format!("{home}/.config/kbdlink/side")).map(|s| s.trim() != "left").unwrap_or(true)
    }

    fn log(m: &str) { eprintln!("kbdlink-send: {m}"); }

    fn grab(f: &File, on: bool) -> bool { unsafe { ioctl(f.as_raw_fd(), EVIOCGRAB, on as i32) == 0 } }

    // A local key/button down must have its release on the same desktop.
    fn pressed(f: &File) -> bool {
        const EVIOCGKEY96: u64 = 0x8060_4518;
        let mut bits = [0u8; 96];
        unsafe { ioctl(f.as_raw_fd(), EVIOCGKEY96, bits.as_mut_ptr()) >= 0 && bits.iter().any(|&b| b != 0) }
    }

    fn led(f: &mut File, on: bool) {
        let mut ev = [0u8; 24];
        ev[16..18].copy_from_slice(&EV_LED.to_le_bytes());
        ev[18..20].copy_from_slice(&LED_SCROLLL.to_le_bytes());
        ev[20..24].copy_from_slice(&(on as i32).to_le_bytes());
        let _ = f.write_all(&ev);
    }

    const EVIOCGLED8: u64 = 0x8008_4519;
    const KEY_NUMLOCK: u16 = 69;
    const KEY_CAPSLOCK: u16 = 58;

    // HINOKI lock state as shown by the keyboard LEDs (bit0 num, bit1 caps)
    fn read_locks(f: &File) -> u8 {
        let mut b = [0u8; 8];
        unsafe { ioctl(f.as_raw_fd(), EVIOCGLED8, b.as_mut_ptr()) };
        b[0] & 3
    }

    fn led_locks(f: &mut File, locks: u8) {
        for (bit, led) in [(1u8, 0u16), (2, 1)] {
            let mut ev = [0u8; 24];
            ev[16..18].copy_from_slice(&EV_LED.to_le_bytes());
            ev[18..20].copy_from_slice(&led.to_le_bytes());
            ev[20..24].copy_from_slice(&((locks & bit != 0) as i32).to_le_bytes());
            let _ = f.write_all(&ev);
        }
    }

    // virtual keyboard used only to toggle HINOKI's Num/Caps Lock after returning
    fn uinput() -> Option<File> {
        let f = OpenOptions::new().write(true).open("/dev/uinput").ok()?;
        let fd = f.as_raw_fd();
        unsafe {
            if ioctl(fd, 0x4004_5564, EV_KEY as i32) != 0 { return None; }
            ioctl(fd, 0x4004_5565, KEY_NUMLOCK as i32);
            ioctl(fd, 0x4004_5565, KEY_CAPSLOCK as i32);
            let mut setup = [0u8; 92];
            setup[0..2].copy_from_slice(&3u16.to_le_bytes()); // BUS_USB
            setup[2..4].copy_from_slice(&0x4b4cu16.to_le_bytes());
            setup[4..6].copy_from_slice(&0x0001u16.to_le_bytes());
            let name = b"kbdlink lock sync";
            setup[8..8 + name.len()].copy_from_slice(name);
            if ioctl(fd, 0x405c_5503, setup.as_ptr()) != 0 { return None; }
            if ioctl(fd, 0x5501) != 0 { return None; }
        }
        Some(f)
    }

    fn tap(ui: &mut File, key: u16) {
        let ev = |t: u16, c: u16, v: i32| { let mut e = [0u8; 24]; e[16..18].copy_from_slice(&t.to_le_bytes()); e[18..20].copy_from_slice(&c.to_le_bytes()); e[20..24].copy_from_slice(&v.to_le_bytes()); e };
        for v in [1, 0] { let _ = ui.write_all(&ev(EV_KEY, key, v)); let _ = ui.write_all(&ev(EV_SYN, 0, 0)); }
    }

    // after ungrabbing: bring HINOKI's locks to what was toggled on Sakura
    fn sync_back(ui: &mut Option<File>, entry: u8, locks: u8) {
        let Some(u) = ui.as_mut() else { return };
        if (entry ^ locks) & 1 != 0 { tap(u, KEY_NUMLOCK); }
        if (entry ^ locks) & 2 != 0 { tap(u, KEY_CAPSLOCK); }
    }

    fn connect(addr: &SocketAddr, token: &[u8]) -> std::io::Result<TcpStream> {
        let mut s = TcpStream::connect_timeout(addr, WRITE_TIMEOUT)?;
        s.set_nodelay(true)?;
        s.set_write_timeout(Some(WRITE_TIMEOUT))?;
        s.set_read_timeout(Some(WRITE_TIMEOUT))?;
        super::xfer::auth(&mut s, token)?;
        s.set_read_timeout(Some(TIMEOUT))?;
        Ok(s)
    }

    fn token() -> Vec<u8> {
        let home = std::env::var("HOME").unwrap_or_default();
        let t = std::fs::read_to_string(format!("{home}/.config/kbdlink/token")).expect("token file");
        t.trim().as_bytes().to_vec()
    }

    pub fn check() {
        let token = token();
        for (port, request) in [(4870, &msg(8, 0, 0)[..]), (4872, &b"?"[..])] {
            let addr = SocketAddr::from(([192, 168, 8, 103], port));
            let start = Instant::now();
            let mut s = connect(&addr, &token).expect("connect to Sakura");
            s.write_all(request).expect("send check");
            let mut reply = [0; 3];
            s.read_exact(&mut reply).expect("check reply");
            assert_eq!(reply, [b'P', 0, 0]);
            println!("Sakura {port} OK ({:.1} ms)", start.elapsed().as_secs_f64() * 1000.0);
        }
    }

    fn msg(kind: u8, a: i32, b: i32) -> [u8; 5] {
        let a = a.clamp(-32768, 65535) as u16; // key codes/y are u16, deltas i16
        let b = b.clamp(-32768, 32767) as i16;
        [kind, a as u8, (a >> 8) as u8, b as u8, (b >> 8) as u8]
    }

    fn spawn_back(s: &TcpStream, g: u64, tx: Sender<Msg>) -> std::io::Result<()> {
        let mut r = s.try_clone()?;
        std::thread::Builder::new().spawn(move || {
            let mut b = [0u8; 3];
            while r.read_exact(&mut b).is_ok() {
                let event = match b[0] {
                    b'P' => continue,
                    b'L' => {
                        // The watcher may still be finishing a slow OLE copy.
                        let _ = r.set_read_timeout(Some(Duration::from_secs(7)));
                        Msg::Leave(g, u16::from_le_bytes([b[1], b[2]]) as f64 / 65534.0)
                    }
                    b'S' => Msg::Locks(g, b[1] & 3),
                    b'F' | b'C' => {
                        let mut l = [0u8; 4];
                        if r.read_exact(&mut l).is_err() { break; }
                        let len = u32::from_le_bytes(l) as usize;
                        if len > super::clip::MAX { break; }
                        let mut t = vec![0u8; len];
                        if r.read_exact(&mut t).is_err() { break; }
                        let Ok(t) = String::from_utf8(t) else { continue };
                        if b[0] == b'F' {
                            Msg::ClipFiles(g, t.lines().filter(|x| !x.is_empty()).map(String::from).collect())
                        } else { Msg::Clip(g, t) }
                    }
                    _ => break,
                };
                if tx.send(event).is_err() { return; }
            }
            let _ = tx.send(Msg::Lost(g));
        })?;
        Ok(())
    }

    #[test]
    fn idle_disconnect_returns_control_without_an_input_event() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        let (tx, rx) = channel();
        spawn_back(&client, 12, tx).unwrap();
        drop(peer);
        assert!(matches!(rx.recv_timeout(Duration::from_secs(1)), Ok(Msg::Lost(12))));
    }

    fn transfer(addr: &SocketAddr, token: &[u8]) -> std::io::Result<TcpStream> {
        let s = connect(addr, token)?;
        let idle = Some(Duration::from_secs(60));
        s.set_read_timeout(idle)?;
        s.set_write_timeout(idle)?;
        Ok(s)
    }

    fn scanner(tx: Sender<Msg>) {
        let active = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashSet::<String>::new()));
        let mut next = 0usize;
        loop {
            if let Ok(rd) = std::fs::read_dir("/dev/input/by-id") {
                let mut names: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
                names.sort();
                for n in &names {
                    let Some(kbd) = device_kind(n, &names) else { continue };
                    let path = format!("/dev/input/by-id/{n}");
                    if !active.lock().unwrap().insert(path.clone()) { continue; }
                    let (tx, active, idx) = (tx.clone(), active.clone(), next);
                    next += 1;
                    std::thread::spawn(move || {
                        reader(idx, &path, kbd, &tx);
                        active.lock().unwrap().remove(&path);
                    });
                }
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    }

    fn reader(idx: usize, path: &str, kbd: bool, tx: &Sender<Msg>) {
        {
            if let Ok(f) = OpenOptions::new().read(true).write(true).open(path) {
                log(&format!("opened {path}"));
                if let Ok(c) = f.try_clone() { let _ = tx.send(Msg::Opened(idx, c, kbd)); }
                let mut f = f;
                let mut buf = [0u8; 24 * 64];
                while let Ok(n) = f.read(&mut buf) {
                    if n == 0 { break; }
                    for ev in buf[..n].chunks_exact(24) {
                        let typ = u16::from_le_bytes([ev[16], ev[17]]);
                        let code = u16::from_le_bytes([ev[18], ev[19]]);
                        let val = i32::from_le_bytes([ev[20], ev[21], ev[22], ev[23]]);
                        if tx.send(Msg::Ev(typ, code, val)).is_err() { return; }
                    }
                }
                log(&format!("lost {path}"));
                let _ = tx.send(Msg::Closed(idx));
            }
        }
    }

    fn kbd_files<'a>(devs: &'a mut [Option<File>], is_kbd: &'a [bool]) -> impl Iterator<Item = &'a mut File> {
        devs.iter_mut().zip(is_kbd).filter(|(_, k)| **k).filter_map(|(d, _)| d.as_mut())
    }

    fn first_kbd_locks(devs: &[Option<File>], is_kbd: &[bool]) -> u8 {
        devs.iter().zip(is_kbd).filter(|(_, k)| **k).find_map(|(d, _)| d.as_ref()).map(read_locks).unwrap_or(0)
    }

    pub fn clip_test() {
        let c = super::clip::spawn();
        std::thread::sleep(Duration::from_millis(1500));
        // KBDLINK_CLIP_SET=text: own the clipboard with that text for 6 s, so another app can paste it
        if let Ok(t) = std::env::var("KBDLINK_CLIP_SET") {
            let _ = c.send(super::clip::Cmd::Set(super::clip::Data::Text(t), None));
            std::thread::sleep(Duration::from_secs(6));
            return;
        }
        // KBDLINK_CLIP_FILES=path[:path..]: offer those files the way a Sakura copy lands, for 20 s
        if let Ok(t) = std::env::var("KBDLINK_CLIP_FILES") {
            let f = t.split(':').map(std::path::PathBuf::from).collect();
            let _ = c.send(super::clip::Cmd::Set(super::clip::Data::Files(f), None));
            std::thread::sleep(Duration::from_secs(20));
            return;
        }
        for _ in 0..3 {
            let (rtx, rrx) = channel();
            let _ = c.send(super::clip::Cmd::Get(rtx));
            match rrx.recv_timeout(Duration::from_secs(3)) {
                Ok(Some((n, super::clip::Data::Files(f)))) => println!("copy #{n}: files {f:?}"),
                Ok(Some((n, super::clip::Data::Text(t)))) => println!("copy #{n}: text {:?}", &t[..t.len().min(80)]),
                other => println!("nothing ({})", if other.is_ok() { "empty" } else { "timeout" }),
            }
            std::thread::sleep(Duration::from_millis(700));
        }
    }

    #[derive(Default)]
    struct Motion { dx: i32, dy: i32, v: i32, h: i32, low_v: i32, low_h: i32 }

    impl Motion {
        fn add(&mut self, code: u16, val: i32) {
            match code {
                0 => self.dx += val, 1 => self.dy += val,
                6 => self.low_h += val, 8 => self.low_v += val,
                11 => self.v += val, 12 => self.h += val,
                _ => {}
            }
        }

        fn flush(&mut self, out: &mut impl Write) -> std::io::Result<()> {
            let m = std::mem::take(self);
            if m.dx != 0 || m.dy != 0 { out.write_all(&msg(1, m.dx, m.dy))?; }
            let v = if m.v != 0 { m.v } else { m.low_v * 120 };
            let h = if m.h != 0 { m.h } else { m.low_h * 120 };
            if v != 0 || h != 0 { out.write_all(&msg(2, v, h))?; }
            Ok(())
        }
    }

    #[test]
    fn wheel_uses_one_resolution_per_axis_and_clears_the_frame() {
        let mut m = Motion::default();
        for (code, val) in [(0, -2), (8, 1), (11, 30), (6, -1)] { m.add(code, val); }
        let mut out = Vec::new();
        m.flush(&mut out).unwrap();
        m.flush(&mut out).unwrap();
        assert_eq!(out, [msg(1, -2, 0), msg(2, 30, -120)].concat());
    }

    pub fn run() {
        let addr: SocketAddr = std::env::args().nth(1).unwrap_or("192.168.8.103:4870".into()).parse().expect("addr");
        let token = token();
        let (tx, rx) = channel();
        { let tx = tx.clone(); std::thread::spawn(move || scanner(tx)); }
        let right = side_right();
        let rel_tx = super::edge::spawn(tx.clone(), right);
        super::pointer::init();
        let side: i32 = if right { 0 } else { 1 };
        let mut gen: u64 = 0;
        let push = push_threshold();
        let pms = push_ms();
        let mut pending: Option<Pending> = None;
        let clip_tx = if super::clip::enabled() { Some(super::clip::spawn()) } else { None };
        let ping = msg(7, clip_tx.is_some() as i32, 0);
        let mut last_ping = Instant::now();
        let mut rearm = Instant::now();
        let file_addr = SocketAddr::new(addr.ip(), 4872);
        // X11 owners can take seconds to answer. Keep clipboard waits and
        // bulk text off the input socket, and retry failed copies next time.
        let sent_copy = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let push_clip = || {
            use std::sync::atomic::Ordering::SeqCst;
            let Some(c) = clip_tx.as_ref() else { return };
            let (rtx, rrx) = channel();
            if c.send(super::clip::Cmd::Get(rtx)).is_err() { return; }
            let (sent, token) = (sent_copy.clone(), token.clone());
            std::thread::spawn(move || {
                let Ok(Some((n, data))) = rrx.recv_timeout(Duration::from_secs(4)) else { return };
                let prev = sent.fetch_max(n, SeqCst);
                if n <= prev { return; }
                let result = (|| -> std::io::Result<()> {
                    let mut f = transfer(&file_addr, &token)?;
                    match &data {
                        super::clip::Data::Text(t) => {
                            f.write_all(b"T")?;
                            f.write_all(&(t.len() as u32).to_le_bytes())?;
                            f.write_all(t.as_bytes())?;
                        }
                        super::clip::Data::Files(paths) => {
                            f.write_all(b"P")?;
                            super::xfer::write_entries(&mut f, paths)?;
                        }
                    }
                    let mut reply = [0];
                    f.read_exact(&mut reply)?;
                    if reply != [b'K'] { return Err(std::io::Error::other("copy declined")); }
                    Ok(())
                })();
                if let Err(e) = result {
                    let _ = sent.compare_exchange(n, 0, SeqCst, SeqCst);
                    log(&format!("clipboard to Sakura failed: {e}"));
                } else if let super::clip::Data::Files(paths) = data {
                    log(&format!("copied {} item(s) to Sakura's clipboard", paths.len()));
                }
            });
        };
        let mut ui = uinput();
        if ui.is_none() { log("uinput unavailable: lock sync back to HINOKI disabled"); }
        let (mut entry_locks, mut locks) = (0u8, 0u8);

        let mut devs: Vec<Option<File>> = Vec::new();
        let mut is_kbd: Vec<bool> = Vec::new();
        let mut remote: Option<TcpStream> = None;
        let mut held: BTreeSet<u16> = BTreeSet::new();
        let mut motion = Motion::default();
        let set_all = |devs: &mut Vec<Option<File>>, is_kbd: &Vec<bool>, on: bool| -> bool {
            let mut ok = true;
            for d in devs.iter_mut().flatten() { ok &= grab(d, on); }
            for k in kbd_files(devs, is_kbd) { led(k, on); }
            ok
        };

        // A half-close lets the receiver deliver a final copy after we have
        // already handed the pointer back. EOF releases all keys on Sakura.
        macro_rules! local { ($where:expr, $reason:expr) => {{
            if let Some(s) = remote.take() {
                let _ = s.shutdown(std::net::Shutdown::Write);
                held.clear();
                motion = Motion::default();
                set_all(&mut devs, &is_kbd, false);
                sync_back(&mut ui, entry_locks, locks);
                let _ = rel_tx.send($where);
                super::pointer::hide(false);
                rearm = Instant::now() + REARM;
                log($reason);
            }
        }}; }

        macro_rules! enter { ($height:expr) => {{
            let height: i32 = $height;
            let result = (|| -> std::io::Result<TcpStream> {
                let mut s = connect(&addr, &token)?;
                if devs.iter().flatten().any(pressed) || !set_all(&mut devs, &is_kbd, true) {
                    return Err(std::io::Error::other("input busy"));
                }
                gen += 1;
                entry_locks = first_kbd_locks(&devs, &is_kbd);
                locks = entry_locks;
                s.write_all(&[ping, msg(4, locks as i32, 0), msg(5, push, pms as i32), msg(3, height, side)].concat())?;
                spawn_back(&s, gen, tx.clone())?;
                Ok(s)
            })();
            match result {
                Ok(s) => {
                    last_ping = Instant::now();
                    remote = Some(s);
                    super::pointer::hide(true);
                    push_clip();
                    log(if height == 0xFFFF { "-> Sakura" } else { "edge -> Sakura" });
                }
                Err(e) => {
                    set_all(&mut devs, &is_kbd, false);
                    let _ = rel_tx.send(Rel::Entry(0.0));
                    rearm = Instant::now() + REARM;
                    log(&format!("staying local: {e}"));
                }
            }
        }}; }

        loop {
            // Check deadlines even during a continuous stream of mouse events.
            if remote.is_some() && last_ping.elapsed() >= PING {
                last_ping = Instant::now();
                if remote.as_mut().unwrap().write_all(&ping).is_err() {
                    local!(Rel::Entry(0.0), "heartbeat failed -> HINOKI");
                }
            }
            if pending.as_ref().is_some_and(|p| p.last.elapsed() >= Duration::from_millis(500)) {
                let p = pending.take().unwrap();
                let _ = rel_tx.send(Rel::Entry(p.vert as f64));
            }
            let m = match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(m) => m,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            };
            match m {
                Msg::Opened(i, mut f, kbd) => {
                    if devs.len() <= i { devs.resize_with(i + 1, || None); is_kbd.resize(i + 1, false); }
                    if remote.is_some() && !grab(&f, true) {
                        local!(Rel::Entry(0.0), "new device busy -> HINOKI");
                    }
                    if kbd { led(&mut f, remote.is_some()); if remote.is_some() { led_locks(&mut f, locks); } }
                    devs[i] = Some(f);
                    is_kbd[i] = kbd;
                }
                Msg::Closed(i) => {
                    if let Some(d) = devs.get_mut(i) { *d = None; }
                    local!(Rel::Entry(0.0), "device disconnected -> HINOKI");
                }
                Msg::Clip(g, t) => {
                    if g == gen {
                        if let Some(c) = clip_tx.as_ref() {
                            let rev = super::clip::next_revision();
                            let _ = c.send(super::clip::Cmd::Set(super::clip::Data::Text(t), Some(rev)));
                        }
                    }
                }
                Msg::ClipFiles(g, list) => {
                    if g != gen { continue; }
                    // Sakura copied files: download them now, then offer them on HINOKI's clipboard
                    let Some(c) = clip_tx.clone() else { continue };
                    let token = token.clone();
                    let revision = super::clip::next_revision();
                    std::thread::spawn(move || {
                        let r = (|| -> std::io::Result<Vec<std::path::PathBuf>> {
                            let home = std::env::var("HOME").unwrap_or_default();
                            let dir = super::xfer::new_stage(std::path::Path::new(&format!("{home}/.cache/kbdlink/clip")), 3)?;
                            let mut f = transfer(&file_addr, &token)?;
                            let body = list.join("\n");
                            f.write_all(b"G")?;
                            f.write_all(&(body.len() as u32).to_le_bytes())?;
                            f.write_all(body.as_bytes())?;
                            super::xfer::read_entries(&mut f, &dir)
                        })();
                        match r {
                            Ok(tops) if !tops.is_empty() => {
                                log(&format!("copied {} item(s) from Sakura to HINOKI's clipboard", tops.len()));
                                let _ = c.send(super::clip::Cmd::Set(super::clip::Data::Files(tops), Some(revision)));
                            }
                            Ok(_) => {}
                            Err(e) => log(&format!("file copy from Sakura failed: {e}")),
                        }
                    });
                }
                Msg::Locks(g, l) => {
                    if g != gen || remote.is_none() { continue; }
                    if l != locks { log(&format!("locks: Sakura reports {l}, tracked {locks}")); }
                    locks = l;
                    for k in kbd_files(&mut devs, &is_kbd) { led_locks(k, locks); }
                }
                Msg::Leave(g, y) => {
                    if g == gen { local!(Rel::Frac(y), "edge -> HINOKI"); }
                }
                Msg::Lost(g) => {
                    if g == gen { local!(Rel::Entry(0.0), "link lost -> HINOKI"); }
                }
                Msg::EdgeClosed => {
                    pending = None;
                    local!(Rel::Entry(0.0), "capture ended -> HINOKI");
                }
                Msg::EdgeEnter(y, zh) => {
                    if remote.is_some() || Instant::now() < rearm || devs.iter().flatten().any(pressed) {
                        let _ = rel_tx.send(Rel::Entry(0.0));
                    } else if push <= 0 {
                        enter!((y.clamp(0.0, 1.0) * 65534.0) as i32);
                    } else {
                        pending = Some(Pending { y, zh, push: Push::default(), back: 0, vert: 0, last: Instant::now() });
                    }
                }
                Msg::Ev(EV_REL, code, val) if pending.is_some() && code <= 1 => {
                    let p = pending.as_mut().unwrap();
                    let now = Instant::now();
                    let outward = match code {
                        0 if right => val,
                        0 => -val,
                        _ => { p.vert += val; 0 }
                    };
                    if outward > 0 { p.last = now; p.back = 0; }
                    else { p.back -= outward; }
                    if p.push.advance(outward, now, push, pms) {
                        let p = pending.take().unwrap();
                        let y = p.y + p.vert as f64 / p.zh;
                        enter!((y.clamp(0.0, 1.0) * 65534.0) as i32);
                    } else if p.back > 4 || (p.vert.abs() > 60 && p.push.counts * 4 < p.vert.abs()) {
                        let p = pending.take().unwrap();
                        let _ = rel_tx.send(Rel::Entry(p.vert as f64));
                    }
                }
                Msg::Ev(EV_KEY, KEY_SCROLLLOCK, val) => {
                    if pending.take().is_some() { let _ = rel_tx.send(Rel::Entry(0.0)); }
                    if val != 0 { continue; }
                    if remote.is_some() { local!(Rel::Entry(0.0), "-> HINOKI"); }
                    else { enter!(0xFFFF); }
                }
                Msg::Ev(EV_KEY | EV_REL, _, _) if pending.is_some() => {
                    let p = pending.take().unwrap();
                    let _ = rel_tx.send(Rel::Entry(p.vert as f64));
                }
                Msg::Ev(EV_SYN, 3, _) => {
                    // SYN_DROPPED can mean the matching release was lost.
                    local!(Rel::Entry(0.0), "input queue overflow -> HINOKI");
                }
                Msg::Ev(typ, code, val) => {
                    let Some(s) = remote.as_mut() else { continue };
                    let result = match typ {
                        EV_KEY => {
                            let v = val.clamp(0, 2);
                            match v {
                                0 if !held.remove(&code) => continue,
                                1 => { held.insert(code); }
                                2 if !held.contains(&code) => continue,
                                _ => {}
                            }
                            if v == 1 && (code == KEY_NUMLOCK || code == KEY_CAPSLOCK) {
                                locks ^= if code == KEY_NUMLOCK { 1 } else { 2 };
                                for k in kbd_files(&mut devs, &is_kbd) { led_locks(k, locks); }
                            }
                            s.write_all(&msg(0, code as i32, v))
                        }
                        EV_REL => { motion.add(code, val); continue; }
                        EV_SYN if code == 0 => motion.flush(s),
                        _ => continue,
                    };
                    if result.is_err() { local!(Rel::Entry(0.0), "link lost -> HINOKI"); }
                }
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod edge {
    // Mutter's own InputCapture D-Bus API (what xdg-desktop-portal-gnome wraps):
    // no permission dialog, so the edge stays armed across restarts and reboots.
    use super::linux::{Msg, Rel};
    use futures_util::StreamExt;
    use reis::{ei, event::{DeviceCapability, EiEvent}};
    use std::collections::HashMap;
    use std::os::unix::net::UnixStream;
    use std::sync::mpsc::Sender;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
    use zbus::{OwnedObjectPath, Variant as Value};

    const DEST: &str = "org.gnome.Mutter.InputCapture";

    pub fn spawn(tx: Sender<Msg>, right: bool) -> UnboundedSender<Rel> {
        let (rtx, mut rrx) = unbounded_channel();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(async move {
                let mut last_error = String::new();
                loop {
                    let mut armed = false;
                    while rrx.try_recv().is_ok() {} // releases for the previous session
                    let result = run(&tx, &mut rrx, right, &mut armed).await;
                    // Failed setup attempts while GNOME inhibits edge capture
                    // must not interrupt a manual Scroll Lock session.
                    if armed {
                        let _ = tx.send(Msg::EdgeClosed);
                        last_error.clear();
                    }
                    match result {
                        Ok(()) => eprintln!("kbdlink-send: edge session ended, re-arming"),
                        Err(e) if e != last_error => {
                            eprintln!("kbdlink-send: edge error: {e}");
                            last_error = e;
                        }
                        Err(_) => {}
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                }
            });
        });
        rtx
    }

    async fn run(tx: &Sender<Msg>, rel: &mut UnboundedReceiver<Rel>, right: bool, armed: &mut bool) -> Result<(), String> {
        let e = |x: &dyn std::fmt::Debug| format!("{x:?}");
        let conn = zbus::Connection::session().await.map_err(|x| e(&x))?;
        let mgr = zbus::Proxy::new(&conn, DEST, "/org/gnome/Mutter/InputCapture", DEST).await.map_err(|x| e(&x))?;
        let path: OwnedObjectPath = mgr.call("CreateSession", &(3u32,)).await.map_err(|x| e(&x))?;
        let sess = zbus::Proxy::new(&conn, DEST, path, "org.gnome.Mutter.InputCapture.Session").await.map_err(|x| e(&x))?;
        let (serial, zones): (u32, Vec<(u32, u32, i32, i32)>) = sess.call("GetZones", &()).await.map_err(|x| e(&x))?;
        let z = if right { zones.iter().copied().max_by_key(|z| z.2 + z.0 as i32) } else { zones.iter().copied().min_by_key(|z| z.2) }
            .ok_or("no zones")?;
        let (zw, zh, zx, zy) = (z.0 as i32, z.1 as i32, z.2, z.3);
        let bx = if right { zx + zw } else { zx };
        let _id: u32 = sess.call("AddBarrier", &(serial, (bx, zy, bx, zy + zh - 1))).await.map_err(|x| e(&x))?;
        let fd: zbus::OwnedFd = sess.call("ConnectToEIS", &()).await.map_err(|x| e(&x))?;
        let fd: std::os::fd::OwnedFd = fd.into();
        let stream = UnixStream::from(fd);
        stream.set_nonblocking(true).map_err(|x| e(&x))?;
        let context = ei::Context::new(stream).map_err(|x| e(&x))?;
        let _ = context.flush();
        let (_c, mut events) = context.handshake_tokio("kbdlink", ei::handshake::ContextType::Receiver).await.map_err(|x| e(&x))?;
        let mut act = sess.receive_signal("Activated").await.map_err(|x| e(&x))?;
        let mut dis = sess.receive_signal("Disabled").await.map_err(|x| e(&x))?;
        let mut zch = sess.receive_signal("ZonesChanged").await.map_err(|x| e(&x))?;
        let mut clo = sess.receive_signal("Closed").await.map_err(|x| e(&x))?;
        let () = sess.call("Enable", &()).await.map_err(|x| e(&x))?;
        *armed = true;
        eprintln!("kbdlink-send: edge armed at x={bx} ({zw}x{zh} zone, {} side)", if right { "right" } else { "left" });
        // extra downward shift (px) when landing back on HINOKI: ~/.config/kbdlink/return_dy
        let return_dy: f64 = std::fs::read_to_string(format!("{}/.config/kbdlink/return_dy", std::env::var("HOME").unwrap_or_default()))
            .ok().and_then(|t| t.trim().parse().ok()).unwrap_or(0.0);
        let mut current: Option<(u32, f64)> = None;
        loop {
            tokio::select! {
                m = act.next() => {
                    let Some(m) = m else { return Ok(()) };
                    let (_b, aid, (_cx, cy)): (u32, u32, (f64, f64)) = m.body().deserialize().map_err(|x| e(&x))?;
                    current = Some((aid, cy));
                    eprintln!("kbdlink-send: edge hit at y={cy:.0}");
                    let _ = tx.send(Msg::EdgeEnter((cy - zy as f64) / zh as f64, zh as f64));
                }
                c = rel.recv() => {
                    let Some(c) = c else { return Ok(()) };
                    if let Some((aid, cy)) = current.take() {
                        let y = match c {
                            Rel::Frac(f) => zy as f64 + f * (zh - 1) as f64 + return_dy,
                            Rel::Entry(dy) => cy + dy,
                        }.clamp(zy as f64, (zy + zh - 1) as f64);
                        let x = if right { (zx + zw - 3) as f64 } else { (zx + 2) as f64 };
                        let mut o: HashMap<&str, Value> = HashMap::new();
                        o.insert("activation_id", Value::from(aid));
                        o.insert("cursor_position", Value::from((x, y)));
                        let () = sess.call("Release", &(o,)).await.map_err(|x| e(&x))?;
                    }
                }
                ev = events.next() => {
                    match ev {
                        Some(Ok(EiEvent::SeatAdded(s))) => {
                            s.seat.bind_capabilities(DeviceCapability::Pointer | DeviceCapability::PointerAbsolute
                                | DeviceCapability::Keyboard | DeviceCapability::Scroll | DeviceCapability::Button);
                            let _ = context.flush();
                        }
                        Some(Ok(_)) => {}
                        other => return Err(format!("ei stream ended: {other:?}")),
                    }
                }
                _ = dis.next() => return Ok(()),
                _ = zch.next() => return Ok(()),
                _ = clo.next() => return Ok(()),
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod clip {
    // Shared clipboard on HINOKI through Xwayland's X11 CLIPBOARD selection. Mutter bridges it to
    // Wayland apps in both directions and answers an unfocused X client, so this needs no
    // RemoteDesktop session, and GNOME shows no "screen shared" pill.
    use std::collections::{HashMap, VecDeque};
    use std::sync::mpsc::Sender as StdSender;
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc::{error::TryRecvError, unbounded_channel, UnboundedReceiver, UnboundedSender};
    use x11rb::connection::{Connection, RequestConnection};
    use x11rb::protocol::xfixes::{ConnectionExt as _, SelectionEventMask};
    use x11rb::protocol::xproto::{
        AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, Property, SelectionNotifyEvent, WindowClass,
        SELECTION_NOTIFY_EVENT,
    };
    use x11rb::protocol::Event;
    use x11rb::rust_connection::RustConnection;
    use x11rb::wrapper::ConnectionExt as _;
    use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME, NONE};

    const MIMES: [&str; 5] = ["text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "STRING", "TEXT"];
    pub const MAX: usize = 8 << 20;

    #[derive(Clone)]
    pub enum Data { Text(String), Files(Vec<std::path::PathBuf>) }
    pub enum Cmd { Get(StdSender<Option<(u64, Data)>>), Set(Data, Option<u64>) }
    use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
    static REVISION: AtomicU64 = AtomicU64::new(0);
    pub fn next_revision() -> u64 { REVISION.fetch_add(1, SeqCst) + 1 }
    const FILE_MIMES: [&str; 5] = ["x-special/gnome-copied-files", "text/uri-list", "text/plain;charset=utf-8", "text/plain", "UTF8_STRING"];

    fn uri_encode(p: &std::path::Path) -> String {
        use std::os::unix::ffi::OsStrExt;
        let mut s = String::from("file://");
        for &b in p.as_os_str().as_bytes() {
            if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) { s.push(b as char); } else { s.push_str(&format!("%{b:02X}")); }
        }
        s
    }

    fn uri_decode(u: &str) -> Option<std::path::PathBuf> {
        use std::os::unix::ffi::OsStringExt;
        let rest = u.trim().strip_prefix("file://")?;
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        let b = rest.as_bytes();
        let mut out = Vec::with_capacity(b.len());
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'%' && i + 2 < b.len() {
                if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).ok()?, 16) { out.push(v); i += 3; continue; }
            }
            out.push(b[i]); i += 1;
        }
        Some(std::path::PathBuf::from(std::ffi::OsString::from_vec(out)))
    }

    fn encode(d: &Data, mime: &str) -> Vec<u8> {
        match d {
            Data::Text(t) => t.clone().into_bytes(),
            Data::Files(f) => match mime {
                "x-special/gnome-copied-files" => format!("copy\n{}", f.iter().map(|p| uri_encode(p)).collect::<Vec<_>>().join("\n")).into_bytes(),
                "text/uri-list" => f.iter().map(|p| uri_encode(p) + "\r\n").collect::<String>().into_bytes(),
                _ => f.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>().join("\n").into_bytes(),
            },
        }
    }

    pub fn enabled() -> bool {
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::read_to_string(format!("{home}/.config/kbdlink/clipboard")).map(|s| s.trim() != "off").unwrap_or(true)
    }

    pub fn spawn() -> UnboundedSender<Cmd> {
        let (tx, mut rx) = unbounded_channel();
        std::thread::spawn(move || loop {
            match run(&mut rx) {
                Ok(()) => return,
                Err(e) => eprintln!("kbdlink-send: clipboard: {e}"),
            }
            std::thread::sleep(Duration::from_secs(3));
        });
        tx
    }

    fn s<E: std::fmt::Display>(e: E) -> String { e.to_string() }

    // The unit may start before the session exports DISPLAY/XAUTHORITY, and Xwayland's auth file is
    // renamed at every login: fall back to :0 and the newest Mutter auth file.
    fn fix_env() {
        if std::env::var_os("DISPLAY").is_none() { std::env::set_var("DISPLAY", ":0"); }
        let ok = std::env::var_os("XAUTHORITY").map(|p| std::path::Path::new(&p).exists()).unwrap_or(false);
        if ok { return; }
        extern "C" { fn getuid() -> u32; }
        let dir = format!("/run/user/{}", unsafe { getuid() });
        let newest = std::fs::read_dir(&dir).ok().into_iter().flatten().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".mutter-Xwaylandauth."))
            .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok());
        if let Some(e) = newest { std::env::set_var("XAUTHORITY", e.path()); }
    }

    struct X {
        c: RustConnection,
        win: u32,
        clipboard: u32,
        targets: u32,
        incr: u32,
        prop: u32,
        names: HashMap<u32, String>,
        pending: VecDeque<Event>,
    }

    impl X {
        fn atom(&self, name: &str) -> Result<u32, String> {
            Ok(self.c.intern_atom(false, name.as_bytes()).map_err(s)?.reply().map_err(s)?.atom)
        }

        fn name(&mut self, a: u32) -> Option<String> {
            if let Some(n) = self.names.get(&a) { return Some(n.clone()); }
            let n = String::from_utf8_lossy(&self.c.get_atom_name(a).ok()?.reply().ok()?.name).into_owned();
            self.names.insert(a, n.clone());
            Some(n)
        }

        // Wait for an event matching `want`, parking the others for the main loop
        fn wait_for(&mut self, want: impl Fn(&Event) -> bool, timeout: Duration) -> Option<Event> {
            let end = Instant::now() + timeout;
            loop {
                let _ = self.c.flush();
                while let Some(ev) = self.c.poll_for_event().ok()? {
                    if want(&ev) { return Some(ev); }
                    self.pending.push_back(ev);
                }
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() { return None; }
                wait_readable(&self.c, left.min(Duration::from_millis(50)));
            }
        }

        // Ask the owner for `target` and collect the answer, following INCR for large transfers
        fn convert(&mut self, target: u32) -> Option<Vec<u8>> {
            let (win, prop) = (self.win, self.prop);
            self.c.delete_property(win, prop).ok()?;
            self.c.convert_selection(win, self.clipboard, target, prop, CURRENT_TIME).ok()?;
            let ev = self.wait_for(|e| matches!(e, Event::SelectionNotify(n) if n.requestor == win), Duration::from_millis(1500))?;
            let Event::SelectionNotify(n) = ev else { return None };
            if n.property == NONE { return None; }
            let r = self.c.get_property(true, win, prop, AtomEnum::ANY, 0, (MAX / 4 + 1) as u32).ok()?.reply().ok()?;
            if r.type_ != self.incr { return (r.bytes_after == 0 && r.value.len() <= MAX).then_some(r.value); }
            let mut out = Vec::new();
            loop {
                self.wait_for(|e| matches!(e, Event::PropertyNotify(p) if p.window == win && p.atom == prop && p.state == Property::NEW_VALUE), Duration::from_millis(1500))?;
                let r = self.c.get_property(true, win, prop, AtomEnum::ANY, 0, (MAX / 4 + 1) as u32).ok()?.reply().ok()?;
                if r.bytes_after != 0 { return None; }
                if r.value.is_empty() { return Some(out); }
                out.extend_from_slice(&r.value);
                if out.len() > MAX { return None; }
            }
        }

        fn offered(&mut self) -> Vec<String> {
            let Some(raw) = self.convert(self.targets) else { return Vec::new() };
            let atoms: Vec<u32> = raw.chunks_exact(4).map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]])).collect();
            atoms.into_iter().filter_map(|a| self.name(a)).collect()
        }

        fn read_mime(&mut self, mime: &str) -> Option<Vec<u8>> {
            let a = self.atom(mime).ok()?;
            self.convert(a)
        }

        fn read_current(&mut self, mimes: &[String]) -> Option<Data> {
            let has = |m: &str| mimes.iter().any(|x| x == m);
            if has("x-special/gnome-copied-files") || has("text/uri-list") {
                let raw = if has("x-special/gnome-copied-files") { self.read_mime("x-special/gnome-copied-files") } else { self.read_mime("text/uri-list") };
                let files: Vec<std::path::PathBuf> = raw.map(|b| String::from_utf8_lossy(&b).lines().filter_map(uri_decode).collect()).unwrap_or_default();
                if files.is_empty() { None } else { Some(Data::Files(files)) }
            } else if let Some(mime) = MIMES.iter().find(|m| has(m)) {
                self.read_mime(mime).and_then(|b| String::from_utf8(b).ok()).map(Data::Text)
            } else { None }
        }
    }

    fn wait_readable(c: &RustConnection, t: Duration) {
        use std::os::fd::{AsFd, AsRawFd};
        #[repr(C)]
        struct PollFd { fd: i32, events: i16, revents: i16 }
        extern "C" { fn poll(fds: *mut PollFd, n: u64, timeout: i32) -> i32; }
        let mut p = PollFd { fd: c.stream().as_fd().as_raw_fd(), events: 1, revents: 0 };
        unsafe { poll(&mut p, 1, t.as_millis() as i32); }
    }

    fn run(rx: &mut UnboundedReceiver<Cmd>) -> Result<(), String> {
        fix_env();
        let (c, screen) = RustConnection::connect(None).map_err(s)?;
        let root = c.setup().roots[screen].root;
        c.xfixes_query_version(5, 0).map_err(s)?.reply().map_err(s)?;
        let win = c.generate_id().map_err(s)?;
        c.create_window(COPY_DEPTH_FROM_PARENT, win, root, -10, -10, 1, 1, 0, WindowClass::INPUT_OUTPUT, 0,
            &CreateWindowAux::new().override_redirect(1).event_mask(EventMask::PROPERTY_CHANGE)).map_err(s)?;
        let mut x = X { c, win, clipboard: 0, targets: 0, incr: 0, prop: 0, names: HashMap::new(), pending: VecDeque::new() };
        x.clipboard = x.atom("CLIPBOARD")?;
        x.targets = x.atom("TARGETS")?;
        x.incr = x.atom("INCR")?;
        x.prop = x.atom("KBDLINK_CLIP")?;
        x.c.xfixes_select_selection_input(win, x.clipboard,
            SelectionEventMask::SET_SELECTION_OWNER | SelectionEventMask::SELECTION_WINDOW_DESTROY | SelectionEventMask::SELECTION_CLIENT_CLOSE).map_err(s)?;
        let max_req = x.c.maximum_request_bytes();
        eprintln!("kbdlink-send: clipboard sharing on (X11 selection, max request {max_req} bytes)");

        let mut mimes: Vec<String> = Vec::new();
        let mut is_owner = false;
        let mut copies: u64 = 0; // bumps on every copy made by a HINOKI app
        let mut cached: Option<Data> = None; // read right after each copy, sent at the next crossing
        let mut ours = Data::Text(String::new());
        let mut ours_mimes: Vec<(u32, String)> = Vec::new();
        // the current owner counts as the first copy, as before
        let mut owner_now = Some(x.c.get_selection_owner(x.clipboard).map_err(s)?.reply().map_err(s)?.owner);

        loop {
            if let Some(owner) = owner_now.take() {
                if !is_owner { copies = next_revision(); }
                is_owner = owner == win;
                cached = None;
                mimes.clear();
                if !is_owner && owner != NONE {
                    mimes = x.offered().into_iter().filter(|m| m != "TARGETS").collect();
                    if !mimes.is_empty() {
                        cached = x.read_current(&mimes);
                    }
                }
                eprintln!("kbdlink-send: clipboard owner changed (ours={is_owner}): {}", mimes.join(" "));
            }

            x.c.flush().map_err(s)?;
            let mut evs: Vec<Event> = x.pending.drain(..).collect();
            while let Some(ev) = x.c.poll_for_event().map_err(s)? { evs.push(ev); }
            for ev in evs {
                match ev {
                    Event::XfixesSelectionNotify(n) if n.selection == x.clipboard => owner_now = Some(n.owner),
                    Event::SelectionClear(n) if n.selection == x.clipboard => is_owner = false,
                    Event::SelectionRequest(r) if r.selection == x.clipboard && r.owner == win => {
                        let mut prop = if r.property == NONE { r.target } else { r.property };
                        let ok = if !is_owner {
                            false
                        } else if r.target == x.targets {
                            let mut list: Vec<u32> = vec![x.targets];
                            list.extend(ours_mimes.iter().map(|(a, _)| *a));
                            x.c.change_property32(PropMode::REPLACE, r.requestor, prop, AtomEnum::ATOM, &list).is_ok()
                        } else if let Some((_, m)) = ours_mimes.iter().find(|(a, _)| *a == r.target) {
                            let data = encode(&ours, m);
                            if data.len() + 64 > max_req {
                                eprintln!("kbdlink-send: clipboard too large for one X request ({} bytes)", data.len());
                                false
                            } else {
                                x.c.change_property8(PropMode::REPLACE, r.requestor, prop, r.target, &data).is_ok()
                            }
                        } else { false };
                        if !ok { prop = NONE; }
                        let reply = SelectionNotifyEvent {
                            response_type: SELECTION_NOTIFY_EVENT, sequence: 0, time: r.time,
                            requestor: r.requestor, selection: r.selection, target: r.target, property: prop,
                        };
                        let _ = x.c.send_event(false, r.requestor, EventMask::NO_EVENT, reply);
                    }
                    _ => {}
                }
            }
            if owner_now.is_some() { continue; }

            loop {
                match rx.try_recv() {
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return Ok(()),
                    Ok(Cmd::Set(d, expected)) => {
                        if expected.is_some_and(|at| at != REVISION.load(SeqCst)) { continue; }
                        let list = match &d { Data::Text(_) => MIMES.to_vec(), Data::Files(_) => FILE_MIMES.to_vec() };
                        ours_mimes = list.iter().map(|m| x.atom(m).map(|a| (a, m.to_string()))).collect::<Result<_, _>>()?;
                        ours = d;
                        x.c.set_selection_owner(win, x.clipboard, CURRENT_TIME).map_err(s)?;
                        is_owner = true;
                    }
                    Ok(Cmd::Get(reply)) => {
                        // only report what HINOKI apps own (not what we set from Sakura)
                        let text = if is_owner { None } else {
                            match cached.clone() { Some(d) => Some(d), None => x.read_current(&mimes.clone()) }
                        };
                        eprintln!("kbdlink-send: clipboard read: {}", match &text { None => "nothing".into(), Some(Data::Text(t)) => format!("text {} bytes", t.len()), Some(Data::Files(f)) => format!("{} file(s)", f.len()) });
                        let _ = reply.send(text.map(|d| (copies, d)));
                    }
                }
            }
            x.c.flush().map_err(s)?;
            wait_readable(&x.c, Duration::from_millis(20));
        }
    }
}
