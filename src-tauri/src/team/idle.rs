//! Collapse concurrent bind and turn-end notifications into one pass per team.
//! A notification arriving during dispatch is retained for the next pass.
//! Nothing is scheduled when the last pass drains the queue.

use super::*;
use std::collections::hash_map::Entry;

type Sessions = HashMap<String, String>;

#[derive(Default)]
pub(super) struct IdleQueue(Mutex<HashMap<String, Sessions>>);

impl IdleQueue {
    /// Only the first event starts a worker. A session ID is unique, so
    /// repeated notifications for the same session cost one map entry.
    fn push(&self, team: &str, member: String, session: String) -> bool {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match pending.entry(team.to_owned()) {
            Entry::Vacant(entry) => {
                entry.insert(HashMap::from([(member, session)]));
                true
            }
            Entry::Occupied(mut entry) => {
                entry.get_mut().insert(member, session);
                false
            }
        }
    }

    fn next(&self, team: &str) -> Option<Sessions> {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let sessions = pending.get_mut(team)?;
        if sessions.is_empty() {
            pending.remove(team);
            None
        } else {
            Some(std::mem::take(sessions))
        }
    }
}

pub(super) fn dispatch(db: Arc<Database>, team_id: String, member_id: String, session_id: String) {
    if !runtime().idle.push(&team_id, member_id, session_id) {
        return;
    }
    let id = team_id.clone();
    let started = std::thread::Builder::new()
        .name("cliora-team-dispatch".into())
        .spawn(move || {
            while let Some(sessions) = runtime().idle.next(&id) {
                let mut bound = false;
                let mut updated = false;
                for (member, session) in sessions {
                    if !lookup_bound_session(&session).is_some_and(|(t, m)| t == id && m == member)
                    {
                        continue;
                    }
                    bound = true;
                    updated |=
                        store::refresh_member_idle_if_waiting_approval(&db, &id, &member, &session)
                            .unwrap_or(false);
                }
                if !bound {
                    continue;
                }
                match scheduler::dispatch_ready_or_kickoff(&db, &LiveWakeTransport, &id) {
                    Ok(cycle) => {
                        updated |= !cycle.dispatched_tasks.is_empty()
                            || cycle.lead_kicked_off
                            || cycle.budget_tripped
                            || cycle.mailbox_wakes > 0;
                    }
                    Err(_) => updated = true,
                }
                if updated {
                    emit_team_updated(&id);
                }
            }
        });
    if started.is_err() {
        runtime()
            .idle
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&team_id);
        emit_team_updated(&team_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_events_coalesce_without_losing_an_idle_during_dispatch() {
        let queue = IdleQueue::default();
        assert!(queue.push("a", "first".into(), "s1".into()));
        for _ in 0..1000 {
            assert!(!queue.push("a", "first".into(), "s1".into()));
            assert!(!queue.push("a", "second".into(), "s2".into()));
        }
        assert!(queue.push("b", "third".into(), "s3".into()));
        assert_eq!(queue.next("a").unwrap().len(), 2);
        assert!(!queue.push("a", "first".into(), "s4".into()));
        assert_eq!(queue.next("a").unwrap()["first"], "s4");
        assert!(queue.next("a").is_none());
        assert_eq!(queue.next("b").unwrap().len(), 1);
        assert!(queue.next("b").is_none());
        assert!(queue.push("a", "first".into(), "s5".into()));
    }
}
