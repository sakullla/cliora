//! What the window still has to receive.
//!
//! A Tauri event is a script handed to the web view: nothing waits for the page
//! to run it. A page that is busy, hidden or behind a slow agent would collect
//! every update ever sent, so the pump keeps only a few batches on their way
//! and joins the rest here until the window confirms it took one.
//!
//! A joined event carries only its last seq, so a reader that starts from a
//! snapshot cannot tell which part of it the snapshot already holds. Every
//! snapshot therefore leaves its seq here (`Reads`), and nothing is joined
//! across it.
use super::{coalesce_events, AcpEvent, AcpTimelineItem, AcpToolContent, AcpUpdate, EMIT_BATCH_MAX, EMIT_COALESCE_WINDOW};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// Batches on their way at once: one the page runs, and one behind it.
const MAX_IN_FLIGHT: usize = 2;
/// A page that confirms nothing for this long was reloaded or is stuck. It then
/// gets one batch per this period, so a new page never waits for the old one.
const STALL: Duration = Duration::from_secs(3);
/// A batch closes once its text is this long, so one script stays short.
const BATCH_CHARS: usize = 256 * 1024;
/// Whole tool calls are sent on every change. Their output is paced to this
/// rate; ordinary text never reaches it.
const CHARS_PER_MS: usize = 4 * 1024;
const MAX_PACE: Duration = Duration::from_millis(150);
/// Joining is worth its scan again after this many new events.
const COMPACT_STEP: usize = 512;
/// Snapshots of one session told apart while updates wait. Beyond that nothing
/// up to the older ones is joined, which needs no more than one number.
const MAX_READS: usize = 64;

/// The snapshots of one session that waiting updates may still have to be
/// compared with.
#[derive(Default)]
struct SessionReads {
    /// Their seqs, ascending.
    seqs: Vec<u64>,
    /// Updates up to this seq are joined with nothing at all; 0 for none.
    apart: u64,
    /// The last update that came by since the first of these snapshots.
    passed: u64,
}

/// Where joining has to stop, by session.
#[derive(Default)]
pub(super) struct Reads(HashMap<String, SessionReads>);

impl Reads {
    fn add(&mut self, id: &str, seq: u64) {
        let reads = self.0.entry(id.to_owned()).or_default();
        if let Err(at) = reads.seqs.binary_search(&seq) {
            reads.seqs.insert(at, seq);
        }
        if reads.seqs.len() > MAX_READS {
            reads.apart = reads.apart.max(reads.seqs.remove(0));
        }
    }

    /// Whether some reader holds the update at `earlier` but not the one at `later`.
    pub(super) fn between(&self, id: &str, earlier: u64, later: u64) -> bool {
        self.0.get(id).is_some_and(|reads| {
            earlier <= reads.apart || reads.seqs.iter().any(|seq| (earlier..later).contains(seq))
        })
    }

    fn pass(&mut self, events: &[AcpEvent]) {
        for event in events {
            if let Some(reads) = self.0.get_mut(&event.session_id) {
                reads.passed = event.seq;
            }
        }
    }

    /// Drops every snapshot whose updates have all left: what is joined from
    /// now on lies behind it.
    fn settle(&mut self, waiting: &[AcpEvent]) {
        self.0.retain(|id, reads| {
            let first = waiting.iter().filter(|event| event.session_id == *id).map(|event| event.seq).min();
            let needed = |seq: u64| seq > reads.passed || first.is_some_and(|first| first <= seq);
            reads.seqs.retain(|seq| needed(*seq));
            if !needed(reads.apart) {
                reads.apart = 0;
            }
            !reads.seqs.is_empty() || reads.apart > 0
        });
    }
}

struct Sent {
    batch: u64,
    /// The last seq of each session the batch carried.
    seqs: HashMap<String, u64>,
}

pub(super) struct Outbox {
    waiting: Vec<AcpEvent>,
    compact_at: usize,
    sent: VecDeque<Sent>,
    next_batch: u64,
    last_sent: Instant,
    not_before: Instant,
    received: HashMap<String, u64>,
    reads: Reads,
}

fn weight(event: &AcpEvent) -> usize {
    let call = match &event.update {
        AcpUpdate::Chunk { text, .. } | AcpUpdate::TerminalOutput { text, .. } => return text.len(),
        AcpUpdate::Tool { call } | AcpUpdate::Item { item: AcpTimelineItem::Tool(call) } => call,
        AcpUpdate::Item { item: AcpTimelineItem::Message(message) } => return message.text.len(),
        AcpUpdate::Terminal { terminal } => return terminal.output.len(),
        AcpUpdate::Snapshot { .. } => return BATCH_CHARS,
        _ => return 256,
    };
    let content: usize = call
        .content
        .iter()
        .map(|content| match content {
            AcpToolContent::Text { text, .. } => text.len(),
            AcpToolContent::Diff { old_text, new_text, .. } => old_text.as_ref().map_or(0, String::len) + new_text.len(),
            _ => 64,
        })
        .sum();
    content + call.output.as_ref().map_or(0, |output| output.text.len()) + 256
}

impl Outbox {
    pub(super) fn new(now: Instant) -> Self {
        Self {
            waiting: Vec::new(),
            compact_at: COMPACT_STEP,
            sent: VecDeque::new(),
            next_batch: 1,
            last_sent: now,
            not_before: now,
            received: HashMap::new(),
            reads: Reads::default(),
        }
    }

    /// A snapshot of this session up to `seq` was handed out. Called under the
    /// session's `order()`, so before any later update exists.
    pub(super) fn snapshot_read(&mut self, id: &str, seq: u64) {
        self.reads.add(id, seq);
    }

    /// Joins updates that have not been added yet.
    pub(super) fn join(&self, events: Vec<AcpEvent>) -> Vec<AcpEvent> {
        coalesce_events(events, &self.reads)
    }

    pub(super) fn add(&mut self, events: Vec<AcpEvent>) {
        self.reads.pass(&events);
        self.waiting.extend(events);
        if self.waiting.len() >= self.compact_at {
            self.waiting = coalesce_events(std::mem::take(&mut self.waiting), &self.reads);
            self.compact_at = self.waiting.len() + COMPACT_STEP;
        }
    }

    /// How long until `take` can answer, or none while only a confirmation or a
    /// new event can change that.
    pub(super) fn due_in(&self, now: Instant) -> Option<Duration> {
        if self.waiting.is_empty() {
            return None;
        }
        let at = if self.sent.len() >= MAX_IN_FLIGHT { self.last_sent + STALL } else { self.not_before };
        Some(at.saturating_duration_since(now))
    }

    /// The next batch, when the window may have one.
    pub(super) fn take(&mut self, now: Instant) -> Option<(u64, Vec<AcpEvent>)> {
        if self.due_in(now)? > Duration::ZERO {
            return None;
        }
        if self.sent.len() >= MAX_IN_FLIGHT {
            self.sent.clear();
        }
        let mut waiting = coalesce_events(std::mem::take(&mut self.waiting), &self.reads);
        let mut chars = 0;
        let mut count = 0;
        for event in &waiting {
            let next = weight(event);
            if count == EMIT_BATCH_MAX || (count > 0 && chars + next > BATCH_CHARS) {
                break;
            }
            chars += next;
            count += 1;
        }
        self.waiting = waiting.split_off(count);
        self.reads.settle(&self.waiting);
        self.compact_at = self.waiting.len() + COMPACT_STEP;
        let batch = self.next_batch;
        self.next_batch += 1;
        let mut seqs = HashMap::new();
        for event in &waiting {
            let seq = seqs.entry(event.session_id.clone()).or_insert(event.seq);
            *seq = event.seq.max(*seq);
        }
        self.sent.push_back(Sent { batch, seqs });
        self.last_sent = now;
        let pace = Duration::from_millis((chars / CHARS_PER_MS) as u64);
        self.not_before = now + pace.clamp(EMIT_COALESCE_WINDOW, MAX_PACE);
        Some((batch, waiting))
    }

    /// The window took this batch, and so every earlier one.
    pub(super) fn confirm(&mut self, batch: u64) {
        while self.sent.front().is_some_and(|sent| sent.batch <= batch) {
            let Some(sent) = self.sent.pop_front() else { break };
            for (id, seq) in sent.seqs {
                let last = self.received.entry(id).or_insert(seq);
                *last = seq.max(*last);
            }
        }
    }

    /// The last seq of a session the window confirmed.
    pub(super) fn received(&self, id: &str) -> Option<u64> {
        self.received.get(id).copied()
    }

    pub(super) fn forget(&mut self, id: &str) {
        self.received.remove(id);
        self.reads.0.remove(id);
    }
}

