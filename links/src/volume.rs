// One volume for both PCs. HINOKI holds the shared level: it sends it on every change and once a
// second. Sakura reports its own changes until HINOKI's reply shows the same level.
// Packet, both ways: b"VOL" [percent u8] [muted u8]. The percentage is the one each slider shows.
use std::time::{Duration, Instant};

pub type Level = (u8, bool);

pub fn encode((pct, muted): Level) -> [u8; 5] { [b'V', b'O', b'L', pct, muted as u8] }

pub fn decode(p: &[u8]) -> Option<Level> {
    match p { [b'V', b'O', b'L', pct @ 0..=150, m @ 0..=1] => Some((*pct, *m == 1)), _ => None }
}

/// Sakura's half: decides what to apply here and what to report to HINOKI.
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Follower { last: Option<Level>, pending: Option<Instant> }

#[cfg_attr(not(windows), allow(dead_code))]
impl Follower {
    /// `now` is the level on this PC, `hinoki` a level just received. Returns (level to set, level to send).
    pub fn step(&mut self, now: Level, hinoki: Option<Level>, t: Instant) -> (Option<Level>, Option<Level>) {
        if self.last.is_some_and(|l| l != now) { self.pending = Some(t); }
        if self.last.is_some() { self.last = Some(now); }
        // Without an answer in one second HINOKI's level counts again.
        if self.pending.is_some_and(|s| t.duration_since(s) > Duration::from_secs(1)) { self.pending = None; }
        let mut set = None;
        if let Some((pct, muted)) = hinoki {
            let want = (pct.min(100), muted); // HINOKI can go over 100 %, Windows can't
            if want == now { self.pending = None; self.last = Some(now); }
            else if self.pending.is_none() { set = Some(want); }
        }
        (set, self.pending.map(|_| now))
    }

    /// The level Windows reports after a `set`, so its rounding never looks like a change by the user.
    pub fn applied(&mut self, now: Level) { self.last = Some(now); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packets_round_trip_and_reject_others() {
        assert_eq!(decode(&encode((37, true))), Some((37, true)));
        for bad in [&b"WANT"[..], b"OFF", b"AWAKE", b"VOL", b"VOL\xff\x00", b"VOL\x10\x02"] { assert_eq!(decode(bad), None); }
    }

    #[test]
    fn hinoki_sets_the_first_level() {
        let (mut f, t) = (Follower::default(), Instant::now());
        assert_eq!(f.step((30, false), None, t), (None, None));
        assert_eq!(f.step((30, false), Some((80, false)), t), (Some((80, false)), None));
        f.applied((80, false));
        assert_eq!(f.step((80, false), Some((80, false)), t), (None, None));
    }

    #[test]
    fn a_change_here_survives_stale_levels_until_confirmed() {
        let (mut f, t) = (Follower::default(), Instant::now());
        f.applied((80, false));
        let ms = |n| t + Duration::from_millis(n);
        assert_eq!(f.step((60, false), Some((80, false)), ms(0)), (None, Some((60, false))));
        assert_eq!(f.step((50, false), Some((60, false)), ms(50)), (None, Some((50, false))));
        assert_eq!(f.step((50, false), Some((50, false)), ms(100)), (None, None));
        assert_eq!(f.step((50, false), Some((50, true)), ms(150)), (Some((50, true)), None));
    }

    #[test]
    fn an_unanswered_change_gives_way_and_boost_never_bounces() {
        let (mut f, t) = (Follower::default(), Instant::now());
        f.applied((80, false));
        assert!(f.step((60, false), None, t).1.is_some());
        assert_eq!(f.step((60, false), Some((80, false)), t + Duration::from_millis(1100)), (Some((80, false)), None));
        f.applied((100, false));
        assert_eq!(f.step((100, false), Some((130, false)), t + Duration::from_secs(3)), (None, None));
    }
}
