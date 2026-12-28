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

fn terminal(cols: u16, rows: u16) -> vt100::Parser {
    let (rows, cols) = grid(cols, rows);
    vt100::Parser::new(rows, cols, 0)
}

/// What a terminal of this grid shows after a replay.
fn shown(replay: &ReplayBuffer, cols: u16, rows: u16) -> Vec<String> {
    let mut screen = terminal(cols, rows);
    screen.process(&replay.snapshot().0);
    screen.screen().rows(0, cols).map(|row| row.trim_end().to_owned()).collect()
}

#[test]
fn a_replay_shows_the_lines_whose_output_was_dropped() {
    // Drawn once, then only the state on the last line is painted again, for hours.
    for alternate in [false, true] {
        for chunk_size in [5, 4096] {
            let mut output = String::new();
            if alternate {
                output.push_str("\x1b[?1049h");
            }
            output.push_str("\x1b[H\x1b[2J标题 \x1b[31mred\x1b[0m\r\nsecond line\r\n\r\n");
            for frame in 0..200 {
                output.push_str(&format!("\x1b[5;1H\x1b[2K运行中 {frame}"));
            }
            let mut replay = ReplayBuffer::with_grid(256, 40, 6);
            let mut live = terminal(40, 6);
            for chunk in output.as_bytes().chunks(chunk_size) {
                replay.push(chunk);
                live.process(chunk);
            }
            assert_eq!(shown(&replay, 40, 6), ["标题 red", "second line", "", "", "运行中 199", ""]);
            let mut restored = terminal(40, 6);
            restored.process(&replay.snapshot().0);
            assert_eq!(restored.screen().contents_formatted(), live.screen().contents_formatted());
            assert_eq!(restored.screen().alternate_screen(), alternate);
        }
    }
}

#[test]
fn dropped_output_is_drawn_at_the_grid_it_was_written_for() {
    let mut replay = ReplayBuffer::with_grid(64, 10, 4);
    replay.push(b"0123456789wrapped");
    replay.resize(20, 4);
    replay.resize(30, 4);
    replay.push(b"\x1b[3;1Hthis line needs thirty cells");
    for frame in 0..50 {
        replay.push(format!("\x1b[4;1Hframe {frame}").as_bytes());
    }
    assert_eq!(shown(&replay, 30, 4), ["0123456789", "wrapped", "this line needs thirty cells", "frame 49"]);
    // Resizing without output keeps one entry.
    let screen = replay.screen.as_ref().unwrap();
    assert!(screen.resizes.len() <= 1);

    // A terminal without modes or dropped output replays its bytes as they are.
    let mut fresh = ReplayBuffer::with_grid(64, 10, 4);
    fresh.push(b"hello");
    assert_eq!(fresh.snapshot(), (b"hello".to_vec(), 5));
}

#[test]
fn arbitrary_output_and_grids_never_break_the_buffer() {
    let mut seed = 0x9e37_79b9_u32;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };
    let mut replay = ReplayBuffer::with_grid(512, 80, 24);
    for round in 0..4000 {
        let chunk: Vec<u8> = (0..next() % 40)
            .flat_map(|_| match next() % 5 {
                0 => format!("\x1b[{};{}{}", next() % 600, next() % 600, char::from(0x40 + (next() % 0x3f) as u8)).into_bytes(),
                1 => "中😀e\u{301}".as_bytes().to_vec(),
                2 => vec![0x1b, (next() % 256) as u8],
                _ => vec![(next() % 256) as u8],
            })
            .collect();
        replay.push(&chunk);
        if round % 7 == 0 {
            replay.resize((next() % 501) as u16, (next() % 501) as u16);
        }
        if round % 50 == 0 {
            replay.snapshot();
        }
    }
    replay.push(b"\x1bc\x1b[2Jstill here");
    assert!(text(&replay.snapshot().0).ends_with("still here"));
}

/// Every line a terminal holds after a replay, scrollback included.
fn all_lines(bytes: &[u8], cols: u16, rows: u16) -> Vec<String> {
    let (rows, cols) = grid(cols, rows);
    let mut screen = vt100::Parser::new(rows, cols, 20_000);
    screen.process(bytes);
    let mut out = String::new();
    screen
        .screen()
        .write_contents_formatted_basic(&mut out, vt100::capture::BasicFormattedCaptureRange::Full(&mut Default::default()))
        .unwrap();
    let plain: String = vt100::capture::basic_formatted_to_plain(&out).collect();
    plain.lines().map(|line| line.trim_end().to_owned()).collect()
}

#[test]
fn lines_that_scrolled_away_survive_a_repainted_status() {
    let mut output = String::new();
    for line in 0..300 {
        output.push_str(&format!("\r\x1b[2K\x1b[3{}m第 {line} 行\x1b[0m {}\r\n", line % 8, "x".repeat(line % 60)));
        for frame in 0..20 {
            output.push_str(&format!("\r\x1b[2Kworking {frame}"));
        }
    }
    let (rows, cols) = grid(40, 8);
    for chunk_size in [7, 4096] {
        let mut replay = ReplayBuffer::with_grid(512, 40, 8);
        let mut live = vt100::Parser::new(rows, cols, 20_000);
        for chunk in output.as_bytes().chunks(chunk_size) {
            replay.push(chunk);
            live.process(chunk);
        }
        assert_eq!(all_lines(&replay.snapshot().0, 40, 8), all_lines(output.as_bytes(), 40, 8));
        let mut restored = terminal(40, 8);
        restored.process(&replay.snapshot().0);
        assert_eq!(restored.screen().contents_formatted(), live.screen().contents_formatted());
        // Without the history the screen is the same.
        let short = replay.snapshot_without_history().0;
        assert!(short.len() < 2048);
        let mut screen = terminal(40, 8);
        screen.process(&short);
        assert_eq!(screen.screen().contents_formatted(), live.screen().contents_formatted());
    }
}

#[test]
fn kept_lines_are_bounded_and_follow_a_cleared_scrollback() {
    let mut replay = ReplayBuffer::with_grid(64, 40, 4);
    for line in 0..HISTORY_ROWS + 500 {
        replay.push(format!("line {line}\r\n").as_bytes());
    }
    let kept = replay.screen.as_ref().unwrap().parser.callbacks();
    assert_eq!(kept.rows.len(), HISTORY_ROWS);
    assert_eq!(kept.bytes, kept.rows.iter().map(String::len).sum::<usize>());
    let mut wide = ReplayBuffer::with_grid(64, 500, 4);
    for _ in 0..HISTORY_ROWS {
        wide.push(&[b'w'; 500]);
    }
    assert!(wide.screen.as_ref().unwrap().parser.callbacks().bytes <= HISTORY_BYTES);

    // A full-screen tool neither adds lines nor clears those of the shell under it.
    let filler = "\x1b[Hframe".repeat(20);
    replay.push(b"\x1b[?1049h\x1b[3Jone\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
    replay.push(filler.as_bytes());
    let lines = replay.screen.as_ref().unwrap().parser.callbacks().rows.len();
    assert_eq!(lines, HISTORY_ROWS);
    assert!(text(&replay.snapshot().0).contains("line 5400\r\n"));

    // The clear arrives in two pieces.
    for clear in ["\x1b[2J\x1b[H\x1b[3J", "\x1bc"] {
        let mut replay = ReplayBuffer::with_grid(64, 40, 4);
        replay.push("old\r\n".repeat(200).as_bytes());
        let (head, tail) = clear.split_at(clear.len() - 1);
        replay.push(head.as_bytes());
        replay.push(tail.as_bytes());
        replay.push("new\r\n".repeat(50).as_bytes());
        let lines = all_lines(&replay.snapshot().0, 40, 4);
        assert!(!lines.iter().any(|line| line == "old"), "{clear:?}");
        assert_eq!(lines.iter().filter(|line| *line == "new").count(), 50);
    }

    // A taller screen gets no blank lines in place of the kept ones.
    let mut grown = ReplayBuffer::with_grid(32, 40, 4);
    grown.push("row\r\n".repeat(60).as_bytes());
    grown.resize(40, 12);
    grown.push("row\r\n".repeat(60).as_bytes());
    assert_eq!(all_lines(&grown.snapshot().0, 40, 12).iter().filter(|line| *line == "row").count(), 120);
}
