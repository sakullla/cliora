//! OSC 7577 can identify the conversation owned by an opted-in local CLI.
//! Launch plans always come from the existing adapter and account context.
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD}, Engine as _};
use sha2::{Digest, Sha256};
use crate::adapters::ProgramResumeParser;

pub(crate) const ENV: &str = "OSC7577_TOKEN";
const PREFIX: &[u8] = b"\x1b]7577;";
const MAX_BODY: usize = 4096 - PREFIX.len() - 2;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Hint {
    Native(String),
    Clear,
}

pub(crate) struct ProgramResume {
    token: String,
    directory: String,
    parser: ProgramResumeParser,
    owner: Option<(u32, u64)>,
    pending: Vec<u8>,
    pub(crate) checkpoint_ready: bool,
    pub(crate) hint: Option<Hint>,
}

impl ProgramResume {
    pub(crate) fn new(directory: String, parser: ProgramResumeParser) -> Self {
        Self {
            token: URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()),
            directory,
            parser,
            owner: None,
            pending: Vec::new(),
            checkpoint_ready: false,
            hint: None,
        }
    }

    pub(crate) fn token(&self) -> &str {
        &self.token
    }

    pub(crate) fn feed(&mut self, bytes: &[u8]) -> bool {
        if self.pending.is_empty() && !bytes.contains(&PREFIX[0]) { return false; }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        self.feed_at(bytes, now)
    }

    fn feed_at(&mut self, bytes: &[u8], now: u64) -> bool {
        self.pending.extend_from_slice(bytes);
        let mut start = 0;
        let mut changed = false;
        loop {
            let Some(offset) = memchr::memmem::find(&self.pending[start..], PREFIX) else {
                let suffix = (1..PREFIX.len()).rev()
                    .find(|&length| self.pending[start..].ends_with(&PREFIX[..length])).unwrap_or(0);
                start = self.pending.len() - suffix;
                break;
            };
            start += offset;
            let body = start + PREFIX.len();
            let end = self.pending[body..].iter().take(MAX_BODY + 1)
                .position(|byte| matches!(byte, 0x1b | 0x07 | 0x18 | 0x1a)).map(|end| end + body);
            let Some(end) = end else {
                if self.pending.len() - body <= MAX_BODY { break; }
                start = body;
                continue;
            };
            let next = match self.pending[end] {
                0x07 => end + 1,
                0x1b if self.pending.get(end + 1) == Some(&b'\\') => end + 2,
                0x1b if end + 1 == self.pending.len() => break,
                0x1b => { start = end; continue; }
                _ => { start = end + 1; continue; }
            };
            let verified = std::str::from_utf8(&self.pending[body..end]).ok()
                .and_then(|body| self.verify(body, now));
            if let Some((owner, time, hint)) = verified {
                self.owner = Some((owner, time));
                changed |= self.hint.as_ref() != Some(&hint);
                self.hint = Some(hint);
            }
            start = next;
        }
        self.pending.drain(..start);
        changed
    }

    fn verify(&self, payload: &str, now: u64) -> Option<(u32, u64, Hint)> {
        let (body, mac) = payload.rsplit_once(":mac=")?;
        if mac.len() != 64 || !mac.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return None;
        }
        let mut hash = Sha256::new();
        hash.update(body);
        hash.update(b":");
        hash.update(self.token.as_bytes());
        let expected = crate::hex_lower(&hash.finalize());
        if expected.bytes().zip(mac.bytes()).fold(0, |difference, (a, b)| difference | (a ^ b)) != 0 {
            return None;
        }
        let mut fields = HashMap::new();
        for part in body.split(':') {
            let (key, value) = part.split_once('=')?;
            if key.is_empty() || !key.bytes().all(|b| b.is_ascii_lowercase())
                || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b))
                || key == "mac" || fields.insert(key, value).is_some() {
                return None;
            }
        }
        let positive = |key| fields.get(key).copied().filter(|value| !value.starts_with('0') && value.bytes().all(|b| b.is_ascii_digit()));
        let pid = positive("pid")?.parse::<u32>().ok()?;
        let time = positive("time")?.parse::<u64>().ok()?;
        if now.abs_diff(time) > 60 || self.owner.is_some_and(|(owner, last)| pid != owner || time < last) {
            return None;
        }
        if fields.get("need").is_some_and(|need| need.split(',').any(|name| !matches!(name, "pid" | "time" | "mac" | "argv" | "cwd" | "clear" | "need"))) {
            return None;
        }
        if let Some(cwd) = fields.get("cwd") {
            let cwd = decode_text(cwd)?;
            let path = Path::new(&cwd);
            if !path.is_absolute() || crate::launch::terminal_path(path).ok()? != self.directory {
                return None;
            }
        }
        let hint = match (fields.get("argv"), fields.get("clear")) {
            (None, Some(&"1")) => Hint::Clear,
            (Some(argv), None) => {
                let args = argv.split(',').map(decode_text).collect::<Option<Vec<_>>>()?;
                Hint::Native((self.parser)(&args)?)
            }
            _ => return None,
        };
        Some((pid, time, hint))
    }
}

fn decode_text(value: &str) -> Option<String> {
    let bytes = if value.ends_with('=') { STANDARD.decode(value) } else { STANDARD_NO_PAD.decode(value) }.ok()?;
    let text = String::from_utf8(bytes).ok()?;
    (!text.chars().any(char::is_control)).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(body: &str, token: &str) -> Vec<u8> {
        let mac = Sha256::digest(format!("{body}:{token}"));
        let mac = crate::hex_lower(&mac);
        format!("\x1b]7577;{body}:mac={mac}\x1b\\").into_bytes()
    }

    #[test]
    fn detects_split_authenticated_reports_and_checks_owner_time_and_adapter() {
        let parser = crate::adapters::Registry::builtins().get("pi").unwrap().program_resume_parser().unwrap();
        let mut resume = ProgramResume::new(String::new(), parser);
        let now = 100_000;
        let body = "pid=41:time=100000:argv=cGk=,LS1zZXNzaW9u,dGhyZWFkLTE=";
        let signed = frame(body, resume.token());
        assert!(!resume.feed_at(&frame(body, "a-different-terminal"), now));
        assert!(!resume.feed_at(&signed[..5], now));
        assert!(!resume.feed_at(&signed[5..signed.len() - 1], now));
        assert!(resume.feed_at(&signed[signed.len() - 1..], now));
        assert_eq!(resume.hint, Some(Hint::Native("thread-1".into())));
        for invalid in [
            "pid=42:time=100000:clear=1",
            "pid=41:time=99999:clear=1",
            "pid=41:time=100061:clear=1",
            "pid=41:time=100000:clear=1:need=future",
            "pid=41:time=100000:argv=c2g=,LS1zZXNzaW9u,dGhyZWFkLTE=",
        ] {
            let signed = frame(invalid, resume.token());
            assert!(!resume.feed_at(&signed, now), "{invalid}");
        }
        let clear = frame("pid=41:time=100001:clear=1", resume.token());
        assert!(resume.feed_at(&clear, now));
        assert_eq!(resume.hint, Some(Hint::Clear));
        assert!(!resume.feed_at(&signed, now));
    }
}
