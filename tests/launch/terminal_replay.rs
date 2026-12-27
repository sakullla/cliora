use super::*;

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[test]
fn replay_buffer_allocation_offsets_and_utf8_escape_boundaries() {
    let mut replay = ReplayBuffer::new(256 * 1024);
    let chunk = vec![b'x'; 64 * 1024];
    for _ in 0..32 {
        replay.push(&chunk);
    }
    assert_eq!(replay.bytes.len(), 256 * 1024);
    assert!(replay.bytes.capacity() <= 256 * 1024);

    let mut offset_buf = ReplayBuffer::new(8);
    assert_eq!(offset_buf.push(b"hello"), 0);
    assert_eq!(offset_buf.push(b" world"), 5);
    assert_eq!(offset_buf.end(), 11);
    let (bytes, end) = offset_buf.snapshot();
    assert_eq!(end, 11);
    assert!(bytes.len() <= 8 && text(&bytes).ends_with("world"));

    let mut esc = ReplayBuffer::new(10);
    esc.push(b"0123456789");
    esc.push(b"\x1b[38;2;10;20;30mX");
    let restored_esc = text(&esc.snapshot().0);
    assert!(!restored_esc.starts_with(';') && !restored_esc.starts_with('2') && !restored_esc.starts_with('m'));
    assert!(restored_esc.ends_with('X'));

    let mut utf8 = ReplayBuffer::new(4);
    utf8.push("ab中文".as_bytes());
    let utf8_bytes = utf8.snapshot().0;
    assert!(std::str::from_utf8(&utf8_bytes).is_ok() && text(&utf8_bytes).ends_with('文'));

    let input = "before\x1b[?1049h\x1b[?2004h中文\x1b]0;title\x07\x1b[38;2;10;20;30mred\x1b[?1049lafter".repeat(8);
    for limit in [0, 7, 128] {
        for chunk_size in [3, 17, input.len()] {
            let mut r = ReplayBuffer::new(limit);
            let mut reference = ReplayBuffer::new(limit);
            for c in input.as_bytes().chunks(chunk_size) {
                r.push(c);
                reference.bytes.extend(c);
                reference.end += c.len() as u64;
                if reference.bytes.len() > limit {
                    let dropped: Vec<u8> = reference.bytes.drain(..reference.bytes.len() - limit).collect();
                    reference.front.feed(&dropped);
                    reference.trim_boundary();
                }
                assert_eq!(r.snapshot(), reference.snapshot());
                assert!(r.bytes.capacity() <= limit);
            }
        }
    }
}

#[test]
fn replay_buffer_restores_and_resets_terminal_modes() {
    let mut replay = ReplayBuffer::new(64);
    replay.push(b"\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?25l");
    for frame in 0..40 {
        replay.push(format!("\x1b[H\x1b[2Kframe {frame}").as_bytes());
    }
    let restored = text(&replay.snapshot().0);
    assert!(restored.starts_with("\x1b[?1049h") && restored.ends_with("frame 39"));
    for mode in ["\x1b[?7l", "\x1b[?1000h", "\x1b[?1003h", "\x1b[?1006h", "\x1b[?2004h", "\x1b[?25l"] {
        assert!(restored.contains(mode), "missing {mode:?}");
    }

    let mut cleared = ReplayBuffer::new(16);
    cleared.push(b"\x1b[?1049h\x1b[?1000;1006h\x1b[?1000;1006l\x1b[?1049lplain shell output that is long enough to trim");
    assert!(!text(&cleared.snapshot().0).contains("\x1b[?"));

    let mut tracker = ModeTracker::default();
    tracker.feed(b"\x1b[?10");
    tracker.feed(b"49");
    assert!(!tracker.alternate_screen());
    tracker.feed(b"h");
    assert!(tracker.alternate_screen());
    tracker.feed(b"\x1bc");
    assert!(!tracker.alternate_screen());
    assert_eq!(tracker.mode(2004), Some(false));

    let mut osc = ModeTracker::default();
    osc.feed(b"\x1b]0;title \x1b[?1049h\x07\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\");
    assert!(!osc.alternate_screen() && osc.at_boundary());
}
