//! Pure ACP transport I/O handle and diagnostic redaction.

use std::io::{Read, Write};

/// Retained text per diagnostic line.
pub const MAX_DIAGNOSTIC_CHARS: usize = 500;

/// Byte-level JSON-RPC transport handle used by stdio, HTTP/SSE, and WebSocket
/// ACP connections.
pub struct AcpIo {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    /// The agent's standard error: diagnostics only, never conversation.
    pub diagnostics: Option<Box<dyn Read + Send>>,
    /// Stops the agent. A test pair simply drops its stream.
    #[allow(clippy::type_complexity)]
    pub shutdown: Option<Box<dyn FnMut() + Send>>,
}

/// A diagnostic line never carries a secret reference or a token-shaped run.
pub fn redact(line: &str) -> String {
    let mut text = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find("{{cliora-secret:") {
        text.push_str(&rest[..start]);
        match rest[start..].find("}}") {
            Some(end) => {
                text.push_str("{{cliora-secret:<已隐藏>}}");
                rest = &rest[start + end + 2..];
            }
            None => {
                text.push_str("{{cliora-secret:<已隐藏>");
                rest = "";
            }
        }
    }
    text.push_str(rest);
    // A long unbroken run of token characters is treated as a credential.
    let mut masked = String::with_capacity(text.len());
    let mut run = String::new();
    fn flush(run: &mut String, masked: &mut String) {
        if run.len() >= 32 {
            masked.push_str("<已隐藏>");
        } else {
            masked.push_str(run);
        }
        run.clear();
    }
    for character in text.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '+' | '/' | '=' | '.') {
            run.push(character);
        } else {
            flush(&mut run, &mut masked);
            masked.push(character);
        }
    }
    flush(&mut run, &mut masked);
    if masked.chars().count() > MAX_DIAGNOSTIC_CHARS {
        let kept: String = masked.chars().take(MAX_DIAGNOSTIC_CHARS).collect();
        return format!("{kept}…（已截断）");
    }
    masked
}
