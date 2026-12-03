//! Pure per-session state machine of the agent process: which turn is running, which process
//! generation is current, and who may change what. The manager holds one per chat session behind
//! its mutex and only ever transitions it through these functions, so a send, a result line, an
//! exit and a stop can race without overwriting each other:
//!
//! - a turn is *claimed* (Idle -> Starting) atomically before anything is awaited;
//! - each spawned process has a *generation*; events of an older generation are ignored;
//! - the turn is set to Running before the message is written to stdin, so a fast result cannot be
//!   overwritten afterwards;
//! - the stop watchdog is bound to the turn (and generation) it was started for.

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Phase {
    #[default]
    Idle,
    /// A turn is claimed; the process is being started / the message is being prepared.
    Starting,
    Running,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Idle => "idle",
            Phase::Starting => "starting",
            Phase::Running => "running",
        }
    }
}

#[derive(Debug, Default)]
pub struct Machine {
    phase: Phase,
    /// Id of the current (or last) turn; bumped by every successful claim.
    turn: u64,
    /// Generation of the current process (0 = none yet). Bumped on every spawn and every detach.
    generation: u64,
    /// The turn the user asked to stop.
    interrupted_turn: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Busy;

impl Machine {
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    /// The number of the last turn claimed.
    pub fn turn(&self) -> u64 {
        self.turn
    }
    pub fn is_current(&self, generation: u64) -> bool {
        self.generation == generation
    }

    /// Idle -> Starting. Returns the new turn id, or `Busy` when a turn is already in flight.
    pub fn try_claim(&mut self) -> Result<u64, Busy> {
        if self.phase() != Phase::Idle {
            return Err(Busy);
        }
        self.phase = Phase::Starting;
        self.turn += 1;
        self.interrupted_turn = None;
        Ok(self.turn)
    }

    /// A new process was spawned: returns its generation.
    pub fn new_generation(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    /// The current process is being replaced or stopped on purpose: its events become obsolete.
    pub fn detach(&mut self) {
        self.generation += 1;
    }

    /// Starting -> Running, only for the turn that claimed it. Call before writing to stdin.
    pub fn mark_running(&mut self, turn: u64) -> bool {
        if self.turn == turn && self.phase() == Phase::Starting {
            self.phase = Phase::Running;
            true
        } else {
            false
        }
    }

    /// The claimed turn could not start (spawn or write failed): back to Idle, for that turn only.
    pub fn release(&mut self, turn: u64) -> bool {
        if self.turn == turn && self.phase() != Phase::Idle {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    /// A `result` line from `generation`. Returns true when it finished the running turn.
    pub fn on_result(&mut self, generation: u64) -> bool {
        if generation != self.generation || self.phase() != Phase::Running {
            return false;
        }
        self.phase = Phase::Idle;
        true
    }

    /// The process of `generation` exited. Returns `Some(was_busy)` when it was the current one
    /// (the phase goes to Idle), `None` for an obsolete generation (nothing changes).
    pub fn on_exit(&mut self, generation: u64) -> Option<bool> {
        if generation != self.generation {
            return None;
        }
        let was_busy = self.phase() != Phase::Idle;
        self.phase = Phase::Idle;
        Some(was_busy)
    }

    /// The user pressed Stop. Returns the turn to stop, or None when nothing is running.
    pub fn interrupt(&mut self) -> Option<u64> {
        if self.phase() == Phase::Idle {
            return None;
        }
        self.interrupted_turn = Some(self.turn);
        Some(self.turn)
    }

    pub fn was_interrupted(&self) -> bool {
        self.interrupted_turn == Some(self.turn) && self.phase() != Phase::Idle
    }

    /// Reads and clears the stop request of `turn` (the send path uses it to not write the
    /// message of a turn that was stopped while the process was starting).
    pub fn take_interrupt(&mut self, turn: u64) -> bool {
        if self.interrupted_turn == Some(turn) {
            self.interrupted_turn = None;
            true
        } else {
            false
        }
    }

    /// Should the stop watchdog of (`turn`, `generation`) still act?
    pub fn watchdog_due(&self, turn: u64, generation: u64) -> bool {
        self.turn == turn && self.generation == generation && self.phase() != Phase::Idle
    }
}

/// Stop watchdog schedule: SIGTERM to the process group `GRACE_SECS` after Stop, SIGKILL
/// `TERM_WAIT_SECS` later if it is still there, then a bounded wait for the reaper.
pub const GRACE_SECS: u64 = 4;
pub const TERM_WAIT_SECS: u64 = 3;
pub const KILL_WAIT_SECS: u64 = 2;

/// Which model a send asks for. `requested`: `Some("default")` is an explicit reset to the CLI's
/// default model, `Some(x)` picks x, `None` keeps what the chat already has.
pub fn resolve_model(requested: Option<&str>, stored: Option<&str>) -> Option<String> {
    let valid = |m: &str| !m.is_empty() && m != "default";
    match requested {
        Some(m) if valid(m) => Some(m.to_owned()),
        Some(_) => None,
        None => stored.filter(|m| valid(m)).map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_is_exclusive_until_released_or_finished() {
        let mut m = Machine::default();
        let t1 = m.try_claim().unwrap();
        assert_eq!(m.phase(), Phase::Starting);
        assert_eq!(m.try_claim(), Err(Busy), "a second send while starting is refused");
        assert!(m.mark_running(t1));
        assert_eq!(m.try_claim(), Err(Busy), "...and while running");
        let g = m.new_generation();
        assert!(m.on_result(g));
        assert_eq!(m.phase(), Phase::Idle);
        let t2 = m.try_claim().unwrap();
        assert_eq!(t2, t1 + 1);
    }

    #[test]
    fn a_fast_result_after_mark_running_is_not_overwritten() {
        let mut m = Machine::default();
        let g = m.new_generation();
        let t = m.try_claim().unwrap();
        assert!(m.mark_running(t)); // set before the stdin write
        assert!(m.on_result(g)); // result arrives immediately
        assert_eq!(m.phase(), Phase::Idle);
        // the send path must not flip it back to Running
        assert!(!m.mark_running(t));
        assert_eq!(m.phase(), Phase::Idle);
    }

    #[test]
    fn result_before_running_is_ignored() {
        let mut m = Machine::default();
        let g = m.new_generation();
        m.try_claim().unwrap();
        assert!(!m.on_result(g), "a stale result line cannot end a turn that has not started");
        assert_eq!(m.phase(), Phase::Starting);
    }

    #[test]
    fn events_of_an_obsolete_generation_are_ignored() {
        let mut m = Machine::default();
        let old = m.new_generation();
        let t = m.try_claim().unwrap();
        m.mark_running(t);
        // model change: the old process is detached and a new one spawned
        m.detach();
        let new = m.new_generation();
        assert!(!m.is_current(old));
        assert!(m.is_current(new));
        assert!(!m.on_result(old));
        assert_eq!(m.on_exit(old), None, "the old process's exit must not idle the new turn");
        assert_eq!(m.phase(), Phase::Running);
        assert_eq!(m.on_exit(new), Some(true));
        assert_eq!(m.phase(), Phase::Idle);
    }

    #[test]
    fn release_only_affects_its_own_turn() {
        let mut m = Machine::default();
        let t1 = m.try_claim().unwrap();
        assert!(m.release(t1));
        let t2 = m.try_claim().unwrap();
        assert!(!m.release(t1), "a late failure of turn 1 cannot free turn 2");
        assert_eq!(m.phase(), Phase::Starting);
        assert!(m.release(t2));
    }

    #[test]
    fn interrupt_is_bound_to_the_turn() {
        let mut m = Machine::default();
        assert_eq!(m.interrupt(), None);
        let g = m.new_generation();
        let t1 = m.try_claim().unwrap();
        m.mark_running(t1);
        assert_eq!(m.interrupt(), Some(t1));
        assert!(m.was_interrupted());
        assert!(m.watchdog_due(t1, g));
        assert!(m.on_result(g));
        assert!(!m.watchdog_due(t1, g), "the turn ended: the watchdog stands down");
        let t2 = m.try_claim().unwrap();
        m.mark_running(t2);
        assert!(!m.watchdog_due(t1, g), "a new turn is not the watchdog's business");
        assert!(!m.was_interrupted(), "the stop of turn 1 does not apply to turn 2");
    }

    #[test]
    fn stop_during_starting_is_seen_by_the_send_path() {
        let mut m = Machine::default();
        let t = m.try_claim().unwrap();
        assert_eq!(m.interrupt(), Some(t));
        assert!(m.take_interrupt(t));
        assert!(!m.take_interrupt(t), "read once");
        assert!(m.release(t));
    }

    #[test]
    fn exit_of_the_current_process_reports_busy() {
        let mut m = Machine::default();
        let g = m.new_generation();
        assert_eq!(m.on_exit(g), Some(false), "idle exit is not an error");
        let g2 = m.new_generation();
        let t = m.try_claim().unwrap();
        m.mark_running(t);
        assert_eq!(m.on_exit(g2), Some(true));
    }

    // The watchdog is bounded: a stuck process is gone within 12 s of Stop.
    const _: () = assert!(GRACE_SECS + TERM_WAIT_SECS + KILL_WAIT_SECS <= 12);
    const _: () = assert!(TERM_WAIT_SECS > 0 && KILL_WAIT_SECS > 0);

    #[test]
    fn model_resolution() {
        assert_eq!(resolve_model(Some("opus"), Some("sonnet")).as_deref(), Some("opus"));
        assert_eq!(resolve_model(Some("default"), Some("sonnet")), None, "explicit reset");
        assert_eq!(resolve_model(Some(""), Some("sonnet")), None);
        assert_eq!(resolve_model(None, Some("sonnet")).as_deref(), Some("sonnet"), "unspecified keeps");
        assert_eq!(resolve_model(None, Some("default")), None);
        assert_eq!(resolve_model(None, None), None);
    }
}
