// HINOKI side of the audio link: captures the "Sakura Speakers" virtual sink
// (PipeWire null sink, set as default output) with pw-record and streams it
// as raw 48 kHz stereo s16le over UDP to Sakura. Skip long silences only.
// While a speaker is plugged into HINOKI's own line-out jack the link runs the
// other way: default output = the local card, and Sakura's sound is requested
// (b"WANT" each second), received and played here through pw-play.
// Packet: [seq u32 LE][240 frames * 2 ch * i16 LE]
// Keep 100 ms after a sound so even a single 5 ms click primes the 40 ms
// playback buffer, including one lookahead sample for linear interpolation.
fn should_send(silent: bool, tail: &mut u8) -> bool {
    if !silent { *tail = 20; }
    else if *tail == 0 { return false; }
    else { *tail -= 1; }
    true
}

#[test]
fn short_sounds_drain_before_idle() {
    let mut tail = 0;
    assert!(!should_send(true, &mut tail));
    assert!(should_send(false, &mut tail));
    assert_eq!((0..50).filter(|_| should_send(true, &mut tail)).count(), 20);
}

#[cfg(not(target_os = "linux"))]
fn main() {}

#[path = "../volume.rs"]
mod volume;

/// Keeps HINOKI's default output and Sakura's volume at one level (see volume.rs). Own socket.
#[cfg(target_os = "linux")]
mod level {
    use crate::volume::{decode, encode, Level};
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::time::{Duration, Instant};

    const SINK: &str = "@DEFAULT_AUDIO_SINK@";

    fn wpctl(args: &[&str]) -> Option<String> {
        let o = Command::new("wpctl").args(args).stderr(Stdio::null()).output().ok()?;
        o.status.success().then(|| String::from_utf8_lossy(&o.stdout).into_owned())
    }

    pub fn parse(t: &str) -> Option<Level> {
        let v: f64 = t.strip_prefix("Volume:")?.split_whitespace().next()?.parse().ok()?;
        Some(((v * 100.0).round().clamp(0.0, 150.0) as u8, t.contains("[MUTED]")))
    }

    fn sink() -> Option<String> {
        let t = wpctl(&["inspect", SINK])?;
        Some(t.lines().find_map(|l| l.split_once("node.name = "))?.1.trim_matches('"').to_string())
    }

    fn set((pct, muted): Level) {
        wpctl(&["set-volume", SINK, &format!("{:.2}", pct as f64 / 100.0)]);
        wpctl(&["set-mute", SINK, if muted { "1" } else { "0" }]);
    }

    pub fn run(dest: &str) {
        let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") else { return };
        if sock.connect(dest).is_err() { return }
        let (tx, rx) = channel::<Option<Level>>();
        let (net, tx2) = (sock.try_clone().expect("socket"), tx.clone());
        std::thread::spawn(move || {
            let mut p = [0u8; 64];
            loop {
                match net.recv(&mut p) {
                    Ok(n) => if let Some(l) = decode(&p[..n]) { let _ = tx2.send(Some(l)); },
                    // Sakura is off or its receiver is restarting.
                    Err(_) => std::thread::sleep(Duration::from_millis(200)),
                }
            }
        });
        // pw-mon names the type of each PipeWire object that changed. Only nodes (volume, mute) and
        // metadata (default output) matter; wpctl itself shows up as a client and must not wake us.
        std::thread::spawn(move || loop {
            if let Ok(mut c) = Command::new("stdbuf").args(["-oL", "pw-mon", "-N", "-o", "-a"]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() {
                for l in BufReader::new(c.stdout.take().unwrap()).lines().map_while(Result::ok) {
                    if l.contains("type: PipeWire:Interface:Node") || l.contains("type: PipeWire:Interface:Metadata") { let _ = tx.send(None); }
                }
                let _ = c.kill();
                let _ = c.wait();
            }
            std::thread::sleep(Duration::from_secs(2));
        });
        let ours = |s: &str| s == super::link::LOCAL || s == "sakura_speakers";
        let mut cur: Option<(String, Level)> = None;
        let mut sent = Instant::now();
        loop {
            // The heartbeat also keeps the firewall's reply path from Sakura open.
            let first = rx.recv_timeout(Duration::from_secs(1).saturating_sub(sent.elapsed()));
            if matches!(first, Err(RecvTimeoutError::Disconnected)) { return }
            let mut remote = first.unwrap_or(None);
            while let Ok(m) = rx.try_recv() { remote = m.or(remote); }
            let (Some(name), Some(now)) = (sink(), wpctl(&["get-volume", SINK]).as_deref().and_then(parse)) else {
                std::thread::sleep(Duration::from_secs(1)); // no output yet
                continue
            };
            let level = match (&cur, remote) {
                (_, Some(r)) => r,
                // The speaker moved to the other PC: it keeps its level.
                (Some((old, l)), None) if *old != name && ours(old) && ours(&name) => *l,
                _ => now,
            };
            if level != now { set(level); }
            let changed = cur.as_ref().is_none_or(|(_, l)| *l != level);
            if changed || remote.is_some() || sent.elapsed() >= Duration::from_secs(1) {
                let _ = sock.send(&encode(level));
                sent = Instant::now();
            }
            cur = Some((name, level));
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn reads_wpctl_levels() {
    assert_eq!(level::parse("Volume: 0.80\n"), Some((80, false)));
    assert_eq!(level::parse("Volume: 1.25 [MUTED]\n"), Some((125, true)));
    assert_eq!(level::parse("error"), None);
}

#[cfg(target_os = "linux")]
mod link {
    use std::io::{Read, Write};
    use std::net::UdpSocket;
    use std::os::fd::AsRawFd;
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use std::time::{Duration, Instant};

    pub const LOCAL: &str = "alsa_output.pci-0000_00_1b.0.analog-stereo";
    pub static HERE: AtomicBool = AtomicBool::new(false);

    /// Is a speaker plugged into HINOKI's line out? None when the card can't be read.
    pub fn jack() -> Option<bool> {
        let o = Command::new("amixer").args(["-c", "PCH", "cget", "iface=CARD,name=Line Out Jack"]).output().ok()?;
        let t = String::from_utf8_lossy(&o.stdout);
        if t.contains(": values=on") { Some(true) } else if t.contains(": values=off") { Some(false) } else { None }
    }

    pub fn set_default(here: bool) {
        let name = if here { LOCAL } else { "sakura_speakers" };
        let _ = Command::new("pw-metadata")
            .args(["0", "default.configured.audio.sink", &format!("{{\"name\":\"{name}\"}}"), "Spa:String:JSON"])
            .stdout(Stdio::null()).status();
    }

    /// Follow the jack; two equal readings in a row are needed to switch.
    pub fn watch() {
        let mut last = HERE.load(SeqCst);
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(now) = jack() else { continue };
            if now == last && now != HERE.load(SeqCst) {
                eprintln!("workwire-audio: speaker is now on {}", if now { "HINOKI" } else { "Sakura" });
                HERE.store(now, SeqCst);
                set_default(now);
            }
            last = now;
        }
    }

    pub fn to_sakura(sock: &UdpSocket, dest: &str, seq: &mut u32) {
        let child = Command::new("pw-record")
            .args(["--target", "sakura_speakers", "-P", "{ stream.capture.sink=true node.name=workwire-capture node.dont-reconnect=false }",
                   "--rate", "48000", "--channels", "2", "--format", "s16", "--latency", "5ms", "--raw", "-"])
            .stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn();
        let Ok(mut child) = child else { return };
        eprintln!("workwire-audio: capturing sakura_speakers -> {dest}");
        let mut out = child.stdout.take().unwrap();
        let mut pkt = vec![0u8; 4 + 960];
        let mut tail = 0;
        while !HERE.load(SeqCst) {
            if out.read_exact(&mut pkt[4..]).is_err() { break; }
            if !super::should_send(pkt[4..].iter().all(|&b| b == 0), &mut tail) { continue; }
            pkt[..4].copy_from_slice(&seq.to_le_bytes());
            *seq = seq.wrapping_add(1);
            let _ = sock.send_to(&pkt, dest);
        }
        stop(child);
    }

    fn stop(mut c: Child) { let _ = c.kill(); let _ = c.wait(); }

    extern "C" { fn ioctl(fd: i32, req: std::ffi::c_ulong, ...) -> i32; }
    const FIONREAD: std::ffi::c_ulong = 0x541B;

    /// Sakura's sound -> pw-play. The pipe is the jitter buffer: hold it near
    /// 70 ms by resampling up to 0.5 %, which also absorbs clock drift.
    pub fn from_sakura(sock: &UdpSocket, dest: &str) {
        const TARGET: f64 = 0.070 * 48000.0;
        let child = Command::new("pw-play")
            .args(["-P", "{ node.name=workwire-playback node.description=\"Sakura\" media.name=\"Sakura\" }",
                   "--rate", "48000", "--channels", "2", "--format", "s16", "--latency", "10ms", "--raw", "-"])
            .stdin(Stdio::piped()).stderr(Stdio::inherit()).spawn();
        let Ok(mut child) = child else { return };
        eprintln!("workwire-audio: playing Sakura's sound here");
        let mut pipe = child.stdin.take().unwrap();
        let fd = pipe.as_raw_fd();
        let fill = || { let mut n = 0i32; unsafe { ioctl(fd, FIONREAD, &mut n) }; n as f64 / 4.0 };
        let _ = sock.set_read_timeout(Some(Duration::from_millis(10)));
        let mut asked: Option<Instant> = None;
        let mut p = [0u8; 2048];
        let mut rs = super::Resampler::default();
        let mut avg = TARGET;
        let mut heard = Instant::now();
        let mut skips = 0u32;
        let mut out = Vec::with_capacity(4096);
        while HERE.load(SeqCst) {
            if asked.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
                let _ = sock.send_to(b"WANT", dest);
                asked = Some(Instant::now());
            }
            out.clear();
            let f = fill();
            match sock.recv(&mut p) {
                Ok(n) if n >= 8 => {
                    let idle = heard.elapsed() > Duration::from_millis(60);
                    heard = Instant::now();
                    if f < 240.0 || (idle && f < TARGET) {
                        if !idle { skips += 1; eprintln!("workwire-audio: buffer ran dry ({skips})"); }
                        out.resize((TARGET - f) as usize * 4, 0); avg = TARGET;
                    } else { avg += (f - avg) * 0.02; }
                    if f > TARGET * 4.0 { continue; }
                    let rate = u32::from_le_bytes(p[..4].try_into().unwrap()) as f64;
                    if !(8000.0..=384000.0).contains(&rate) { continue; }
                    let err = ((avg - TARGET) / TARGET).clamp(-1.0, 1.0);
                    rs.run(&p[4..n], rate / 48000.0 * (1.0 + 0.005 * err), &mut out);
                }
                // Nothing playing on Sakura: keep pw-play fed so it never blocks.
                _ => if f < 240.0 || (f < TARGET / 2.0 && heard.elapsed() > Duration::from_millis(60)) { out.resize(960 * 4, 0); },
            }
            if !out.is_empty() && pipe.write_all(&out).is_err() { break; }
        }
        drop(pipe);
        stop(child);
    }
}

#[path = "../dark.rs"]
mod dark;

/// Sakura's display follows this PC: AWAKE every second keeps it on, OFF switches it
/// off as soon as logind announces a shutdown or sleep. While agents turned Sakura on and nobody has used it,
/// DARK takes the place of AWAKE. Own socket, so audio timing is untouched.
#[cfg(target_os = "linux")]
mod power {
    use futures_util::StreamExt;
    use std::time::Duration;

    #[zbus::proxy(interface = "org.freedesktop.login1.Manager", default_service = "org.freedesktop.login1", default_path = "/org/freedesktop/login1")]
    trait Manager {
        #[zbus(signal)]
        fn prepare_for_shutdown(&self, start: bool) -> zbus::Result<()>;
        #[zbus(signal)]
        fn prepare_for_sleep(&self, start: bool) -> zbus::Result<()>;
    }

    pub fn run(dest: &str) {
        let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") else { return };
        let _ = sock.set_nonblocking(true);
        let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
        loop {
            if let Err(e) = rt.block_on(follow(&sock, dest)) { eprintln!("workwire-audio: logind: {e}"); }
            beat(&sock, dest);
            std::thread::sleep(Duration::from_secs(2));
        }
    }

    /// One second of the link: what Sakura's display should do, and whether someone began to use Sakura.
    fn beat(sock: &std::net::UdpSocket, dest: &str) {
        let home = std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
        let marker = home.join(".local/state/workwire/sakura-dark");
        let mut used = false;
        let mut p = [0u8; 16];
        while let Ok(n) = sock.recv(&mut p) { used |= &p[..n] == super::dark::USED; }
        if used && std::fs::remove_file(&marker).is_ok() {
            eprintln!("workwire-audio: someone uses Sakura; its display is on again");
            // Its power button shuts it down again, instead of only lighting the display.
            let mut c = std::process::Command::new(home.join(".local/bin/hk-pair"));
            c.arg("ps").arg(home.join("WorkWire/windows/sakura-power.ps1")).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null());
            if let Ok(mut c) = c.spawn() { std::thread::spawn(move || c.wait()); }
        }
        let _ = sock.send_to(if marker.exists() { super::dark::DARK } else { b"AWAKE" }, dest);
    }

    async fn follow(sock: &std::net::UdpSocket, dest: &str) -> zbus::Result<()> {
        let bus = zbus::Connection::system().await?;
        let m = ManagerProxy::new(&bus).await?;
        let mut shutdown = m.receive_prepare_for_shutdown().await?;
        let mut sleep = m.receive_prepare_for_sleep().await?;
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut leaving = false;
        loop {
            let start = tokio::select! {
                _ = tick.tick() => { if !leaving { beat(sock, dest); } continue }
                Some(s) = shutdown.next() => s.args()?.start,
                Some(s) = sleep.next() => s.args()?.start,
                else => return Ok(()),
            };
            leaving = start;
            if start { for _ in 0..3 { let _ = sock.send_to(b"OFF", dest); } eprintln!("workwire-audio: going off, Sakura's display too"); }
        }
    }
}

/// Linear resampler for interleaved stereo s16le, continuous across packets.
#[derive(Default)]
struct Resampler { prev: [f64; 2], pos: f64 }
impl Resampler {
    fn run(&mut self, input: &[u8], step: f64, out: &mut Vec<u8>) {
        for f in input.chunks_exact(4) {
            let cur = [i16::from_le_bytes([f[0], f[1]]) as f64, i16::from_le_bytes([f[2], f[3]]) as f64];
            while self.pos < 1.0 {
                for c in 0..2 {
                    let v = self.prev[c] + (cur[c] - self.prev[c]) * self.pos;
                    out.extend_from_slice(&(v as i16).to_le_bytes());
                }
                self.pos += step;
            }
            self.pos -= 1.0;
            self.prev = cur;
        }
    }
}

#[test]
fn resampler_keeps_rate_and_level() {
    let mut rs = Resampler::default();
    let packet: Vec<u8> = [1000i16.to_le_bytes(), (-1000i16).to_le_bytes()].concat().repeat(441);
    let mut out = Vec::new();
    for _ in 0..100 { rs.run(&packet, 44100.0 / 48000.0, &mut out); }
    assert!((out.len() as i64 / 4 - 48000).abs() <= 2);
    assert_eq!(out[400..404], packet[..4]);
}

#[cfg(target_os = "linux")]
fn main() {
    use std::sync::atomic::Ordering::SeqCst;
    let dest = std::env::args().nth(1).unwrap_or("192.168.8.103:4871".into());
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").expect("bind");
    let _ = sock.set_write_timeout(Some(std::time::Duration::from_millis(50)));
    if let Some(here) = link::jack() { link::HERE.store(here, SeqCst); link::set_default(here); }
    std::thread::spawn(link::watch);
    let to = dest.clone();
    std::thread::spawn(move || power::run(&to));
    let to = dest.clone();
    std::thread::spawn(move || level::run(&to));
    let mut seq: u32 = 0;
    loop {
        if link::HERE.load(SeqCst) { link::from_sakura(&sock, &dest) } else { link::to_sakura(&sock, &dest, &mut seq) }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
}
