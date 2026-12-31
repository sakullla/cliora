//! Pure redaction for history, team messages and diagnostic text. This layer
//! never resolves secret references or accesses credentials.

/// Redacts credential-shaped plaintext values while preserving normal prose,
/// file paths, and `{{cliora-secret:<uuid>}}` references (for exports).
pub(crate) fn sanitize_export_text(input: &str) -> String {
    sanitize_secrets_inner(input, false)
}

/// Redacts both credential-shaped plaintext values AND `{{cliora-secret:<uuid>}}`
/// references (for FTS5 index documents).
pub(crate) fn sanitize_fts_text(input: &str) -> String {
    sanitize_secrets_inner(input, true)
}

fn sanitize_secrets_inner(input: &str, strip_secret_refs: bool) -> String {
    if input.is_empty() {
        return String::new();
    }
    // Step 1: Strip PEM private key blocks.
    let pem = input
        .contains("PRIVATE KEY-----")
        .then(|| redact_pem_blocks(input));
    let plain = pem.as_deref().unwrap_or(input);
    // Step 2: Strip secret references for FTS and ephemeral side queries.
    let without_refs = (strip_secret_refs && plain.contains("{{cliora-secret:"))
        .then(|| strip_cliora_secret_refs(plain));
    let ref_cleaned = without_refs.as_deref().unwrap_or(plain);
    // Step 3: Line-by-line & token-level credential redaction.
    let mut out = String::with_capacity(ref_cleaned.len());
    for (idx, line) in ref_cleaned.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&redact_line_credentials(line));
    }
    out
}

fn redact_pem_blocks(input: &str) -> String {
    if !input.contains("PRIVATE KEY-----") {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(begin) = rest.find("-----BEGIN ") {
        let after_begin = &rest[begin..];
        let Some(header_end) = after_begin.find("-----") else {
            break;
        };
        let header_line_end = after_begin[header_end + 5..]
            .find("-----")
            .map(|rel| header_end + 5 + rel + 5);
        let Some(header_close) = header_line_end else {
            out.push_str(&rest[..begin + 11]);
            rest = &rest[begin + 11..];
            continue;
        };
        let header = &after_begin[..header_close];
        if header.contains("PRIVATE KEY") {
            out.push_str(&rest[..begin]);
            out.push_str("[REDACTED_PRIVATE_KEY]");
            if let Some(end_marker) = after_begin[header_close..].find("-----END ") {
                let tail = &after_begin[header_close + end_marker..];
                if let Some(end_close) = tail[9..].find("-----") {
                    rest = &tail[9 + end_close + 5..];
                    continue;
                }
            }
            rest = "";
            break;
        } else {
            out.push_str(&rest[..begin + header_close]);
            rest = &rest[begin + header_close..];
        }
    }
    out.push_str(rest);
    out
}

fn strip_cliora_secret_refs(input: &str) -> String {
    if !input.contains("{{cliora-secret:") {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{cliora-secret:") {
        out.push_str(&rest[..start]);
        match rest[start..].find("}}") {
            Some(end) => {
                rest = &rest[start + end + 2..];
            }
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

fn redact_line_credentials(line: &str) -> String {
    // Handle `Authorization: Bearer <tok>` / `Authorization: Basic <tok>` and `Bearer <tok>`.
    if let Some((header, _)) = line.split_once(':') {
        let key = header.trim();
        if key.eq_ignore_ascii_case("cookie") || key.eq_ignore_ascii_case("set-cookie") {
            return format!("{header}: [REDACTED]");
        }
    }
    let mut working = redact_auth_headers(line);
    // Handle `scheme://user:password@host` URL userinfo credentials.
    if working.contains("://") && working.contains('@') {
        working = redact_url_userinfo(&working);
    }
    // Handle `SENSITIVE_KEY = value` / `"api_key": "value"` assignments.
    if working.contains("--") {
        working = redact_sensitive_flags(&working);
    }
    if working.contains(['=', ':', '：', '是']) {
        working = redact_sensitive_assignments(&working);
    }
    // Handle standalone and delimited well-known token prefixes (sk-..., ghp_..., AKIA..., xoxb-..., glpat-..., AIza..., JWTs).
    redact_known_token_prefixes(&working)
}

fn redact_url_userinfo(line: &str) -> String {
    if !line.contains("://") || !line.contains('@') {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(scheme_sep) = rest.find("://") {
        let authority_start = scheme_sep + 3;
        let after_scheme = &rest[authority_start..];
        let authority_end = after_scheme
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '/' | '?' | '#' | '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';'
                    )
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            if let Some(colon_pos) = userinfo.find(':') {
                let secret = &userinfo[colon_pos + 1..];
                let is_placeholder = secret.is_empty()
                    || secret.starts_with("{{cliora-secret:")
                    || secret.starts_with('$')
                    || secret.starts_with('<')
                    || secret.starts_with("[REDACTED")
                    || secret.eq_ignore_ascii_case("redacted")
                    || secret.eq_ignore_ascii_case("password")
                    || secret.eq_ignore_ascii_case("pass")
                    || secret
                        .chars()
                        .all(|c| c == '*' || c == 'x' || c == 'X' || c == '.');
                if !is_placeholder {
                    out.push_str(&rest[..authority_start + colon_pos + 1]);
                    out.push_str("[REDACTED]");
                    out.push_str(&authority[at_pos..]);
                    rest = &after_scheme[authority_end..];
                    continue;
                }
            } else if is_known_secret_token(userinfo) {
                out.push_str(&rest[..authority_start]);
                out.push_str("[REDACTED]");
                out.push_str(&authority[at_pos..]);
                rest = &after_scheme[authority_end..];
                continue;
            }
        }
        out.push_str(&rest[..authority_start + authority_end]);
        rest = &after_scheme[authority_end..];
    }
    out.push_str(rest);
    out
}

fn redact_auth_headers(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    if !lower.contains("bearer ") && !lower.contains("authorization") {
        return line.to_owned();
    }
    let bytes = line.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let matched_scheme = if lower_bytes[i..].starts_with(b"bearer ") {
            Some(7usize)
        } else if lower_bytes[i..].starts_with(b"basic ")
            && i > 0
            && lower[..i].contains("authorization")
        {
            Some(6usize)
        } else {
            None
        };
        if let Some(scheme_len) = matched_scheme {
            // Ensure boundary before scheme.
            let boundary_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if boundary_ok {
                let mut token_start = i + scheme_len;
                while token_start < bytes.len() && bytes[token_start].is_ascii_whitespace() {
                    token_start += 1;
                }
                let mut token_end = token_start;
                while token_end < bytes.len()
                    && !bytes[token_end].is_ascii_whitespace()
                    && !matches!(
                        bytes[token_end],
                        b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}'
                    )
                {
                    token_end += 1;
                }
                let token = &line[token_start..token_end];
                if !token.is_empty()
                    && !token.starts_with("{{cliora-secret:")
                    && !token.starts_with('$')
                    && !token.starts_with('<')
                    && !token.eq_ignore_ascii_case("[redacted]")
                {
                    out.push_str(&line[i..token_start]);
                    out.push_str("[REDACTED]");
                    i = token_end;
                    continue;
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_sensitive_key_name(key: &str) -> bool {
    if key.len() > 68 {
        return false;
    }
    let lower = key
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .to_ascii_lowercase();
    if lower.len() < 4 || lower.len() > 64 {
        return false;
    }
    // Avoid matching descriptive prose, normal non-secret identifiers, or Cliora's own secret reference syntax.
    if lower.contains(' ') || lower.contains('/') || lower == "cliora-secret" {
        return false;
    }
    matches!(
        lower.as_str(),
        "token"
            | "secret"
            | "api_key"
            | "api-key"
            | "apikey"
            | "secret_key"
            | "secret-key"
            | "secretkey"
            | "access_token"
            | "access-token"
            | "accesstoken"
            | "refresh_token"
            | "refresh-token"
            | "refreshtoken"
            | "auth_token"
            | "auth-token"
            | "authtoken"
            | "client_secret"
            | "client-secret"
            | "clientsecret"
            | "private_key"
            | "private-key"
            | "privatekey"
            | "password"
            | "passwd"
            | "db_password"
            | "database_password"
            | "openai_api_key"
            | "anthropic_api_key"
            | "gemini_api_key"
            | "github_token"
            | "gh_token"
            | "aws_access_key_id"
            | "aws_secret_access_key"
            | "aws_session_token"
            | "x-api-key"
            | "x-auth-token"
            | "x-access-token"
    ) || lower.ends_with("_token")
        || lower.ends_with("-token")
        || lower.ends_with("_secret")
        || lower.ends_with("-secret")
        || lower.ends_with("_api_key")
        || lower.ends_with("-api-key")
        || lower.ends_with("_apikey")
        || lower.ends_with("_secret_key")
        || lower.ends_with("-secret-key")
        || lower.ends_with("_private_key")
        || lower.ends_with("-private-key")
        || lower.ends_with("_password")
        || lower.ends_with("-password")
        || lower.ends_with("_passwd")
        || lower.ends_with("_access_key_id")
        || lower.ends_with("_secret_access_key")
}

fn looks_like_placeholder_value(val: &str) -> bool {
    let trimmed = val.trim().trim_matches(|c| c == '"' || c == '\'');
    trimmed.is_empty()
        || trimmed.starts_with("{{cliora-secret:")
        || trimmed.starts_with('$')
        || trimmed.starts_with('<')
        || trimmed.starts_with("[REDACTED")
        || trimmed.eq_ignore_ascii_case("redacted")
        || trimmed.eq_ignore_ascii_case("your_api_key")
        || trimmed.eq_ignore_ascii_case("changeme")
        || trimmed.eq_ignore_ascii_case("placeholder")
        || trimmed
            .chars()
            .all(|c| c == '*' || c == 'x' || c == 'X' || c == '.')
}

// Return a complete quoted value, including escaped quotes. A missing close
// consumes the rest of the line so a malformed value cannot leak a suffix.
fn assignment_value(value: &str) -> (&str, Option<char>) {
    if let Some(quote @ ('"' | '\'')) = value.chars().next() {
        let mut escaped = false;
        for (i, ch) in value.char_indices().skip(1) {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == quote {
                return (&value[..=i], Some(quote));
            }
        }
        return (value, Some(quote));
    }
    let end = value
        .find(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    ',' | ';' | ')' | ']' | '}' | '&' | '"' | '\'' | '，' | '；' | '。' | '、'
                )
        })
        .unwrap_or(value.len());
    (&value[..end], None)
}

fn mask_value(out: &mut String, value: &str) -> usize {
    let (raw, quote) = assignment_value(value);
    if looks_like_placeholder_value(raw) {
        out.push_str(raw);
    } else if let Some(q) = quote {
        out.push(q);
        out.push_str("[REDACTED]");
        out.push(q);
    } else {
        out.push_str("[REDACTED]");
    }
    raw.len()
}

fn redact_sensitive_flags(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(idx) = rest.find("--") {
        let after = &rest[idx + 2..];
        out.push_str(&rest[..idx + 2]);
        rest = after;
        let name_len = after
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            .count();
        if name_len == 0
            || !after[name_len..].starts_with(char::is_whitespace)
            || !is_sensitive_key_name(&after[..name_len])
        {
            continue;
        }
        let value = after[name_len..].trim_start();
        if value.starts_with('-') || value.starts_with('=') {
            continue;
        }
        out.push_str(&after[..after.len() - value.len()]);
        rest = &value[mask_value(&mut out, value)..];
    }
    out.push_str(rest);
    out
}

fn redact_sensitive_assignments(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(sep_idx) = rest.find(['=', ':', '：', '是']) {
        let sep = rest[sep_idx..].chars().next().unwrap();
        let after_sep = &rest[sep_idx + sep.len_utf8()..];
        let key = rest[..sep_idx].trim_end();
        let candidate = key
            .rsplit(|ch: char| {
                !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '"' | '\''))
            })
            .next()
            .unwrap_or_default();
        let localized = ["密码", "口令", "密钥"]
            .iter()
            .any(|label| key.ends_with(label));
        out.push_str(&rest[..sep_idx + sep.len_utf8()]);
        rest = after_sep;
        if !localized && (sep == '是' || !is_sensitive_key_name(candidate.trim_start_matches("--")))
        {
            continue;
        }
        let value = after_sep.trim_start();
        if sep == ':' && value.starts_with("//") {
            continue;
        }
        out.push_str(&after_sep[..after_sep.len() - value.len()]);
        rest = &value[mask_value(&mut out, value)..];
    }
    out.push_str(rest);
    out
}

fn is_known_secret_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | '(' | ']' | '[' | '}' | '{' | '`' | '.'
        )
    });
    if trimmed.len() < 16 {
        return false;
    }
    // Never treat file paths as tokens.
    if trimmed.contains('/') || trimmed.contains('\\') {
        return false;
    }
    if (trimmed.starts_with("sk-")
        || trimmed.starts_with("sk_live_")
        || trimmed.starts_with("sk_test_"))
        && trimmed.len() >= 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    if (trimmed.starts_with("ghp_")
        || trimmed.starts_with("gho_")
        || trimmed.starts_with("ghu_")
        || trimmed.starts_with("ghs_")
        || trimmed.starts_with("ghr_")
        || trimmed.starts_with("github_pat_")
        || trimmed.starts_with("glpat-")
        || trimmed.starts_with("xoxb-")
        || trimmed.starts_with("xoxp-")
        || trimmed.starts_with("xoxa-")
        || trimmed.starts_with("xoxs-"))
        && trimmed.len() >= 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    if (trimmed.starts_with("AKIA") || trimmed.starts_with("ASIA"))
        && trimmed.len() == 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return true;
    }
    if trimmed.starts_with("AIza")
        && trimmed.len() >= 32
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    // JWT: three base64url segments starting with `eyJ`.
    if trimmed.starts_with("eyJ") {
        let mut parts = trimmed.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if h.len() >= 10
                && p.len() >= 10
                && s.len() >= 10
                && [h, p, s].iter().all(|seg| {
                    seg.chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                })
            {
                return true;
            }
        }
    }
    false
}

fn is_token_delimiter(c: char) -> bool {
    !c.is_ascii()
        || c.is_ascii_whitespace()
        || matches!(
            c,
            '=' | ':'
                | '@'
                | '"'
                | '\''
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | ','
                | ';'
                | '`'
                | '<'
                | '>'
                | '?'
                | '&'
        )
}

fn redact_known_token_prefixes(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut seg_start: Option<usize> = None;

    let flush_segment = |out: &mut String, segment: &str| {
        if is_known_secret_token(segment) {
            let prefix_len = segment.find(|c: char| c != '.').unwrap_or(0);
            let suffix_start = segment
                .rfind(|c: char| c != '.')
                .map_or(segment.len(), |idx| {
                    idx + segment[idx..].chars().next().map_or(1, char::len_utf8)
                });
            if prefix_len < suffix_start {
                out.push_str(&segment[..prefix_len]);
                out.push_str("[REDACTED]");
                out.push_str(&segment[suffix_start..]);
            } else {
                out.push_str("[REDACTED]");
            }
        } else {
            out.push_str(segment);
        }
    };

    for (idx, ch) in line.char_indices() {
        if is_token_delimiter(ch) {
            if let Some(start) = seg_start.take() {
                flush_segment(&mut out, &line[start..idx]);
            }
            out.push(ch);
        } else if seg_start.is_none() {
            seg_start = Some(idx);
        }
    }
    if let Some(start) = seg_start {
        flush_segment(&mut out, &line[start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_flags_escaped_quotes_short_values_and_cookies_do_not_leak_to_context() {
        let sample = r#"密码：canary，保留说明。口令是"canary here" 普通文本
测试密钥=canary；test
Authorization: Bearer   canary
cookie: key=canary; two=canary
run --api-key canary --password "more \"canary\" data" --verbose
https://user:pin@example.test
{"access_token":"foo\"canary","path":"src/file.rs"}
密码：{{cliora-secret:11111111-1111-4111-8111-111111111111}}"#;
        for output in [sanitize_export_text(sample), sanitize_fts_text(sample)] {
            assert!(!output.contains("canary"), "{output}");
            assert!(!output.contains("pin"), "{output}");
            for wanted in [
                "保留说明",
                "普通文本",
                "；test",
                "--verbose",
                "src/file.rs",
                "@example.test",
            ] {
                assert!(output.contains(wanted), "{output}");
            }
        }
        assert!(sanitize_export_text(sample)
            .contains("{{cliora-secret:11111111-1111-4111-8111-111111111111}}"));
        assert!(!sanitize_fts_text(sample).contains("11111111"));
    }
}
