// Sakura turned on by agents, not by a person: its display stays off until someone uses it.
// HINOKI sends DARK every second while its marker file exists; Sakura answers USED after any key or
// mouse input, and HINOKI removes the marker. `hk-pair wake` makes the marker.
use std::time::{Duration, Instant};

pub const DARK: &[u8] = b"DARK";
pub const USED: &[u8] = b"USED";

#[derive(Debug, PartialEq)]
pub enum Do { Nothing, DisplayOff, SayUsed }

/// Sakura's side.
#[derive(Default)]
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub struct Dark { since: Option<Instant>, last: Option<Instant>, off: Option<Instant>, used: bool }

#[cfg_attr(target_os = "linux", allow(dead_code))]
impl Dark {
    /// DARK arrived. After ten seconds without one it is a new time in the dark.
    pub fn packet(&mut self, now: Instant) {
        if self.last.is_none_or(|t| now - t > Duration::from_secs(10)) { *self = Self { since: Some(now), ..Self::default() }; }
        self.last = Some(now);
    }

    /// AWAKE arrived: someone uses the two PCs.
    pub fn end(&mut self) { *self = Self::default(); }

    /// `idle`: time since the last input. Starting up lights the display again, so it is switched off
    /// every five seconds for the first half minute. After that Windows' own idle time does it, so
    /// that the power button can light it and it stays lit.
    pub fn step(&mut self, now: Instant, idle: Duration) -> Do {
        let (Some(since), Some(last)) = (self.since, self.last) else { return Do::Nothing };
        if now - last > Duration::from_secs(10) { self.end(); return Do::Nothing; }
        let dark = now - since;
        self.used |= idle + Duration::from_millis(500) < dark;
        if self.used { return Do::SayUsed; }
        let due = self.off.is_none_or(|t| now - t >= Duration::from_secs(5));
        if due && dark <= Duration::from_secs(30) { self.off = Some(now); return Do::DisplayOff; }
        Do::Nothing
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const S: Duration = Duration::from_secs(1);

    #[test]
    fn goes_dark_at_once_and_stays_so_while_nobody_touches_it() {
        let t = Instant::now();
        let mut d = Dark::default();
        assert_eq!(d.step(t, S), Do::Nothing);
        let mut off = 0;
        for i in 0..120 {
            d.packet(t + S * i);
            // The last input was the sign-in, three seconds before.
            match d.step(t + S * i, S * (i + 3)) { Do::DisplayOff => off += 1, Do::SayUsed => panic!("nobody used it"), Do::Nothing => {} }
            if i == 0 { assert_eq!(off, 1); }
        }
        assert_eq!(off, 7);
    }

    #[test]
    fn any_input_ends_it_and_is_repeated_until_hinoki_knows() {
        let t = Instant::now();
        let mut d = Dark::default();
        d.packet(t);
        assert_eq!(d.step(t, S), Do::DisplayOff);
        d.packet(t + S * 9);
        assert_eq!(d.step(t + S * 9, Duration::ZERO), Do::SayUsed);
        assert_eq!(d.step(t + S * 10, S * 4), Do::SayUsed);
        d.end();
        assert_eq!(d.step(t + S * 11, S * 5), Do::Nothing);
    }

    #[test]
    fn a_new_time_in_the_dark_forgets_the_last_one() {
        let t = Instant::now();
        let mut d = Dark::default();
        d.packet(t);
        assert_eq!(d.step(t + S * 2, Duration::ZERO), Do::SayUsed);
        assert_eq!(d.step(t + S * 20, S * 18), Do::Nothing);
        d.packet(t + S * 60);
        assert_eq!(d.step(t + S * 60, S * 58), Do::DisplayOff);
    }
}
