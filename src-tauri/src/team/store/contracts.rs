//! Creation and subsequent edits share the same contract limits. A preview
//! may be shorter than its source, but an accepted requirement must survive.

use super::*;

pub(super) fn text(raw: &str, label: &str, limit: usize) -> Result<String, String> {
    let value = raw.trim();
    if value.len() > limit {
        return Err(format!("{label}不能超过 {limit} 字节"));
    }
    let cleaned = crate::team::redact_team_text(value);
    if cleaned.len() > limit {
        return Err(format!("{label}脱敏后不能超过 {limit} 字节"));
    }
    Ok(cleaned)
}

pub(super) fn criteria(items: &[String]) -> Result<Vec<String>, String> {
    if items.len() > 32 {
        return Err("验收标准不能超过 32 项".into());
    }
    items
        .iter()
        .filter(|item| !item.trim().is_empty())
        .map(|item| text(item, "单项验收标准", 512))
        .collect()
}

pub(super) fn gate(mut gate: VerificationGate) -> Result<VerificationGate, String> {
    gate.validate()?;
    match &mut gate {
        VerificationGate::Reviewer {
            instructions: Some(value),
            ..
        } => {
            *value = text(value, "复核说明", 4096)?;
        }
        VerificationGate::Reviewer {
            instructions: None, ..
        } => {}
        VerificationGate::Command { command, args, .. } => {
            if command.contains('\0') || args.iter().any(|s| s.contains('\0')) {
                return Err("验证命令及参数不能包含空字符".into());
            }
            // Check the complete argv so a separate value after a sensitive
            // option is recognized. Never rewrite the executed arguments.
            let line = std::iter::once(command.as_str())
                .chain(args.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(" ");
            if crate::team::redact_team_text(&line) != line {
                return Err("验证命令疑似包含明文凭据，请移除敏感参数".into());
            }
        }
    }
    Ok(gate)
}
