//! Bounded media records for one conversation.
//!
//! A conversation carries media it did not author: an image the user attached
//! to a prompt, an image or audio the agent sent back, a resource a tool
//! returned. None of it belongs in the timeline — a timeline item is text plus
//! identifiers — and none of it may grow without bound.
//!
//! So every piece of media becomes one record here, with a stable id, and the
//! timeline only ever names that id. The record keeps:
//!
//! - its identity: kind, media type, size and the message or tool call it
//!   belongs to (so a view can bind a picture to the message that carried it
//!   without guessing by arrival order — R25);
//! - its bytes while they fit the per-record and total budgets, so a view can
//!   show the real picture and open the original;
//! - otherwise a reason, so the view says why it cannot show it (oversize,
//!   unsupported format, undecodable data) instead of drawing an empty box.
//!
//! A record is independent of who sent it: nothing here opens a path, follows a
//! resource URI or reads a file. Bytes arrive only as protocol payload or as
//! data the user attached in this window.

use std::collections::VecDeque;

use base64::Engine;
use serde::Serialize;

/// Records one conversation keeps. Older ones are dropped first.
pub const MAX_MEDIA_RECORDS: usize = 24;
/// Bytes one record may hold (aligned with `prompt::MAX_IMAGE_BYTES`).
pub const MAX_MEDIA_BYTES: usize = 5 * 1024 * 1024;
/// Bytes all records of one conversation may hold together.
pub const MAX_MEDIA_TOTAL_BYTES: usize = 24 * 1024 * 1024;

/// Media types this host will hold. Anything else is recorded as a type it
/// cannot show, never guessed from the bytes.
const IMAGE_TYPES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
const AUDIO_TYPES: &[&str] = &["audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/mp4", "audio/aac"];

/// One piece of media, as the conversation knows it. Never the bytes: the view
/// asks for them by id.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpMediaRecord {
    pub id: String,
    /// image, audio or file.
    pub kind: &'static str,
    pub mime_type: String,
    pub size: u64,
    /// The message the media arrived with, once the host knows which one it is.
    pub message_id: Option<String>,
    /// The tool call that returned it, when a tool did.
    pub tool_call_id: Option<String>,
    /// user (attached in this window), inbound (sent by the agent) or tool.
    pub source: &'static str,
    /// The bytes are held and can be read by id.
    pub available: bool,
    /// Why they are not: oversize, unsupported, empty or not-reported.
    pub reason: Option<&'static str>,
}

/// The bytes of one record, for a preview that asks for them.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpMediaBlob {
    pub mime_type: String,
    pub size: u64,
    pub data_base64: String,
}

struct Entry {
    state: AcpMediaRecord,
    bytes: Option<Vec<u8>>,
}

/// Every media record of one conversation.
#[derive(Default)]
pub struct Media {
    entries: VecDeque<Entry>,
    next: u64,
    bytes: usize,
}

fn known_type(kind: &str, mime_type: &str) -> bool {
    match kind {
        "image" => IMAGE_TYPES.contains(&mime_type),
        "audio" => AUDIO_TYPES.contains(&mime_type),
        _ => true,
    }
}

impl Media {
    /// The records as the snapshot publishes them.
    pub fn states(&self) -> Vec<AcpMediaRecord> {
        self.entries.iter().map(|entry| entry.state.clone()).collect()
    }

    /// Record one piece of media. `bytes` are held while they fit the budgets;
    /// a payload that does not fit keeps its identity and a reason, so the view
    /// can say why it is not shown. Returned record id is stable for the view.
    pub fn add(
        &mut self,
        kind: &'static str,
        mime_type: &str,
        source: &'static str,
        bytes: Option<Vec<u8>>,
        message_id: Option<&str>,
        tool_call_id: Option<&str>,
    ) -> AcpMediaRecord {
        self.next += 1;
        let id = format!("media-{}", self.next);
        let mime_type = mime_type.chars().take(100).collect::<String>();
        let size = bytes.as_ref().map(|bytes| bytes.len() as u64).unwrap_or(0);
        let (held, reason) = if !known_type(kind, &mime_type) {
            (None, Some("unsupported"))
        } else {
            match bytes {
                None => (None, Some("not-reported")),
                Some(bytes) if bytes.is_empty() => (None, Some("empty")),
                Some(bytes) if bytes.len() > MAX_MEDIA_BYTES => (None, Some("oversize")),
                Some(bytes) => (Some(bytes), None),
            }
        };
        if let Some(bytes) = &held {
            while self.bytes + bytes.len() > MAX_MEDIA_TOTAL_BYTES {
                let Some(entry) = self.entries.pop_front() else {
                    break;
                };
                self.bytes = self.bytes.saturating_sub(entry.bytes.as_ref().map(Vec::len).unwrap_or(0));
            }
            self.bytes += bytes.len();
        }
        let state = AcpMediaRecord {
            id,
            kind,
            mime_type,
            size,
            message_id: message_id.map(ToOwned::to_owned),
            tool_call_id: tool_call_id.map(ToOwned::to_owned),
            source,
            available: held.is_some(),
            reason,
        };
        self.entries.push_back(Entry { state: state.clone(), bytes: held });
        while self.entries.len() > MAX_MEDIA_RECORDS {
            if let Some(entry) = self.entries.pop_front() {
                self.bytes = self.bytes.saturating_sub(entry.bytes.as_ref().map(Vec::len).unwrap_or(0));
            }
        }
        state
    }

    /// Record one piece of media whose bytes could not be kept, with the reason
    /// the view should show instead of an empty box.
    pub fn add_unavailable(
        &mut self,
        kind: &'static str,
        mime_type: &str,
        source: &'static str,
        reason: &'static str,
        message_id: Option<&str>,
        tool_call_id: Option<&str>,
    ) -> AcpMediaRecord {
        self.next += 1;
        let id = format!("media-{}", self.next);
        let state = AcpMediaRecord {
            id,
            kind,
            mime_type: mime_type.chars().take(100).collect::<String>(),
            size: 0,
            message_id: message_id.map(ToOwned::to_owned),
            tool_call_id: tool_call_id.map(ToOwned::to_owned),
            source,
            available: false,
            reason: Some(reason),
        };
        self.entries.push_back(Entry { state: state.clone(), bytes: None });
        while self.entries.len() > MAX_MEDIA_RECORDS {
            if let Some(entry) = self.entries.pop_front() {
                self.bytes = self.bytes.saturating_sub(entry.bytes.as_ref().map(Vec::len).unwrap_or(0));
            }
        }
        state
    }

    /// The bytes of one record, decoded for a preview.
    pub fn blob(&self, id: &str) -> Option<AcpMediaBlob> {
        let entry = self.entries.iter().find(|entry| entry.state.id == id)?;
        let bytes = entry.bytes.as_ref()?;
        Some(AcpMediaBlob {
            mime_type: entry.state.mime_type.clone(),
            size: bytes.len() as u64,
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        })
    }

    /// Move every record bound to `from` onto `to`: a prompt the agent
    /// confirmed under its own `messageId` keeps its pictures with it.
    pub fn rebind_message(&mut self, from: &str, to: &str) {
        for entry in self.entries.iter_mut() {
            if entry.state.message_id.as_deref() == Some(from) {
                entry.state.message_id = Some(to.to_owned());
            }
        }
    }

    /// A record is only useful while its conversation is: the whole store goes
    /// with the session, and a view that switches away holds no handle into it.
    pub fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png() -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.extend_from_slice(&[0u8; 16]);
        bytes
    }

    #[test]
    fn a_held_image_is_readable_by_its_id_and_bound_to_its_message() {
        let mut media = Media::default();
        let record = media.add("image", "image/png", "user", Some(png()), Some("turn-1-user"), None);
        assert!(record.available);
        assert_eq!(record.size, 24);
        assert_eq!(record.reason, None);
        media.rebind_message("turn-1-user", "m1");
        assert_eq!(media.states()[0].message_id.as_deref(), Some("m1"));
        let blob = media.blob(&record.id).expect("bytes are held");
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(blob.data_base64).unwrap(), png());

        assert_eq!(media.add("image", "image/tiff", "tool", Some(vec![1, 2, 3]), None, Some("call")).reason, Some("unsupported"));
        assert_eq!(media.add("image", "image/png", "tool", Some(vec![0; MAX_MEDIA_BYTES + 1]), None, None).reason, Some("oversize"));
        assert_eq!(media.add("image", "image/png", "inbound", Some(Vec::new()), None, None).reason, Some("empty"));

        let mut bounded = Media::default();
        let first = bounded.add("image", "image/png", "tool", Some(png()), None, None);
        for _ in 0..MAX_MEDIA_RECORDS {
            bounded.add("image", "image/png", "tool", Some(png()), None, None);
        }
        assert_eq!(bounded.states().len(), MAX_MEDIA_RECORDS);
        assert!(bounded.blob(&first.id).is_none());
        bounded.clear();
        assert!(bounded.states().is_empty() && bounded.bytes == 0);

        let mut pressure = Media::default();
        let large = pressure.add("image", "image/png", "user", Some(vec![7u8; 4 * 1024 * 1024 + 512 * 1024]), Some("m1"), None);
        assert!(large.available);
        let mut added = Vec::new();
        for index in 0..5 {
            added.push(pressure.add("image", "image/png", "user", Some(vec![index as u8; MAX_MEDIA_BYTES]), Some(&format!("m-big-{index}")), None));
        }
        assert!(pressure.bytes <= MAX_MEDIA_TOTAL_BYTES);
        assert!(pressure.blob(&large.id).is_none() && pressure.blob(&added[0].id).is_none());
        for record in &added[1..] {
            assert!(pressure.blob(&record.id).is_some());
        }
    }
}
