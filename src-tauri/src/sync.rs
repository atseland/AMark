//! Lock and thread helpers that keep one panic from taking the rest of the app down.
//!
//! A `std::sync::Mutex` is "poisoned" when a thread panics while holding it; every later
//! `lock().unwrap()` then panics too, so a single bug in one command would break every command that
//! touches the same state (the database connection, the watcher, the agent manager). The data
//! behind AMark's locks stays consistent across a panic (SQLite rolls back an unfinished
//! transaction when it is dropped; the maps are updated in single statements), so recovering the
//! guard is the right answer. The recovery is logged once per lock site.

use std::sync::{Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};

pub trait LockExt<T: ?Sized> {
    /// `lock()`, recovering the data of a poisoned lock instead of panicking.
    fn lock_safe(&self) -> MutexGuard<'_, T>;
}

impl<T: ?Sized> LockExt<T> for Mutex<T> {
    #[track_caller]
    fn lock_safe(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|e: PoisonError<_>| {
            let at = std::panic::Location::caller();
            crate::diag::warn(&format!("recovered a poisoned lock at {}:{}", at.file(), at.line()));
            self.clear_poison();
            e.into_inner()
        })
    }
}

pub trait RwLockExt<T: ?Sized> {
    fn read_safe(&self) -> RwLockReadGuard<'_, T>;
    fn write_safe(&self) -> RwLockWriteGuard<'_, T>;
}

impl<T: ?Sized> RwLockExt<T> for RwLock<T> {
    fn read_safe(&self) -> RwLockReadGuard<'_, T> {
        self.read().unwrap_or_else(PoisonError::into_inner)
    }
    fn write_safe(&self) -> RwLockWriteGuard<'_, T> {
        self.write().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Runs `body` on a named thread and runs it again (after `backoff`) if it panics, so a
/// long-lived worker (watcher, endpoint) cannot die silently. `body` returning ends the thread.
/// At most `max_restarts` restarts; each one is logged.
pub fn spawn_supervised<F>(name: &str, max_restarts: u32, backoff: std::time::Duration, body: F) -> std::io::Result<std::thread::JoinHandle<()>>
where
    F: Fn() + Send + Sync + 'static,
{
    let n = name.to_owned();
    std::thread::Builder::new().name(n.clone()).spawn(move || {
        let mut restarts = 0;
        loop {
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(&body)) {
                Ok(()) => return,
                Err(_) if restarts < max_restarts => {
                    restarts += 1;
                    crate::diag::error(&format!("thread '{n}' panicked; restarting ({restarts}/{max_restarts})"));
                    std::thread::sleep(backoff);
                }
                Err(_) => {
                    crate::diag::error(&format!("thread '{n}' panicked too often; it stays stopped"));
                    return;
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    #[test]
    fn a_poisoned_mutex_is_recovered() {
        let m = Arc::new(Mutex::new(1));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock_safe();
            panic!("boom");
        })
        .join();
        assert!(m.is_poisoned());
        *m.lock_safe() += 1;
        assert_eq!(*m.lock_safe(), 2);
        assert!(!m.is_poisoned());
    }

    #[test]
    fn a_supervised_thread_restarts_after_a_panic() {
        let runs = Arc::new(AtomicU32::new(0));
        let r = runs.clone();
        let h = spawn_supervised("test-worker", 3, std::time::Duration::from_millis(1), move || {
            if r.fetch_add(1, Ordering::SeqCst) < 2 {
                panic!("fail");
            }
        })
        .unwrap();
        h.join().unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn a_supervised_thread_gives_up() {
        let runs = Arc::new(AtomicU32::new(0));
        let r = runs.clone();
        let h = spawn_supervised("test-worker", 2, std::time::Duration::from_millis(1), move || {
            r.fetch_add(1, Ordering::SeqCst);
            panic!("always");
        })
        .unwrap();
        h.join().unwrap();
        assert_eq!(runs.load(Ordering::SeqCst), 3);
    }
}
