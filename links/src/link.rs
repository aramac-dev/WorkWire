//! Shared by the Linux sender and the Windows input agent.
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
pub const PING: Duration = Duration::from_millis(400);
pub const TIMEOUT: Duration = Duration::from_secs(2);
pub const WRITE_TIMEOUT: Duration = Duration::from_millis(400);
pub const REARM: Duration = Duration::from_millis(150);

#[derive(Default)]
pub struct Push {
    run: Option<(Instant, Instant)>,
    pub counts: i32,
}

impl Push {
    // Only a fresh outward movement can cross. A vertical slide or a pause
    // must never finish an earlier push, even after the time limit.
    pub fn advance(&mut self, dx: i32, now: Instant, distance: i32, ms: u128) -> bool {
        if dx < 0 {
            *self = Self::default();
        }
        if dx <= 0 { return false; }
        if self.run.is_none_or(|(_, last)| now.duration_since(last) > Duration::from_millis(200)) {
            self.run = Some((now, now));
            self.counts = 0;
        }
        let (start, last) = self.run.as_mut().unwrap();
        *last = now;
        self.counts = self.counts.saturating_add(dx);
        self.counts >= distance || (ms > 0 && now.duration_since(*start).as_millis() >= ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distance_steady_push_and_reversal() {
        let base = Instant::now();
        let mut push = Push::default();
        let mut step = |dx, t| push.advance(dx, base + Duration::from_millis(t), 100, 400);
        assert!(!step(99, 0));
        assert!(!step(-1, 10));
        assert!(!step(1, 20));
        assert!(step(99, 30));
        assert!(!step(1, 300));
        assert!(!step(1, 500));
        assert!(step(1, 700));
    }

    #[test]
    fn no_cross_from_drift_or_a_stale_push() {
        let base = Instant::now();
        let mut push = Push::default();
        assert!(!push.advance(60, base, 100, 0));
        assert!(!push.advance(0, base + Duration::from_millis(410), 100, 400));
        assert!(!push.advance(60, base + Duration::from_millis(420), 100, 400));
    }
}
