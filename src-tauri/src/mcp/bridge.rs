//! UI bridge: tool calls that need UI state are sent to the frontend as `ui-bridge://request
//! {id, tool, args}`; the frontend answers through the `ui_bridge_respond` command.

use serde_json::{json, Value};
use crate::sync::LockExt;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

type Outcome = Result<Value, String>;

#[derive(Default)]
pub struct Bridge {
    pending: Mutex<HashMap<String, oneshot::Sender<Outcome>>>,
}

/// Removes the pending sender when the request ends any way but an answer (timeout, or the future
/// being dropped because the MCP client cancelled), and tells the frontend to stop working on it.
struct CancelGuard<'a, F: FnOnce(String)> {
    bridge: &'a Bridge,
    id: String,
    armed: bool,
    on_cancel: Option<F>,
}

impl<F: FnOnce(String)> Drop for CancelGuard<'_, F> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        self.bridge.pending.lock_safe().remove(&self.id);
        if let Some(f) = self.on_cancel.take() {
            f(self.id.clone());
        }
    }
}

impl Bridge {
    /// Sends `{id, tool, args}` through `emit` and waits for the answer or the timeout.
    #[cfg(test)]
    pub async fn request(&self, tool: &str, args: Value, timeout: Duration, emit: impl FnOnce(Value)) -> Outcome {
        self.request_cancellable(tool, args, timeout, emit, |_| {}).await
    }

    /// Like `request`; `on_cancel(id)` runs when the request is abandoned (timeout or the caller's
    /// future dropped) so the frontend can be told not to commit it.
    pub async fn request_cancellable(&self, tool: &str, args: Value, timeout: Duration, emit: impl FnOnce(Value), on_cancel: impl FnOnce(String)) -> Outcome {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock_safe().insert(id.clone(), tx);
        let mut guard = CancelGuard { bridge: self, id: id.clone(), armed: true, on_cancel: Some(on_cancel) };
        emit(json!({"id": id, "tool": tool, "args": args}));
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => {
                guard.armed = false;
                outcome
            }
            Ok(Err(_)) => {
                guard.armed = false;
                Err("the UI dropped the request".into())
            }
            // The guard removes the sender and sends the cancel when it drops here.
            Err(_) => Err(format!(
                "the AMark window did not answer '{tool}' within {}s (is the app window open and finished loading?)",
                timeout.as_secs()
            )),
        }
    }

    pub async fn request_app(&self, app: &AppHandle, tool: &str, args: Value, timeout: Duration) -> Outcome {
        let (a1, a2) = (app.clone(), app.clone());
        self.request_cancellable(
            tool,
            args,
            timeout,
            move |payload| {
                let _ = a1.emit("ui-bridge://request", payload);
            },
            move |id| {
                let _ = a2.emit("ui-bridge://cancel", json!({ "id": id }));
            },
        )
        .await
    }

    /// Returns false for an unknown id (late answer after a timeout, or a duplicate).
    pub fn respond(&self, id: &str, outcome: Outcome) -> bool {
        match self.pending.lock_safe().remove(id) {
            Some(tx) => tx.send(outcome).is_ok(),
            None => false,
        }
    }

    #[cfg(test)]
    fn pending_len(&self) -> usize {
        self.pending.lock_safe().len()
    }
}

#[tauri::command]
pub fn ui_bridge_respond(bridge: tauri::State<'_, std::sync::Arc<Bridge>>, id: String, result: Option<Value>, error: Option<String>) -> bool {
    let outcome = match error {
        Some(e) => Err(e),
        None => Ok(result.unwrap_or(Value::Null)),
    };
    bridge.respond(&id, outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn correlates_response_by_id() {
        let bridge = Arc::new(Bridge::default());
        let b2 = bridge.clone();
        let res = bridge
            .request("get_ui_state", json!({"x": 1}), Duration::from_secs(2), move |payload| {
                assert_eq!(payload["tool"], "get_ui_state");
                assert_eq!(payload["args"]["x"], 1);
                let id = payload["id"].as_str().unwrap().to_owned();
                tokio::spawn(async move {
                    // a wrong id must not complete the request
                    assert!(!b2.respond("nope", Ok(json!("wrong"))));
                    assert!(b2.respond(&id, Ok(json!({"ok": true}))));
                });
            })
            .await;
        assert_eq!(res.unwrap(), json!({"ok": true}));
        assert_eq!(bridge.pending_len(), 0);
    }

    #[tokio::test]
    async fn error_answers_become_errors() {
        let bridge = Arc::new(Bridge::default());
        let b2 = bridge.clone();
        let res = bridge
            .request("edit_document", json!({}), Duration::from_secs(2), move |p| {
                let id = p["id"].as_str().unwrap().to_owned();
                tokio::spawn(async move {
                    b2.respond(&id, Err("old_string not found".into()));
                });
            })
            .await;
        assert_eq!(res.unwrap_err(), "old_string not found");
    }

    #[tokio::test]
    async fn times_out_and_cleans_up() {
        let bridge = Bridge::default();
        let res = bridge.request("read_document", json!({}), Duration::from_millis(30), |_| {}).await;
        assert!(res.unwrap_err().contains("did not answer"));
        assert_eq!(bridge.pending_len(), 0);
        // a late answer is ignored
        assert!(!bridge.respond("anything", Ok(Value::Null)));
    }

    #[tokio::test]
    async fn timeout_tells_the_frontend_to_cancel() {
        let bridge = Bridge::default();
        let cancelled = std::sync::Mutex::new(Vec::<String>::new());
        let seen = std::sync::Mutex::new(String::new());
        let res = bridge
            .request_cancellable("edit_document", json!({}), Duration::from_millis(30), |p| *seen.lock_safe() = p["id"].as_str().unwrap().to_owned(), |id| cancelled.lock_safe().push(id))
            .await;
        assert!(res.is_err());
        assert_eq!(cancelled.lock_safe().as_slice(), [seen.lock_safe().clone()]);
        assert_eq!(bridge.pending_len(), 0);
    }

    #[tokio::test]
    async fn dropping_the_request_cancels_it_and_removes_the_sender() {
        let bridge = Arc::new(Bridge::default());
        let cancelled = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let (b2, c2) = (bridge.clone(), cancelled.clone());
        let task = tokio::spawn(async move {
            b2.request_cancellable("insert_text", json!({}), Duration::from_secs(30), |_| {}, move |id| c2.lock_safe().push(id)).await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(bridge.pending_len(), 1);
        task.abort(); // what a cancelled MCP request does to the dispatch future
        let _ = task.await;
        assert_eq!(bridge.pending_len(), 0, "the sender is removed");
        assert_eq!(cancelled.lock_safe().len(), 1, "the frontend is told");
    }

    #[tokio::test]
    async fn an_answered_request_does_not_send_a_cancel() {
        let bridge = Arc::new(Bridge::default());
        let b2 = bridge.clone();
        let cancelled = std::sync::Mutex::new(0);
        let res = bridge
            .request_cancellable("t", json!({}), Duration::from_secs(2), move |p| {
                let id = p["id"].as_str().unwrap().to_owned();
                tokio::spawn(async move {
                    b2.respond(&id, Ok(json!(1)));
                });
            }, |_| *cancelled.lock_safe() += 1)
            .await;
        assert_eq!(res.unwrap(), json!(1));
        assert_eq!(*cancelled.lock_safe(), 0);
    }

    #[tokio::test]
    async fn concurrent_requests_do_not_mix() {
        let bridge = Arc::new(Bridge::default());
        let mut handles = vec![];
        for n in 0..5 {
            let b = bridge.clone();
            handles.push(tokio::spawn(async move {
                let b2 = b.clone();
                b.request("t", json!({"n": n}), Duration::from_secs(2), move |p| {
                    let id = p["id"].as_str().unwrap().to_owned();
                    let n = p["args"]["n"].clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(10 * (5 - n.as_u64().unwrap()))).await;
                        b2.respond(&id, Ok(n));
                    });
                })
                .await
                .unwrap()
            }));
        }
        for (n, h) in handles.into_iter().enumerate() {
            assert_eq!(h.await.unwrap(), json!(n));
        }
    }
}
