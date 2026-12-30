//! A renderer can withdraw a pending switch while the native copy is staged.
//! Only a single matching reply can release it, before publishing any file.
use std::collections::HashMap;
use std::sync::{mpsc, LazyLock, Mutex};
use std::time::Duration;

static PENDING: LazyLock<Mutex<HashMap<String, mpsc::Sender<bool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const CANCELLED: &str = "The session transfer was cancelled or timed out";

pub fn confirm(ticket: &str, allowed: bool) -> Result<(), String> {
    let tx = PENDING
        .lock()
        .map_err(|_| CANCELLED)?
        .remove(ticket)
        .ok_or(CANCELLED)?;
    tx.send(allowed).map_err(|_| CANCELLED.into())
}

pub fn request(send: impl FnOnce(String) -> bool) -> Result<(), String> {
    wait(send, Duration::from_secs(5))
}

fn wait(send: impl FnOnce(String) -> bool, timeout: Duration) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let ticket = uuid::Uuid::new_v4().to_string();
    PENDING
        .lock()
        .map_err(|_| CANCELLED)?
        .insert(ticket.clone(), tx);
    let allowed = send(ticket.clone()) && rx.recv_timeout(timeout) == Ok(true);
    PENDING.lock().map_err(|_| CANCELLED)?.remove(&ticket);
    if allowed {
        Ok(())
    } else {
        Err(CANCELLED.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_one_shot_matching_positive_reply_publishes() {
        for allowed in [true, false] {
            let result = request(|ticket| {
                assert!(confirm("unrelated", true).is_err());
                confirm(&ticket, allowed).unwrap();
                assert!(confirm(&ticket, true).is_err());
                true
            });
            assert_eq!(result.is_ok(), allowed);
        }
        let mut stale = String::new();
        assert!(wait(
            |ticket| {
                stale = ticket;
                true
            },
            Duration::ZERO
        )
        .is_err());
        assert!(confirm(&stale, true).is_err());
        assert!(request(|_| false).is_err());
    }
}
