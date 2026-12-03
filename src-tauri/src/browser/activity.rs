//! What the agent is doing with a tab, for the mark in the tab strip. The mark stays a moment after
//! a call ended, so that a quick action in a tab nobody is looking at is still seen.

use serde::Serialize;
use std::time::{Duration, Instant};

/// How long the mark stays after the agent's last call on the tab ended.
pub const LINGER: Duration = Duration::from_secs(6);

/// Ordered by what the user should hear about first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentUse {
    /// The agent reads the page.
    Reading,
    /// The agent acts in the page (loads, clicks, types, runs script).
    Acting,
    /// An approval card about this tab waits for the user.
    Waiting,
}

/// The uses of one tab that are going on, and the one that just ended.
#[derive(Debug, Default)]
pub struct Activity {
    going: [u32; 3],
    ended: Option<(AgentUse, Instant)>,
}

impl Activity {
    pub fn begin(&mut self, what: AgentUse) {
        self.going[what as usize] += 1;
    }

    pub fn end(&mut self, what: AgentUse, now: Instant) {
        let n = &mut self.going[what as usize];
        *n = n.saturating_sub(1);
        // An answered card leaves no trace of its own: what it allowed marks the tab itself.
        if what == AgentUse::Waiting {
            return;
        }
        // Reading right after acting (a snapshot after a click) does not hide that it acted.
        let keep = self.ended.filter(|(w, at)| *w > what && now.duration_since(*at) < LINGER).map_or(what, |(w, _)| w);
        self.ended = Some((keep, now));
    }

    pub fn current(&self, now: Instant) -> Option<AgentUse> {
        let going = [AgentUse::Waiting, AgentUse::Acting, AgentUse::Reading].into_iter().find(|w| self.going[*w as usize] > 0);
        let ended = self.ended.filter(|(_, at)| now.duration_since(*at) < LINGER).map(|(w, _)| w);
        going.max(ended)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mark_covers_the_call_and_a_moment_after_it() {
        let t = Instant::now();
        let mut a = Activity::default();
        assert_eq!(a.current(t), None);
        a.begin(AgentUse::Reading);
        assert_eq!(a.current(t + LINGER * 10), Some(AgentUse::Reading), "as long as the call runs");
        a.end(AgentUse::Reading, t);
        assert_eq!(a.current(t + LINGER / 2), Some(AgentUse::Reading));
        assert_eq!(a.current(t + LINGER), None);
    }

    #[test]
    fn acting_and_waiting_come_before_reading() {
        let t = Instant::now();
        let mut a = Activity::default();
        a.begin(AgentUse::Acting);
        a.begin(AgentUse::Reading);
        assert_eq!(a.current(t), Some(AgentUse::Acting));
        a.end(AgentUse::Acting, t);
        a.end(AgentUse::Reading, t + Duration::from_secs(1));
        assert_eq!(a.current(t + Duration::from_secs(2)), Some(AgentUse::Acting), "a later read does not hide the action");
        a.begin(AgentUse::Waiting);
        assert_eq!(a.current(t + Duration::from_secs(2)), Some(AgentUse::Waiting));
        a.end(AgentUse::Waiting, t + Duration::from_secs(60));
        assert_eq!(a.current(t + Duration::from_secs(60)), None, "an answered card leaves no mark");
        a.end(AgentUse::Waiting, t);
        assert_eq!(a.current(t + Duration::from_secs(60)), None, "never below zero");
    }
}
