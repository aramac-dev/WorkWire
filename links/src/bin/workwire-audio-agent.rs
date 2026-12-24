// Sakura side of the audio link: runs in the user's session, receives HINOKI's
// audio over UDP 4871 and plays it on the default output (mixed by Windows with
// Sakura's own sound). A small adaptive resampler keeps ~40 ms of buffer and
// absorbs clock drift between the two machines.
// Reverse direction: while HINOKI has the speaker it sends b"WANT" every second.
// For 3 s after each one, everything Sakura plays (WASAPI loopback of the default
// output) goes back to that address as [sample rate u32 LE][stereo i16 LE frames].
// HINOKI also sends b"AWAKE" every second. While those arrive (10 s grace), Sakura's
// display is kept on. b"OFF" (HINOKI is shutting down or going to sleep)
// switches the display off at once. If AWAKE just stops (crash, power cut), it goes off
// after the grace unless Sakura had input meanwhile. Any input turns it back on.
// b"DARK" comes instead of AWAKE while agents turned Sakura on and nobody has used it (see dark.rs).
// b"VOL" packets keep this PC's volume and HINOKI's at one level (see volume.rs).
#![cfg_attr(windows, windows_subsystem = "windows")]
#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
#[path = "../volume.rs"]
mod volume;
#[cfg(windows)]
#[path = "../dark.rs"]
mod dark;

/// The default output's volume: the level the Windows slider shows.
#[cfg(windows)]
mod endpoint {
    use crate::volume::Level;
    use windows::Win32::Media::Audio::{eConsole, eRender, Endpoints::IAudioEndpointVolume, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};

    pub struct Endpoint { volume: IAudioEndpointVolume, pub id: String }

    pub fn init() { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); } }

    impl Endpoint {
        pub fn open() -> Option<Self> {
            unsafe {
                let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
                let dev = all.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
                let raw = dev.GetId().ok()?;
                let id = raw.to_string().unwrap_or_default();
                CoTaskMemFree(Some(raw.0 as *const _));
                Some(Self { volume: dev.Activate(CLSCTX_ALL, None).ok()?, id })
            }
        }
        pub fn get(&self) -> Option<Level> {
            unsafe { Some(((self.volume.GetMasterVolumeLevelScalar().ok()? * 100.0).round() as u8, self.volume.GetMute().ok()?.as_bool())) }
        }
        pub fn set(&self, (pct, muted): Level) {
            unsafe {
                let _ = self.volume.SetMasterVolumeLevelScalar(pct as f32 / 100.0, std::ptr::null());
                let _ = self.volume.SetMute(muted, std::ptr::null());
            }
        }
    }
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(flags: u32) -> u32;
    fn GetTickCount() -> u32;
}

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn GetLastInputInfo(info: *mut [u32; 2]) -> i32;
    fn PostMessageW(hwnd: isize, msg: u32, wp: usize, lp: isize) -> i32;
}

/// Milliseconds since the last keyboard or mouse input in this session.
#[cfg(windows)]
fn idle_ms() -> u32 {
    let mut info = [8u32, 0]; // LASTINPUTINFO { cbSize, dwTime }
    unsafe { if GetLastInputInfo(&mut info) == 0 { 0 } else { GetTickCount().wrapping_sub(info[1]) } }
}

#[cfg(windows)]
fn display_off() {
    // HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2 = off
    unsafe { PostMessageW(0xFFFF, 0x0112, 0xF170, 2); }
}

#[cfg(windows)]
fn main() {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const IN_RATE: f64 = 48000.0;
    const TARGET: f64 = 0.040 * IN_RATE; // frames
    let buf: Arc<Mutex<VecDeque<[f32; 2]>>> = Arc::new(Mutex::new(VecDeque::with_capacity(48000)));

    let sock = Arc::new(loop {
        match std::net::UdpSocket::bind("0.0.0.0:4871") { Ok(s) => break s, Err(_) => std::thread::sleep(Duration::from_secs(2)) }
    });
    let want: Arc<Mutex<Option<(std::net::SocketAddr, Instant)>>> = Arc::new(Mutex::new(None));
    let awake: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let bye = Arc::new(AtomicBool::new(false));
    // Who sends DARK, and what it means now.
    let dark: Arc<Mutex<(Option<std::net::SocketAddr>, dark::Dark)>> = Arc::default();
    {
        let (dark, sock) = (dark.clone(), sock.clone());
        std::thread::spawn(move || loop {
            {
                let mut d = dark.lock().unwrap();
                match d.1.step(Instant::now(), Duration::from_millis(idle_ms() as u64)) {
                    dark::Do::DisplayOff => display_off(),
                    dark::Do::SayUsed => if let Some(to) = d.0 { let _ = sock.send_to(dark::USED, to); },
                    dark::Do::Nothing => {}
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        });
    }
    {
        let awake = awake.clone();
        let bye = bye.clone();
        // The request belongs to the thread that makes it, so one thread owns it for good.
        std::thread::spawn(move || {
            const CONTINUOUS: u32 = 0x8000_0000;
            const DISPLAY_REQUIRED: u32 = 0x2;
            let mut held = false;
            loop {
                let on = awake.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_secs(10));
                if on != held && unsafe { SetThreadExecutionState(CONTINUOUS | if on { DISPLAY_REQUIRED } else { 0 }) } != 0 {
                    held = on;
                    if !on && !bye.load(Ordering::SeqCst) && idle_ms() >= 10_000 { display_off(); }
                }
                if !held && bye.swap(false, Ordering::SeqCst) { display_off(); }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
    let level: Arc<Mutex<Option<(std::net::SocketAddr, volume::Level)>>> = Arc::new(Mutex::new(None));
    {
        let (level, sock) = (level.clone(), sock.clone());
        std::thread::spawn(move || {
            endpoint::init();
            let mut follow = volume::Follower::default();
            let mut peer = None;
            let mut id = String::new();
            loop {
                // Reopened every two seconds, so a new default output is followed too.
                let Some(ep) = endpoint::Endpoint::open() else { std::thread::sleep(Duration::from_secs(2)); continue };
                // Another output has its own level: take HINOKI's instead of reporting it as a change.
                if ep.id != id { follow = volume::Follower::default(); id = ep.id.clone(); }
                for _ in 0..50 {
                    std::thread::sleep(Duration::from_millis(40));
                    let got = level.lock().unwrap().take();
                    if let Some((from, _)) = got { peer = Some(from); }
                    let Some(now) = ep.get() else { break };
                    let (set, send) = follow.step(now, got.map(|g| g.1), Instant::now());
                    if let Some(l) = set { ep.set(l); if let Some(now) = ep.get() { follow.applied(now); } }
                    if let (Some(l), Some(to)) = (send, peer) { let _ = sock.send_to(&volume::encode(l), to); }
                }
            }
        });
    }
    {
        let buf = buf.clone();
        let sock = sock.clone();
        let want = want.clone();
        std::thread::spawn(move || {
            let mut p = [0u8; 2048];
            loop {
                // Windows reports an ICMP "port unreachable" from an earlier send here; keep serving.
                let Ok((n, from)) = sock.recv_from(&mut p) else { std::thread::sleep(Duration::from_millis(5)); continue };
                if &p[..n] == b"WANT" { *want.lock().unwrap() = Some((from, Instant::now())); continue; }
                if &p[..n] == dark::DARK {
                    // Released first: a held display request would keep it on.
                    *awake.lock().unwrap() = None;
                    let mut d = dark.lock().unwrap();
                    d.0 = Some(from);
                    d.1.packet(Instant::now());
                    continue;
                }
                if &p[..n] == b"AWAKE" { dark.lock().unwrap().1.end(); *awake.lock().unwrap() = Some(Instant::now()); continue; }
                if let Some(l) = volume::decode(&p[..n]) { *level.lock().unwrap() = Some((from, l)); continue; }
                // Sent three times in case one is lost; only the first finds AWAKE set.
                if &p[..n] == b"OFF" { if awake.lock().unwrap().take().is_some() { bye.store(true, Ordering::SeqCst); } continue; }
                if n < 8 { continue; }
                // HINOKI is sending its own sound: never loop it back.
                *want.lock().unwrap() = None;
                let mut b = buf.lock().unwrap();
                for f in p[4..n].chunks_exact(4) {
                    let l = i16::from_le_bytes([f[0], f[1]]) as f32 / 32768.0;
                    let r = i16::from_le_bytes([f[2], f[3]]) as f32 / 32768.0;
                    b.push_back([l, r]);
                }
                if b.len() as f64 > IN_RATE * 0.25 { let drop = b.len() - TARGET as usize; b.drain(..drop); }
            }
        });
    }

    loop {
        let failed = Arc::new(AtomicBool::new(false));
        let stream = (|| {
            let host = cpal::default_host();
            let dev = host.default_output_device()?;
            let opened = dev.clone();
            let cfg = dev.default_output_config().ok()?;
            let ch = cfg.channels() as usize;
            let out_rate = cfg.sample_rate().0 as f64;
            let fmt = cfg.sample_format();
            let scfg: cpal::StreamConfig = cfg.into();
            let buf = buf.clone();
            let f2 = failed.clone();
            let mut primed = false;
            let mut frac = 0.0f64;
            let mut next = move |out: &mut dyn FnMut(usize, f32), frames: usize| {
                let mut b = buf.lock().unwrap();
                for i in 0..frames {
                    if !primed && b.len() as f64 >= TARGET { primed = true; }
                    if !primed || b.len() < 2 {
                        primed = false;
                        for c in 0..ch { out(i * ch + c, 0.0); }
                        continue;
                    }
                    let err = ((b.len() as f64 - TARGET) / TARGET).clamp(-1.0, 1.0);
                    let step = IN_RATE / out_rate * (1.0 + 0.005 * err);
                    let (a, c2) = (b[0], b[1]);
                    let t = frac as f32;
                    let s = [a[0] + (c2[0] - a[0]) * t, a[1] + (c2[1] - a[1]) * t];
                    for c in 0..ch { out(i * ch + c, if c < 2 { s[c] } else { 0.0 }); }
                    frac += step;
                    while frac >= 1.0 && !b.is_empty() { b.pop_front(); frac -= 1.0; }
                }
            };
            let errf = move |_e: cpal::StreamError| { f2.store(true, Ordering::SeqCst); };
            let s = match fmt {
                cpal::SampleFormat::F32 => dev.build_output_stream(&scfg, move |d: &mut [f32], _: &_| {
                    let n = d.len() / ch; next(&mut |i, v| d[i] = v, n); }, errf, None).ok()?,
                cpal::SampleFormat::I16 => dev.build_output_stream(&scfg, move |d: &mut [i16], _: &_| {
                    let n = d.len() / ch; next(&mut |i, v| d[i] = (v.clamp(-1.0, 1.0) * 32767.0) as i16, n); }, errf, None).ok()?,
                _ => return None,
            };
            s.play().ok()?;
            let (sock, want, f3) = (sock.clone(), want.clone(), failed.clone());
            let mut pkt: Vec<u8> = Vec::with_capacity(1500);
            let mut tail = 0u32; // frames of silence still to send after a sound
            let rate = out_rate as u32;
            let mut push = move |get: &dyn Fn(usize) -> f32, frames: usize| {
                let to = match *want.lock().unwrap() { Some((a, t)) if t.elapsed() < Duration::from_secs(3) => a, _ => return };
                let mut i = 0;
                while i < frames {
                    let n = (frames - i).min(240);
                    pkt.clear();
                    pkt.extend_from_slice(&rate.to_le_bytes());
                    let mut silent = true;
                    for f in i..i + n {
                        for c in 0..2 {
                            let v = (get(f * ch + c.min(ch - 1)).clamp(-1.0, 1.0) * 32767.0) as i16;
                            silent &= v == 0;
                            pkt.extend_from_slice(&v.to_le_bytes());
                        }
                    }
                    i += n;
                    if !silent { tail = rate / 10; } else if tail == 0 { continue } else { tail = tail.saturating_sub(n as u32); }
                    let _ = sock.send_to(&pkt, to);
                }
            };
            let errl = move |_e: cpal::StreamError| { f3.store(true, Ordering::SeqCst); };
            // An input stream on an output device is WASAPI loopback.
            let l = match fmt {
                cpal::SampleFormat::F32 => opened.build_input_stream(&scfg, move |d: &[f32], _: &_| push(&|i| d[i], d.len() / ch), errl, None).ok(),
                cpal::SampleFormat::I16 => opened.build_input_stream(&scfg, move |d: &[i16], _: &_| push(&|i| d[i] as f32 / 32767.0, d.len() / ch), errl, None).ok(),
                _ => None,
            };
            if let Some(l) = &l { let _ = l.play(); }
            Some((s, l, opened))
        })();
        match stream {
            Some((s, l, opened)) => {
                // Rebuild on device errors or when the default device changes. Compare
                // endpoints, not names: Sakura has two outputs with the same name.
                let host = cpal::default_host();
                while !failed.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_secs(2));
                    let same = host.default_output_device().is_some_and(|d| match (d.as_inner(), opened.as_inner()) {
                        (cpal::platform::DeviceInner::Wasapi(a), cpal::platform::DeviceInner::Wasapi(b)) => a == b,
                    });
                    if !same { break; }
                }
                drop(l);
                drop(s);
            }
            None => std::thread::sleep(Duration::from_secs(3)),
        }
    }
}
