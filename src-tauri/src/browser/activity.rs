//! What the agent is doing with a tab, for the mark in the tab strip. The mark stays a moment after
//! a call ended, so that a quick action in a tab nobody is looking at is still seen; it goes when the
//! turn of the chat that made it ends (that agent is done, the tab must not say it still acts). The
//! marks another chat left stay until its own turn ends.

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

/// The uses of one tab that are going on, and the ones that just ended, by who made them (the
/// chat's session id; `None` for a use no chat made, such as a debug script).
#[derive(Debug, Default)]
pub struct Activity {
    going: [u32; 3],
    ended: Vec<(Option<String>, AgentUse, Instant)>,
}

impl Activity {
    pub fn begin(&mut self, what: AgentUse) {
        self.going[what as usize] += 1;
    }

    /// A use by `by` (a chat's session id) ended.
    pub fn end(&mut self, what: AgentUse, now: Instant, by: Option<&str>) {
        let n = &mut self.going[what as usize];
        *n = n.saturating_sub(1);
        // An answered card leaves no trace of its own: what it allowed marks the tab itself.
        if what == AgentUse::Waiting {
            return;
        }
        self.ended.retain(|(_, _, at)| now.duration_since(*at) < LINGER);
        match self.ended.iter_mut().find(|(who, _, _)| who.as_deref() == by) {
            // Reading right after acting (a snapshot after a click) does not hide that it acted.
            Some(e) => *e = (e.0.take(), e.1.max(what), now),
            None => self.ended.push((by.map(str::to_owned), what, now)),
        }
    }

    /// The turn of the chat `session` ended: the marks that only linger after its calls go now. Calls
    /// still running keep theirs, and so do the lingering marks of other chats.
    pub fn turn_ended(&mut self, session: &str) {
        self.ended.retain(|(who, _, _)| who.as_deref() != Some(session));
    }

    pub fn current(&self, now: Instant) -> Option<AgentUse> {
        let going = [AgentUse::Waiting, AgentUse::Acting, AgentUse::Reading].into_iter().find(|w| self.going[*w as usize] > 0);
        let ended = self.ended.iter().filter(|(_, _, at)| now.duration_since(*at) < LINGER).map(|(_, w, _)| *w).max();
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
        a.end(AgentUse::Reading, t, None);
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
        a.end(AgentUse::Acting, t, None);
        a.end(AgentUse::Reading, t + Duration::from_secs(1), None);
        assert_eq!(a.current(t + Duration::from_secs(2)), Some(AgentUse::Acting), "a later read does not hide the action");
        a.begin(AgentUse::Waiting);
        assert_eq!(a.current(t + Duration::from_secs(2)), Some(AgentUse::Waiting));
        a.end(AgentUse::Waiting, t + Duration::from_secs(60), None);
        assert_eq!(a.current(t + Duration::from_secs(60)), None, "an answered card leaves no mark");
        a.end(AgentUse::Waiting, t, None);
        assert_eq!(a.current(t + Duration::from_secs(60)), None, "never below zero");
    }

    /// M9 fixes from phase 6, 8: the tab said "acting" for seconds after the agent's turn had ended.
    #[test]
    fn the_end_of_the_turn_takes_the_lingering_mark_away_but_not_a_running_call() {
        let t = Instant::now();
        let mut a = Activity::default();
        a.begin(AgentUse::Acting);
        a.end(AgentUse::Acting, t, Some("s1"));
        a.begin(AgentUse::Reading);
        assert_eq!(a.current(t), Some(AgentUse::Acting));
        a.turn_ended("s1");
        assert_eq!(a.current(t), Some(AgentUse::Reading), "a call still running keeps its mark");
        a.end(AgentUse::Reading, t, Some("s1"));
        a.turn_ended("s1");
        assert_eq!(a.current(t), None);
    }

    /// M9 fixes from phase 6, round 2, 14: one chat's turn ending took away the mark another chat,
    /// still working, had left on its tab.
    #[test]
    fn the_end_of_one_chats_turn_leaves_another_chats_mark() {
        let t = Instant::now();
        let mut a = Activity::default();
        a.begin(AgentUse::Acting);
        a.end(AgentUse::Acting, t, Some("busy"));
        a.begin(AgentUse::Reading);
        a.end(AgentUse::Reading, t, Some("done"));
        a.turn_ended("done");
        assert_eq!(a.current(t), Some(AgentUse::Acting), "the busy chat's mark stays");
        a.turn_ended("busy");
        assert_eq!(a.current(t), None);

        // A chat that reads where another acted: its turn ending leaves the other's action marked.
        a.begin(AgentUse::Acting);
        a.end(AgentUse::Acting, t, Some("busy"));
        a.begin(AgentUse::Reading);
        a.end(AgentUse::Reading, t + Duration::from_secs(1), Some("done"));
        a.turn_ended("done");
        assert_eq!(a.current(t + Duration::from_secs(1)), Some(AgentUse::Acting));
        // A mark no chat made only lingers; no turn takes it.
        a.turn_ended("busy");
        a.begin(AgentUse::Reading);
        a.end(AgentUse::Reading, t, None);
        a.turn_ended("busy");
        assert_eq!(a.current(t), Some(AgentUse::Reading));
        assert_eq!(a.current(t + LINGER), None);
    }
}
