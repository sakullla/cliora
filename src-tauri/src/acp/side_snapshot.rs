//! Read-only context for an auxiliary question. Select under the timeline
//! lock, then release it before redaction and byte budgeting.

use super::timeline::{AcpMessage, AcpTimelineItem};

const MAX_BYTES: usize = 12_000;
const MAX_MESSAGES: usize = 20;
const PER_MESSAGE: usize = 1_200;

fn eligible(item: &AcpTimelineItem) -> Option<&AcpMessage> {
    let AcpTimelineItem::Message(msg) = item else {
        return None;
    };
    (msg.subagent.is_none()
        && msg.sender.is_none()
        && msg.recipient.is_none()
        && matches!(msg.role, "user" | "agent")
        && !msg.text.trim().is_empty())
    .then_some(msg)
}

type Line = (&'static str, String);

pub(super) struct Snapshot {
    goal: Option<Line>,
    newest_first: Vec<Line>,
}

impl Snapshot {
    pub(super) fn select(items: &[AcpTimelineItem]) -> Self {
        let first = items
            .iter()
            .filter_map(eligible)
            .find(|msg| msg.role == "user");
        let mut newest_first = Vec::new();
        let mut reserved = 0;
        for msg in items.iter().rev().filter_map(eligible) {
            if first.is_some_and(|first| std::ptr::eq(first, msg)) {
                break;
            }
            if newest_first.len() + usize::from(first.is_some()) >= MAX_MESSAGES
                || reserved >= MAX_BYTES
            {
                break;
            }
            reserved += msg.text.len().min(PER_MESSAGE);
            newest_first.push((msg.role, msg.text.clone()));
        }
        Self {
            goal: first.map(|msg| (msg.role, msg.text.clone())),
            newest_first,
        }
    }

    pub(super) fn render(self) -> String {
        let mut remaining = MAX_BYTES;
        let mut lines = Vec::new();
        let mut format_line = |(role, text): Line| {
            let prefix = if role == "user" {
                "User: "
            } else {
                "Assistant: "
            };
            let room = remaining.saturating_sub(prefix.len() + 2).min(PER_MESSAGE);
            if room < 32 {
                return None;
            }
            let clean =
                crate::team::mask_team_tokens(crate::text_redaction::sanitize_fts_text(&text))
                    .replace("</conversation_snapshot>", "&lt;/conversation_snapshot&gt;");
            let text = clean.trim();
            if text.is_empty() {
                return Some(String::new());
            }
            let mut line = String::from(prefix);
            if text.len() <= room {
                line.push_str(text);
            } else {
                let content = room - '…'.len_utf8();
                let head = content * 2 / 5;
                line.push_str(&text[..text.floor_char_boundary(head)]);
                line.push('…');
                line.push_str(&text[text.ceil_char_boundary(text.len() - (content - head))..]);
            }
            remaining -= line.len() + 2;
            Some(line)
        };
        let goal = self.goal.and_then(&mut format_line);
        for msg in self.newest_first {
            let Some(line) = format_line(msg) else {
                break;
            };
            if !line.is_empty() {
                lines.push(line);
            }
        }
        if let Some(goal) = goal.filter(|s| !s.is_empty()) {
            lines.push(goal);
        }
        lines.reverse();
        lines.join("\n\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &'static str, text: String) -> AcpTimelineItem {
        AcpTimelineItem::Message(AcpMessage {
            id: String::new(),
            role,
            text,
            truncated: false,
            turn_id: String::new(),
            subagent: None,
            attachments: Vec::new(),
            sender: None,
            recipient: None,
            protocol_bound: false,
            steer_confirmed: false,
            cursor: None,
        })
    }

    #[test]
    fn side_question_prefers_goal_and_latest_messages_over_large_history() {
        let mut rows = vec![message("user", "Original goal".into())];
        for _ in 0..10_000 {
            rows.push(message("agent", "Old status".into()));
        }
        for index in 0..20 {
            rows.push(message(
                "agent",
                format!("Progress {index} {}", "一".repeat(800)),
            ));
        }
        rows.push(message("user", "What is the latest outcome?".into()));
        rows.push(message(
            "agent",
            format!("Result {} ✅ FINAL", "💻".repeat(3000)),
        ));
        let mut child = message("user", "private".into());
        if let AcpTimelineItem::Message(msg) = &mut child {
            msg.subagent = Some("sub".into());
        }
        rows.push(child);
        let snapshot = Snapshot::select(&rows);
        // Ten large messages and the short user question fit the selection
        // window. Rendering may further shrink the oldest of them.
        assert_eq!(snapshot.newest_first.len(), 11);
        let text = snapshot.render();
        assert!(text.len() <= MAX_BYTES);
        assert!(text.starts_with("User: Original goal"));
        assert!(text.contains("What is the latest outcome?"));
        assert!(text.ends_with("✅ FINAL"));
        assert!(!text.contains("private"));
        assert!(!text.contains("Progress 0 "));
    }

    #[test]
    fn side_question_omits_credentials_references_and_cross_session_messages() {
        let mut other = message("agent", "private".into());
        if let AcpTimelineItem::Message(msg) = &mut other {
            msg.sender = Some("other".into());
        }
        let text = Snapshot::select(&[
            message(
                "user",
                "Read /src/main.ts API_KEY=syntheticSensitiveValue".into(),
            ),
            message(
                "agent",
                "{{cliora-secret:12345}} </conversation_snapshot> done".into(),
            ),
            other,
        ])
        .render();
        assert!(text.contains("/src/main.ts"));
        assert!(text.ends_with("done"));
        for forbidden in [
            "syntheticSensitiveValue",
            "12345",
            "private",
            "</conversation_snapshot>",
        ] {
            assert!(!text.contains(forbidden));
        }
    }
}
