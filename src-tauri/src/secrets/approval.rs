//! Desktop decisions for one batch of secret references. The window receives
//! only aliases, source and available choices.
use serde::Serialize;
use std::collections::HashMap;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A person may need a moment to read the risk notice; the request still expires
/// so an abandoned prompt cannot authorize a later read.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);

/// What the confirmation host displays. No field can carry a value.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub approval_id: String,
    pub alias: String,
    pub aliases: Vec<String>,
    pub session_available: bool,
    /// Human-readable origin of the request, e.g. the CLI label and its scope.
    pub source: String,
    pub expires_in_seconds: u64,
}

/// The application confirmation host. `ask` returns once the request is on its
/// way; the answer arrives through `answer`.
pub trait Host: Send + Sync {
    fn ask(&self, prompt: &Prompt) -> Result<(), String>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Accepted,
    Session,
    Declined,
    Expired,
    /// No confirmation host could show the request (window gone, event failure).
    Unavailable,
}

/// Read-only metadata about a pending desktop Prompt Secrets approval (R10, ADR-5).
///
/// Structurally omits `approval_id`, `secret_id`, and any secret value so remote
/// observers can display a read-only "Return to desktop to approve secret" card
/// without any capability to approve or read the secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadonlyPendingNotice {
    pub aliases: Vec<String>,
    pub source: String,
    pub expires_at: u64,
}

/// Non-blocking observation event emitted when a desktop secret approval opens or clears.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReadonlyObservation {
    Opened(ReadonlyPendingNotice),
    Cleared { remaining: u32 },
}

type ReadonlyObserver = Arc<dyn Fn(ReadonlyObservation) + Send + Sync>;

fn observer_slot() -> &'static Mutex<Option<ReadonlyObserver>> {
    static OBSERVER: OnceLock<Mutex<Option<ReadonlyObserver>>> = OnceLock::new();
    OBSERVER.get_or_init(|| Mutex::new(None))
}

/// Register a process-wide read-only observer for pending Prompt Secrets approvals.
/// Invoked strictly outside the pending entries lock.
pub fn set_readonly_observer(observer: Option<ReadonlyObserver>) {
    if let Ok(mut slot) = observer_slot().lock() {
        *slot = observer;
    }
}

fn notify_readonly_observer(event: ReadonlyObservation) {
    let observer = observer_slot()
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(observer) = observer {
        observer(event);
    }
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

struct Entry {
    sender: Sender<Verdict>,
    session_available: bool,
    aliases: Vec<String>,
    source: String,
    expires_at: u64,
}

/// Pending reads. The registry is process-wide so the answer command can reach
/// the request a helper started on another thread.
#[derive(Default)]
pub struct Pending {
    entries: Mutex<HashMap<String, Entry>>,
}

fn pending() -> &'static Pending {
    static PENDING: OnceLock<Pending> = OnceLock::new();
    PENDING.get_or_init(Pending::default)
}

impl Pending {
    /// The id is the only handle the window receives. Because the broker creates
    /// it for one installation and a named batch, settling it can only answer that
    /// request: a different installation has no id to answer with.
    fn open(
        &self,
        session_available: bool,
        aliases: Vec<String>,
        source: String,
        expires_at: u64,
    ) -> Result<(String, Receiver<Verdict>, ReadonlyPendingNotice), String> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = channel();
        let notice = ReadonlyPendingNotice {
            aliases: aliases.clone(),
            source: source.clone(),
            expires_at,
        };
        {
            let mut entries = self.entries.lock().map_err(|_| "确认请求暂时不可用".to_string())?;
            entries.insert(
                id.clone(),
                Entry {
                    sender,
                    session_available,
                    aliases,
                    source,
                    expires_at,
                },
            );
        }
        Ok((id, receiver, notice))
    }

    fn remove(&self, approval_id: &str) -> Option<u32> {
        let mut entries = self.entries.lock().ok()?;
        let removed = entries.remove(approval_id).is_some();
        removed.then_some(u32::try_from(entries.len()).unwrap_or(u32::MAX))
    }

    fn settle(&self, approval_id: &str, accepted: bool, remember: bool) -> Result<u32, String> {
        let (entry, remaining) = {
            let mut entries = self.entries.lock().map_err(|_| "确认请求暂时不可用".to_string())?;
            let entry = entries
                .remove(approval_id)
                .ok_or_else(|| "确认请求已结束或已过期".to_string())?;
            let remaining = u32::try_from(entries.len()).unwrap_or(u32::MAX);
            (entry, remaining)
        };
        entry
            .sender
            .send(match (accepted, remember, entry.session_available) {
                (true, true, true) => Verdict::Session,
                (true, false, _) => Verdict::Accepted,
                _ => Verdict::Declined,
            })
            .map_err(|_| "确认请求已过期".to_string())?;
        Ok(remaining)
    }

    fn list_readonly(&self) -> Vec<ReadonlyPendingNotice> {
        let Ok(entries) = self.entries.lock() else {
            return Vec::new();
        };
        let mut notices: Vec<ReadonlyPendingNotice> = entries
            .values()
            .map(|entry| ReadonlyPendingNotice {
                aliases: entry.aliases.clone(),
                source: entry.source.clone(),
                expires_at: entry.expires_at,
            })
            .collect();
        notices.sort_by(|a, b| {
            a.expires_at
                .cmp(&b.expires_at)
                .then_with(|| a.source.cmp(&b.source))
                .then_with(|| a.aliases.cmp(&b.aliases))
        });
        notices
    }
}

/// List read-only metadata for all currently pending desktop Prompt Secrets approvals.
/// Never returns `approval_id`, `secret_id`, or any secret values (R10, ADR-5).
pub fn list_pending_readonly() -> Vec<ReadonlyPendingNotice> {
    pending().list_readonly()
}

/// Answers a pending read. A second answer for the same id finds nothing, so a
/// repeated click or a replayed answer authorizes nothing.
pub fn answer(approval_id: &str, accepted: bool) -> Result<(), String> {
    answer_scoped(approval_id, accepted, false)
}

pub fn answer_scoped(approval_id: &str, accepted: bool, remember: bool) -> Result<(), String> {
    if uuid::Uuid::parse_str(approval_id).is_err() {
        return Err("确认请求标识无效".into());
    }
    let remaining = pending().settle(approval_id, accepted, remember)?;
    notify_readonly_observer(ReadonlyObservation::Cleared { remaining });
    Ok(())
}

/// Asks the host and waits for the answer. The returned verdict is the only
/// thing the caller may act on.
pub fn request(host: &dyn Host, alias: &str, source: &str) -> Verdict {
    request_with_timeout(host, alias, source, APPROVAL_TIMEOUT)
}

pub fn request_with_timeout(host: &dyn Host, alias: &str, source: &str, timeout: Duration) -> Verdict {
    request_batch(host, vec![alias.to_owned()], source, false, timeout)
}

pub(super) fn request_batch(host: &dyn Host, aliases: Vec<String>, source: &str, session_available: bool, timeout: Duration) -> Verdict {
    let expires_at = unix_now_secs().saturating_add(timeout.as_secs());
    let Ok((approval_id, receiver, notice)) = pending().open(
        session_available,
        aliases.clone(),
        source.to_owned(),
        expires_at,
    ) else {
        return Verdict::Unavailable;
    };
    let prompt = Prompt {
        approval_id: approval_id.clone(),
        alias: aliases.first().cloned().unwrap_or_default(),
        aliases,
        session_available,
        source: source.to_owned(),
        expires_in_seconds: timeout.as_secs(),
    };
    if host.ask(&prompt).is_err() {
        if let Some(remaining) = pending().remove(&approval_id) {
            notify_readonly_observer(ReadonlyObservation::Cleared { remaining });
        }
        return Verdict::Unavailable;
    }
    notify_readonly_observer(ReadonlyObservation::Opened(notice));
    match receiver.recv_timeout(timeout) {
        Ok(verdict) => verdict,
        Err(RecvTimeoutError::Timeout) => {
            if let Some(remaining) = pending().remove(&approval_id) {
                notify_readonly_observer(ReadonlyObservation::Cleared { remaining });
            }
            Verdict::Expired
        }
        Err(RecvTimeoutError::Disconnected) => {
            if let Some(remaining) = pending().remove(&approval_id) {
                notify_readonly_observer(ReadonlyObservation::Cleared { remaining });
            }
            Verdict::Unavailable
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct CaptureHost(Sender<String>);
    impl Host for CaptureHost {
        fn ask(&self, prompt: &Prompt) -> Result<(), String> {
            let _ = self.0.send(prompt.approval_id.clone());
            Ok(())
        }
    }

    #[test]
    fn readonly_pending_metadata_exposes_aliases_and_omits_approval_id() {
        let (tx, rx) = channel();
        let observed = Arc::new(Mutex::new(Vec::<ReadonlyObservation>::new()));
        let observed_cb = Arc::clone(&observed);
        set_readonly_observer(Some(Arc::new(move |event| {
            observed_cb.lock().unwrap().push(event);
        })));

        let handle = std::thread::spawn(move || {
            let host = CaptureHost(tx);
            request_batch(
                &host,
                vec!["prod-api-key".into(), "db-password".into()],
                "Claude Code · Local",
                false,
                Duration::from_secs(10),
            )
        });

        let approval_id = rx.recv_timeout(Duration::from_secs(2)).expect("prompt received");
        let notices = list_pending_readonly();
        let matching = notices
            .iter()
            .find(|notice| notice.source == "Claude Code · Local")
            .expect("readonly notice present");
        assert_eq!(matching.aliases, vec!["prod-api-key", "db-password"]);
        assert!(matching.expires_at > 0);

        // Serialized JSON must never contain approval_id or its UUID value.
        let json = serde_json::to_string(matching).unwrap();
        assert!(!json.contains("approvalId"));
        assert!(!json.contains("approval_id"));
        assert!(!json.contains(&approval_id));

        answer(&approval_id, false).unwrap();
        assert_eq!(handle.join().unwrap(), Verdict::Declined);

        let events = observed.lock().unwrap().clone();
        assert!(events.iter().any(|e| matches!(e, ReadonlyObservation::Opened(n) if n.source == "Claude Code · Local")));
        assert!(events.iter().any(|e| matches!(e, ReadonlyObservation::Cleared { .. })));
        set_readonly_observer(None);
    }
}
