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

    fn output(session: &str, seq: u64, terminal: &str, text: &str) -> AcpEvent {
        AcpEvent {
            session_id: session.into(),
            seq,
            update: AcpUpdate::TerminalOutput {
                terminal_id: terminal.into(),
                text: text.into(),
                dropped: 0,
                truncated: false,
                exit_status: None,
                released: false,
            },
        }
    }

    /// What a reader that starts from the snapshot at `held` appends to it.
    fn past(events: &[AcpEvent], held: u64) -> String {
        events
            .iter()
            .filter(|event| event.seq > held)
            .map(|event| match &event.update {
                AcpUpdate::Chunk { text, .. } | AcpUpdate::TerminalOutput { text, .. } => text.as_str(),
                _ => "",
            })
            .collect()
    }

    #[test]
    fn text_after_a_snapshot_never_joins_text_that_is_already_in_it() {
        type Make = fn(&str, u64, &str, &str) -> AcpEvent;
        for make in [chunk as Make, output as Make] {
            let mut now = Instant::now();
            let mut outbox = Outbox::new(now);
            for seq in 1..=2 {
                outbox.add(vec![make("one", seq, "id", "x")]);
                now += MAX_PACE;
                assert!(outbox.take(now).is_some());
            }
            // Nothing is confirmed. A page reloads while 3 to 6 wait, and reads the snapshot at 6.
            outbox.add((3..=6).map(|seq| make("one", seq, "id", &format!("{seq};"))).collect());
            outbox.snapshot_read("one", 6);
            // The pump's own joining knows the snapshot as well as the waiting list does.
            let joined = outbox.join((5..=8).map(|seq| make("one", seq, "id", &format!("{seq};"))).collect());
            assert_eq!(past(&joined, 6), "7;8;");
            outbox.add((7..=8).map(|seq| make("one", seq, "id", &format!("{seq};"))).collect());
            // Another conversation is joined as before.
            outbox.add((1..=4).map(|seq| make("two", seq, "id", "y")).collect());
            let (_, events) = outbox.take(now + STALL).unwrap();
            assert_eq!(past(&events, 6), "7;8;");
            assert_eq!(events.iter().map(|event| (event.session_id.as_str(), event.seq)).collect::<Vec<_>>(), [("one", 6), ("one", 8), ("two", 4)]);
            assert!(outbox.reads.0.is_empty(), "a snapshot is forgotten once its updates have left");
        }
    }

    #[test]
    fn many_snapshots_stay_bounded_and_a_closed_session_leaves_none() {
        let now = Instant::now();
        let mut outbox = Outbox::new(now);
        let total = MAX_READS as u64 * 3;
        for seq in 1..=total {
            outbox.add(vec![chunk("one", seq, "id", &format!("{seq};"))]);
            outbox.snapshot_read("one", seq);
            outbox.snapshot_read("one", seq);
        }
        assert_eq!(outbox.reads.0["one"].seqs.len(), MAX_READS);
        outbox.add(((total + 1)..=(total + 9)).map(|seq| chunk("one", seq, "id", &format!("{seq};"))).collect());
        let (_, events) = outbox.take(now).unwrap();
        for held in 1..=total {
            let expected: String = (held + 1..=total + 9).map(|seq| format!("{seq};")).collect();
            assert_eq!(past(&events, held), expected, "from {held}");
        }
        assert_eq!(events.len() as u64, total + 1, "what no snapshot separates is still joined");
        assert!(outbox.reads.0.is_empty());
        outbox.snapshot_read("one", total + 9);
        outbox.forget("one");
        assert!(outbox.reads.0.is_empty());
    }

    /// xorshift: the same run on every machine.
    struct Dice(u64);
    impl Dice {
        fn roll(&mut self, sides: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % sides
        }
    }

    /// The conversation as the host holds it: messages and terminals in the order they began.
    #[derive(Clone, Default, PartialEq, Debug)]
    struct Held {
        seq: u64,
        messages: Vec<(String, String)>,
        terminals: Vec<(String, String)>,
    }
    impl Held {
        fn apply(&mut self, event: &AcpEvent) {
            if event.seq <= self.seq {
                return;
            }
            self.seq = event.seq;
            let (list, id, text) = match &event.update {
                AcpUpdate::Chunk { message_id, text, .. } => (&mut self.messages, message_id, text),
                AcpUpdate::TerminalOutput { terminal_id, text, .. } => (&mut self.terminals, terminal_id, text),
                _ => return,
            };
            match list.iter_mut().find(|(held, _)| held == id) {
                Some((_, held)) => held.push_str(text),
                None => list.push((id.clone(), text.clone())),
            }
        }
        fn json(&self) -> serde_json::Value {
            serde_json::json!({ "seq": self.seq, "messages": self.messages, "terminals": self.terminals })
        }
    }

    /// One reader: a page, or a phone. It hears events from the moment it opens, asks for a
    /// snapshot, and gets the answer some time later.
    #[derive(Default)]
    struct Reader {
        early: Vec<AcpEvent>,
        answer: Option<Held>,
        held: Option<Held>,
        log: Vec<serde_json::Value>,
    }
    impl Reader {
        fn hear(&mut self, events: &[AcpEvent]) {
            for event in events {
                self.log.push(serde_json::json!({ "event": event }));
                match &mut self.held {
                    Some(held) => held.apply(event),
                    None => self.early.push(event.clone()),
                }
            }
        }
        fn read(&mut self) {
            if let Some(mut held) = self.answer.take() {
                self.log.push(serde_json::json!({ "read": held.json() }));
                for event in self.early.drain(..) {
                    held.apply(&event);
                }
                self.held = Some(held);
            }
        }
    }

    /// Random output, pump turns, lost confirmations, reloads and late answers. Returns every
    /// reader that got its snapshot, and what the host holds in the end.
    fn interleave(seed: u64, steps: usize) -> (Held, Vec<Reader>) {
        let mut dice = Dice(seed);
        let mut now = Instant::now();
        let mut outbox = Outbox::new(now);
        let mut host = Held { seq: 0, messages: vec![], terminals: vec![("t1".into(), String::new()), ("t2".into(), String::new())] };
        let mut queue: Vec<AcpEvent> = Vec::new();
        // Readers 0.. are pages, of which only the last is open; phones hear the pump itself.
        let (mut pages, mut phones) = (vec![Reader::default()], vec![Reader::default()]);
        let mut on_their_way: VecDeque<(u64, Vec<AcpEvent>)> = VecDeque::new();
        for step in 0..steps + 200 {
            let settling = step >= steps;
            now += Duration::from_millis(dice.roll(60) + if settling { STALL.as_millis() as u64 } else { 0 });
            match dice.roll(16) {
                0..=6 if !settling => {
                    let seq = host.seq + 1;
                    let target = dice.roll(4);
                    let text = format!("{seq};");
                    let event = if target < 3 { chunk("one", seq, &format!("m{}", seq / 40), &text) } else { output("one", seq, &format!("t{}", dice.roll(2) + 1), &text) };
                    host.apply(&event);
                    queue.push(event);
                }
                7..=8 => {
                    let raw = std::mem::take(&mut queue);
                    let events = outbox.join(raw);
                    for phone in &mut phones {
                        phone.hear(&events);
                    }
                    outbox.add(events);
                }
                9..=10 => on_their_way.extend(outbox.take(now)),
                11..=12 => {
                    if let Some((batch, events)) = on_their_way.pop_front() {
                        pages.last_mut().unwrap().hear(&events);
                        if settling || dice.roll(4) > 0 {
                            outbox.confirm(batch);
                        }
                    }
                }
                13 if !settling && dice.roll(3) == 0 => {
                    // A reload: what was on its way is lost with the old page.
                    on_their_way.clear();
                    pages.push(Reader::default());
                    phones.push(Reader::default());
                }
                13..=14 => {
                    for reader in [pages.last_mut().unwrap(), phones.last_mut().unwrap()] {
                        if reader.answer.is_none() && reader.held.is_none() {
                            reader.answer = Some(host.clone());
                            outbox.snapshot_read("one", host.seq);
                        }
                    }
                }
                _ => {
                    pages.last_mut().unwrap().read();
                    phones.last_mut().unwrap().read();
                }
            }
        }
        assert!(queue.is_empty() && outbox.waiting.is_empty() && on_their_way.is_empty() && outbox.reads.0.len() <= 1);
        let mut readers = vec![pages.pop().unwrap()];
        readers.extend(phones.into_iter().filter(|phone| phone.held.is_some()));
        (host, readers)
    }

    #[test]
    fn every_reader_ends_with_the_text_the_host_holds_whatever_the_order() {
        for seed in 1..=2_000 {
            let (host, readers) = interleave(seed * 7_919, 160);
            assert!(!readers.is_empty());
            for reader in readers {
                assert_eq!(reader.held.as_ref(), Some(&host), "seed {seed}");
            }
        }
    }

    /// The same runs, for the stores of the window and of the phone app: see
    /// `tests/native/acp-delivery.test.mjs`. `CLIORA_WRITE_FIXTURES=1` writes them again.
    #[test]
    fn the_shared_delivery_fixture_is_what_this_outbox_sends() {
        let cases: Vec<_> = (1..=6)
            .map(|seed| {
                let (host, readers) = interleave(seed * 104_729, 110);
                serde_json::json!({ "host": host.json(), "readers": readers.iter().map(|reader| &reader.log).collect::<Vec<_>>() })
            })
            .collect();
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/acp/delivery-interleavings.json");
        if std::env::var_os("CLIORA_WRITE_FIXTURES").is_some() {
            std::fs::write(path, serde_json::to_string(&cases).unwrap() + "\n").unwrap();
        }
        let stored: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(stored == cases, "run this test with CLIORA_WRITE_FIXTURES=1 after a change of the delivery");
    }
}
