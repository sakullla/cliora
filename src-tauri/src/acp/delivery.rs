//! What the window still has to receive.
//!
//! A Tauri event is a script handed to the web view: nothing waits for the page
//! to run it. A page that is busy, hidden or behind a slow agent would collect
//! every update ever sent, so the pump keeps only a few batches on their way
//! and joins the rest here until the window confirms it took one.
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
        }
    }

    pub(super) fn add(&mut self, events: Vec<AcpEvent>) {
        self.waiting.extend(events);
        if self.waiting.len() >= self.compact_at {
            self.waiting = coalesce_events(std::mem::take(&mut self.waiting));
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
        let mut waiting = coalesce_events(std::mem::take(&mut self.waiting));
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(session: &str, seq: u64, message: &str, text: &str) -> AcpEvent {
        AcpEvent {
            session_id: session.into(),
            seq,
            update: AcpUpdate::Chunk {
                message_id: message.into(),
                role: "agent",
                text: text.into(),
                truncated: false,
                turn_id: "turn-1".into(),
                subagent: None,
            },
        }
    }

    fn text_of(events: &[AcpEvent]) -> String {
        events
            .iter()
            .map(|event| match &event.update {
                AcpUpdate::Chunk { text, .. } => text.as_str(),
                _ => "",
            })
            .collect()
    }

    #[test]
    fn a_window_that_confirms_nothing_gets_two_batches_and_the_rest_joins() {
        let mut now = Instant::now();
        let mut outbox = Outbox::new(now);
        let mut sent = Vec::new();
        let mut expected = String::new();
        for seq in 1..=20_000 {
            now += Duration::from_micros(100);
            expected.push_str(&format!("{seq};"));
            outbox.add(vec![chunk("one", seq, "reply", &format!("{seq};"))]);
            sent.extend(outbox.take(now));
        }
        assert_eq!(sent.len(), 2);
        assert!(outbox.waiting.len() <= COMPACT_STEP);
        outbox.confirm(2);
        now += MAX_PACE;
        let (batch, last) = outbox.take(now).expect("a confirmed window gets the rest");
        assert_eq!((batch, last.len(), last[0].seq), (3, 1, 20_000));
        sent.push((batch, last));
        assert_eq!(sent.iter().map(|(_, events)| text_of(events)).collect::<String>(), expected);
        assert_eq!(outbox.received("one"), Some(sent[1].1[0].seq));
    }

    #[test]
    fn a_page_that_never_answers_does_not_stop_the_next_one() {
        let start = Instant::now();
        let mut outbox = Outbox::new(start);
        for seq in 1..=2 {
            outbox.add(vec![chunk("one", seq, "reply", "a")]);
            assert!(outbox.take(start + MAX_PACE * seq as u32).is_some());
        }
        outbox.add(vec![chunk("one", 3, "reply", "a")]);
        let last = start + MAX_PACE * 2;
        assert!(outbox.take(last + STALL / 2).is_none());
        assert_eq!(outbox.due_in(last + STALL / 2), Some(STALL / 2));
        assert!(outbox.take(last + STALL).is_some());
    }

    #[test]
    fn long_updates_are_split_in_order_and_paced() {
        let now = Instant::now();
        let mut outbox = Outbox::new(now);
        let long = "x".repeat(BATCH_CHARS / 2 + 1);
        outbox.add((1..=3).map(|seq| chunk("one", seq, &format!("m{seq}"), &long)).collect());
        let (_, first) = outbox.take(now).unwrap();
        assert_eq!(first.iter().map(|event| event.seq).collect::<Vec<_>>(), [1]);
        assert!(outbox.take(now + EMIT_COALESCE_WINDOW).is_none());
        let (_, second) = outbox.take(now + MAX_PACE).unwrap();
        assert_eq!(second.iter().map(|event| event.seq).collect::<Vec<_>>(), [2]);
    }
}
