//! Bounded terminal replay for workbench sessions.
//!
//! A view that mounts after a session started (first visit to the workbench, a
//! WebView reload, a host switch) rebuilds its screen from this buffer. Keeping
//! only the newest bytes is not enough: the bytes that fall off the front can
//! carry terminal modes the remaining stream depends on. A full-screen CLI such
//! as Pi enters the alternate screen once (`CSI ? 1049 h`) and then repaints it
//! for hours. Replaying the tail without that switch paints every frame into the
//! normal buffer, where each repaint scrolls into history and the scrollback
//! turns into overlapping fragments. The buffer therefore tracks the modes that
//! were active where the retained bytes start and restores them first.
//!
//! The modes are not the whole picture either. A CLI that repaints only the lines
//! that changed leaves the others to bytes long gone, and a replay would show them
//! blank. A buffer that knows its grid therefore draws the dropped bytes on a
//! screen of its own and restores that screen before the retained output. Repainting
//! also uses up the retained bytes without adding a line, so the lines that scrolled
//! off that screen are kept as text, apart from the bytes.
//!
//! Each chunk also gets a stream offset. A view can then drop the part of a live
//! event that the replay already contained instead of guessing from byte prefixes.

use std::collections::VecDeque;
use std::num::NonZeroU16;

/// DEC private modes that change how later output is interpreted or how input is
/// encoded. Each entry is `(mode, default_enabled)`.
const TRACKED_MODES: &[(u16, bool)] = &[
    (1, false),    // application cursor keys
    (7, true),     // autowrap
    (25, true),    // cursor visible
    (1000, false), // mouse: button reports
    (1002, false), // mouse: button motion
    (1003, false), // mouse: any motion
    (1004, false), // focus reports
    (1005, false), // mouse: UTF-8 coordinates
    (1006, false), // mouse: SGR coordinates
    (1015, false), // mouse: urxvt coordinates
    (2004, false), // bracketed paste
];

/// Alternate-screen variants. Only one screen is active; the latest switch wins.
const ALT_SCREEN_MODES: &[u16] = &[47, 1047, 1049];

/// Bytes a single escape string may take before the parser gives up on it while
/// looking for a clean replay start. Inline images can be large; this only bounds
/// how far the start moves, never what the buffer keeps.
const MAX_BOUNDARY_SKIP: usize = 256 * 1024;

/// Bounds of the lines kept from output that is gone, for one session.
const HISTORY_ROWS: usize = 5000;
const HISTORY_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ParseState {
    Ground,
    Escape,
    /// `ESC` followed by intermediates such as `(` or `#`; one final byte ends it.
    EscapeIntermediate,
    Csi,
    /// OSC, DCS, SOS, PM and APC strings end with BEL or `ESC \`.
    String,
    StringEscape,
}

/// Incremental VT parser that only records mode switches.
#[derive(Clone, Debug)]
pub struct ModeTracker {
    state: ParseState,
    params: Vec<u8>,
    private: bool,
    modes: Vec<(u16, bool)>,
    alt_screen: Option<u16>,
}

impl Default for ModeTracker {
    fn default() -> Self {
        Self {
            state: ParseState::Ground,
            params: Vec::new(),
            private: false,
            modes: TRACKED_MODES.to_vec(),
            alt_screen: None,
        }
    }
}

impl ModeTracker {
    pub fn feed(&mut self, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            if self.at_boundary() {
                // Ordinary text cannot change a replay mode.
                let Some(start) = memchr::memchr2(0x1b, 0x9b, bytes) else { break };
                bytes = &bytes[start..];
            }
            self.step(bytes[0]);
            bytes = &bytes[1..];
        }
    }

    /// True between sequences, where a replay can start without a partial escape.
    pub fn at_boundary(&self) -> bool {
        self.state == ParseState::Ground
    }

    pub fn mode(&self, mode: u16) -> Option<bool> {
        if ALT_SCREEN_MODES.contains(&mode) {
            return Some(self.alt_screen == Some(mode));
        }
        self.modes.iter().find(|(id, _)| *id == mode).map(|(_, enabled)| *enabled)
    }

    pub fn alternate_screen(&self) -> bool {
        self.alt_screen.is_some()
    }

    /// Sequences that bring a fresh terminal to the recorded modes. `history` belongs to
    /// the normal screen; `screen` is drawn on the screen it belongs to. Both come before
    /// autowrap can be off.
    pub fn prelude(&self, history: Vec<u8>, screen: &[u8]) -> Vec<u8> {
        let mut out = history;
        if let Some(mode) = self.alt_screen {
            out.extend(format!("\u{1b}[?{mode}h").into_bytes());
        }
        out.extend_from_slice(screen);
        for ((mode, enabled), (_, default)) in self.modes.iter().zip(TRACKED_MODES) {
            if enabled != default {
                out.extend(format!("\u{1b}[?{mode}{}", if *enabled { 'h' } else { 'l' }).into_bytes());
            }
        }
        out
    }

    fn reset(&mut self) {
        self.modes = TRACKED_MODES.to_vec();
        self.alt_screen = None;
    }

    fn step(&mut self, byte: u8) {
        match self.state {
            ParseState::Ground => {
                if byte == 0x1b {
                    self.state = ParseState::Escape;
                } else if byte == 0x9b {
                    self.begin_csi();
                }
            }
            ParseState::Escape => match byte {
                b'[' => self.begin_csi(),
                b']' | b'P' | b'X' | b'^' | b'_' => self.state = ParseState::String,
                b'c' => {
                    self.reset();
                    self.state = ParseState::Ground;
                }
                0x20..=0x2f => self.state = ParseState::EscapeIntermediate,
                0x1b => self.state = ParseState::Escape,
                _ => self.state = ParseState::Ground,
            },
            ParseState::EscapeIntermediate => {
                if !(0x20..=0x2f).contains(&byte) {
                    self.state = ParseState::Ground;
                }
            }
            ParseState::Csi => match byte {
                b'?' if self.params.is_empty() => self.private = true,
                b'0'..=b'9' | b';' | b':' => {
                    if self.params.len() < 64 {
                        self.params.push(byte);
                    }
                }
                0x1b => self.state = ParseState::Escape,
                0x40..=0x7e => {
                    if self.private && (byte == b'h' || byte == b'l') {
                        self.apply_private(byte == b'h');
                    }
                    self.state = ParseState::Ground;
                }
                // Intermediates and other parameter bytes do not end the sequence.
                _ => {}
            },
            ParseState::String => match byte {
                0x07 => self.state = ParseState::Ground,
                0x1b => self.state = ParseState::StringEscape,
                _ => {}
            },
            ParseState::StringEscape => {
                self.state = if byte == b'\\' { ParseState::Ground } else { ParseState::String };
            }
        }
    }

    fn begin_csi(&mut self) {
        self.state = ParseState::Csi;
        self.params.clear();
        self.private = false;
    }

    fn apply_private(&mut self, enabled: bool) {
        for part in self.params.split(|byte| *byte == b';' || *byte == b':') {
            let Some(mode) = std::str::from_utf8(part).ok().and_then(|text| text.parse::<u16>().ok()) else { continue };
            if ALT_SCREEN_MODES.contains(&mode) {
                if enabled {
                    self.alt_screen = Some(mode);
                } else if self.alt_screen.is_some() {
                    self.alt_screen = None;
                }
                continue;
            }
            if let Some(slot) = self.modes.iter_mut().find(|(id, _)| *id == mode) {
                slot.1 = enabled;
            }
        }
    }
}

/// `(rows, cols)`, in the order of the parser.
type Grid = (NonZeroU16, NonZeroU16);

/// A wide character needs two columns.
fn grid(cols: u16, rows: u16) -> Grid {
    (NonZeroU16::new(rows).unwrap_or(NonZeroU16::MIN), NonZeroU16::new(cols.max(2)).unwrap_or(NonZeroU16::MIN))
}

/// Lines that scrolled off the normal screen, oldest first.
#[derive(Debug, Default)]
struct History {
    /// Text and colours of one row each; a row that does not wrap ends with a line break.
    rows: VecDeque<String>,
    bytes: usize,
}

impl History {
    fn clear(&mut self) {
        *self = Self::default();
    }
}

/// Notices the line break that a capture writes before a row when the one before it was complete.
struct LineBreak(bool);

impl std::fmt::Write for LineBreak {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        self.0 = text.starts_with('\n');
        // The first write answers the question.
        Err(std::fmt::Error)
    }
}

impl vt100::Callbacks for History {
    fn on_scroll(&mut self, row: vt100::capture::RowContents<'_>, alternate_screen: bool) {
        if alternate_screen {
            return;
        }
        // Each row starts from default colours, so that dropping the oldest ones changes no other.
        let mut state = vt100::capture::BasicFormattedCaptureState::new();
        let mut text = String::new();
        if row.write_formatted_basic(&mut text, &mut state).is_err() {
            return;
        }
        if text.contains('\u{1b}') {
            text.push_str("\u{1b}[m");
        }
        let mut complete = LineBreak(false);
        let _ = row.write_formatted_basic(&mut complete, &mut state);
        if complete.0 {
            text.push_str("\r\n");
        }
        text.shrink_to_fit();
        self.bytes += text.len();
        self.rows.push_back(text);
        while self.rows.len() > HISTORY_ROWS || self.bytes > HISTORY_BYTES {
            let Some(oldest) = self.rows.pop_front() else { break };
            self.bytes -= oldest.len();
        }
    }
}

type ScreenParser = vt100::Parser<History>;

fn screen_parser(grid: Grid, history: History) -> ScreenParser {
    vt100::Parser::new_with_callbacks(grid.0, grid.1, 0, history)
}

/// The end of the first sequence in `bytes` that clears the scrollback of a terminal: `CSI 3 J`
/// or a full reset. `matched` carries a sequence that began in earlier bytes.
fn scrollback_clear(matched: &mut usize, bytes: &[u8]) -> Option<usize> {
    const CLEAR: &[u8] = b"\x1b[3J";
    let mut at = 0;
    while at < bytes.len() {
        if *matched == 0 {
            at += memchr::memchr(0x1b, &bytes[at..])? + 1;
            *matched = 1;
        } else if bytes[at] == CLEAR[*matched] || (*matched == 1 && bytes[at] == b'c') {
            *matched = if bytes[at] == b'c' { CLEAR.len() } else { *matched + 1 };
            at += 1;
            if *matched == CLEAR.len() {
                *matched = 0;
                return Some(at);
            }
        } else {
            *matched = 0;
        }
    }
    None
}

/// The screen as the dropped bytes left it.
struct DroppedScreen {
    parser: ScreenParser,
    /// Progress of `scrollback_clear`.
    clearing: usize,
    /// The grid the session has now.
    grid: Grid,
    /// Grids that take effect at a later stream offset.
    resizes: VecDeque<(u64, Grid)>,
    drawn: bool,
}

impl std::fmt::Debug for DroppedScreen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DroppedScreen").field("grid", &self.grid).field("drawn", &self.drawn).finish_non_exhaustive()
    }
}

impl DroppedScreen {
    fn new(cols: u16, rows: u16) -> Self {
        let grid = grid(cols, rows);
        Self { parser: screen_parser(grid, History::default()), clearing: 0, grid, resizes: VecDeque::new(), drawn: false }
    }

    /// Draw bytes that start at the stream offset `at`, each part at the grid it was written for.
    fn draw(&mut self, mut at: u64, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            while self.resizes.front().is_some_and(|(offset, _)| *offset <= at) {
                if let Some((_, (rows, cols))) = self.resizes.pop_front() {
                    self.guarded(|parser| {
                        // The rows above are in the history. A taller screen would get blank ones for them.
                        parser.screen_mut().clear_scrollback();
                        parser.set_size(rows, cols);
                    });
                }
            }
            let part = match self.resizes.front() {
                Some((offset, _)) => usize::try_from(*offset - at).map_or(bytes.len(), |len| len.min(bytes.len())),
                None => bytes.len(),
            };
            let clear = scrollback_clear(&mut self.clearing, &bytes[..part]);
            let part = clear.unwrap_or(part);
            self.guarded(|parser| parser.process(&bytes[..part]));
            if clear.is_some() && !self.parser.screen().alternate_screen() {
                self.parser.callbacks_mut().clear();
            }
            self.drawn = true;
            at += part as u64;
            bytes = &bytes[part..];
        }
    }

    /// Output is arbitrary bytes. A fault of the parser costs this picture, never the session that reads it.
    fn guarded(&mut self, step: impl FnOnce(&mut ScreenParser)) {
        let parser = &mut self.parser;
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| step(parser))).is_err() {
            let history = std::mem::take(self.parser.callbacks_mut());
            self.parser = screen_parser(self.grid, history);
        }
    }

    /// The history and the screen. Without `with_history` the first is empty.
    fn restore(&self, with_history: bool) -> (Vec<u8>, Vec<u8>) {
        if !self.drawn {
            return Default::default();
        }
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut screen = self.parser.screen().clone();
            if screen.size() != self.grid {
                screen.clear_scrollback();
                screen.set_size(self.grid.0, self.grid.1);
            }
            let rows = &self.parser.callbacks().rows;
            let mut history = Vec::new();
            if with_history && !rows.is_empty() {
                history.extend(rows.iter().flat_map(|row| row.bytes()));
                if !screen.alternate_screen() {
                    // A whole screen below the history moves all of it into the scrollback.
                    // The screen itself is then drawn over that.
                    history.extend(screen.contents_formatted_basic().replace('\n', "\r\n").into_bytes());
                }
            }
            (history, screen.contents_formatted().into_bytes())
        }))
        .unwrap_or_default()
    }
}

/// The newest output of one session plus the modes in force where it begins.
#[derive(Debug)]
pub struct ReplayBuffer {
    bytes: VecDeque<u8>,
    /// Total bytes ever pushed; the stream offset just past the newest byte.
    end: u64,
    limit: usize,
    /// Mode state at the first retained byte.
    front: ModeTracker,
    /// What the dropped bytes had drawn; only with a known grid.
    screen: Option<DroppedScreen>,
}

impl ReplayBuffer {
    pub fn new(limit: usize) -> Self {
        Self { bytes: VecDeque::new(), end: 0, limit, front: ModeTracker::default(), screen: None }
    }

    /// A buffer that also restores the screen the dropped output had drawn.
    pub fn with_grid(limit: usize, cols: u16, rows: u16) -> Self {
        Self { screen: Some(DroppedScreen::new(cols, rows)), ..Self::new(limit) }
    }

    /// Output from here on is written for this grid.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        let end = self.end;
        if let Some(screen) = &mut self.screen {
            screen.grid = grid(cols, rows);
            // Only the last grid at one offset counts, so resizing without output adds nothing.
            if screen.resizes.back().is_some_and(|(offset, _)| *offset == end) {
                screen.resizes.pop_back();
            }
            screen.resizes.push_back((end, screen.grid));
        }
    }

    /// `bytes`, which start at the stream offset `at`, leave the buffer.
    fn drop_front(front: &mut ModeTracker, screen: &mut Option<DroppedScreen>, at: u64, bytes: &[u8]) {
        front.feed(bytes);
        if let Some(screen) = screen {
            screen.draw(at, bytes);
        }
    }

    /// Append output and return the stream offset of its first byte.
    pub fn push(&mut self, data: &[u8]) -> u64 {
        let start = self.end;
        self.end += data.len() as u64;
        // Make room before appending: extending a full deque first doubles its
        // allocation permanently, even though the overflow is immediately dropped.
        let overflow = self.bytes.len().saturating_add(data.len()).saturating_sub(self.limit);
        let from_buffer = overflow.min(self.bytes.len());
        if from_buffer > 0 {
            let at = start - self.bytes.len() as u64;
            let (first, second) = self.bytes.as_slices();
            let split = from_buffer.min(first.len());
            Self::drop_front(&mut self.front, &mut self.screen, at, &first[..split]);
            Self::drop_front(&mut self.front, &mut self.screen, at + split as u64, &second[..from_buffer - split]);
            self.bytes.drain(..from_buffer);
        }
        let from_input = overflow - from_buffer;
        Self::drop_front(&mut self.front, &mut self.screen, start, &data[..from_input]);
        let retained = &data[from_input..];
        let required = self.bytes.len() + retained.len();
        if required > self.bytes.capacity() {
            let capacity = required.max(self.bytes.capacity().saturating_mul(2)).min(self.limit);
            self.bytes.reserve_exact(capacity - self.bytes.len());
        }
        self.bytes.extend(retained);
        if overflow > 0 { self.trim_boundary(); }
        start
    }

    pub fn end(&self) -> u64 {
        self.end
    }

    /// Restoring prelude followed by the retained bytes, and the offset they end at.
    pub fn snapshot(&self) -> (Vec<u8>, u64) {
        self.replay(true)
    }

    /// The same without the lines that scrolled away before the retained bytes, for a
    /// message that carries several sessions.
    pub fn snapshot_without_history(&self) -> (Vec<u8>, u64) {
        self.replay(false)
    }

    fn replay(&self, with_history: bool) -> (Vec<u8>, u64) {
        let (history, screen) = self.screen.as_ref().map(|screen| screen.restore(with_history)).unwrap_or_default();
        let mut out = self.front.prelude(history, &screen);
        out.extend(self.bytes.iter().copied());
        (out, self.end)
    }

    fn trim_boundary(&mut self) {
        // Move the start out of a partial escape sequence or UTF-8 character so the
        // replay does not begin with stray parameters or a replacement glyph.
        let mut skipped = 0;
        while skipped < MAX_BOUNDARY_SKIP {
            let Some(&next) = self.bytes.front() else { break };
            let clean = self.front.at_boundary() && !(0x80..=0xbf).contains(&next);
            if clean {
                break;
            }
            let at = self.end - self.bytes.len() as u64;
            self.bytes.pop_front();
            Self::drop_front(&mut self.front, &mut self.screen, at, &[next]);
            skipped += 1;
        }
    }
}

#[cfg(test)]
#[path = "../../../../tests/launch/terminal_replay.rs"]
mod tests;
