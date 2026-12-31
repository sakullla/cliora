use std::io::{BufWriter, Seek, Write};

use super::*;

const MAX_BATCH_EXPORT_SESSIONS: usize = 1_000;

fn ensure_not_in_native_session_dir(db: &Database, target: &Path) -> Result<(), String> {
    let native_sources: Vec<String> = db.with_read_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT DISTINCT source_path FROM history_sessions")
            .map_err(|error| error.to_string())?;
        let paths = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(paths)
    })?;
    let blocked = native_sources.iter().any(|path| {
        let raw = Path::new(path);
        let resolved = raw.canonicalize().unwrap_or_else(|_| PathBuf::from(path));
        if resolved.is_dir() {
            target.starts_with(&resolved)
        } else {
            resolved
                .parent()
                .map(|parent| {
                    parent
                        .canonicalize()
                        .unwrap_or_else(|_| parent.to_path_buf())
                })
                .is_some_and(|parent| target.starts_with(&parent))
        }
    });
    if blocked {
        return Err("不能导出到原生会话目录".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportedHistory {
    session: HistorySession,
    messages: Vec<HistoryMessage>,
    usage: Vec<UsageEvent>,
    resume_reason: Option<String>,
    totals: report::UsageTotals,
}

fn sanitize_detail_for_export(mut detail: HistoryDetail) -> ExportedHistory {
    use search::sanitize_export_text as clean;
    fn optional(value: &mut Option<String>) {
        if let Some(text) = value {
            *text = search::sanitize_export_text(text);
        }
    }
    let session = &mut detail.session;
    session.id = clean(&session.id);
    session.tool_id = clean(&session.tool_id);
    session.title = clean(&session.title);
    optional(&mut session.native_id);
    optional(&mut session.model);
    optional(&mut session.cwd);
    optional(&mut session.project_id);
    optional(&mut detail.resume_reason);
    for message in &mut detail.messages {
        message.id = clean(&message.id);
        message.role = clean(&message.role);
        message.text = clean(&message.text);
        optional(&mut message.skill_name);
    }
    for event in &mut detail.usage {
        event.id = clean(&event.id);
        optional(&mut event.model);
        if let Some(usage) = &mut event.native_usage {
            usage.unit = clean(&usage.unit);
        }
        for agent in &mut event.attributions {
            optional(&mut agent.name);
            optional(&mut agent.session_key);
        }
    }
    for usage in &mut detail.totals.native_usage {
        usage.unit = clean(&usage.unit);
    }
    ExportedHistory {
        session: detail.session,
        messages: detail.messages,
        usage: detail.usage,
        resume_reason: detail.resume_reason,
        totals: detail.totals,
    }
}

fn render_exported_markdown(exported: &ExportedHistory) -> String {
    let mut text = format!(
        "# {}\n\n工具：{}\n\n原生会话 ID：{}\n\n项目目录：{}\n\n",
        exported.session.title,
        exported.session.tool_id,
        exported.session.native_id.as_deref().unwrap_or("未知"),
        exported.session.cwd.as_deref().unwrap_or("未知")
    );
    if exported.session.partial || exported.session.stale {
        text.push_str("> 本地记录不完整或最近读取失败，以下内容仅为已索引部分。\n\n");
    }
    if exported.totals.usage_records > 0 {
        let token_note = if exported.totals.unknown_token_records == exported.totals.usage_records {
            "未知".into()
        } else {
            format!(
                "{}（另有 {} 条记录 token 未知）",
                exported.totals.total, exported.totals.unknown_token_records
            )
        };
        text.push_str(&format!("## 用量\n\nToken：{token_note}\n\n"));
        if let Some(cost) = exported.totals.native_cost_usd {
            text.push_str(&format!("CLI 原生费用：USD {cost}\n\n"));
        }
        for usage in &exported.totals.native_usage {
            let status = match usage.billable {
                Some(true) => "原生标记可计费",
                Some(false) => "原生标记未计费",
                None => "计费状态未知",
            };
            text.push_str(&format!(
                "- {}：{}；原始值：{}；{}；原始值未知记录：{}\n",
                usage.unit,
                usage.value,
                usage
                    .original_value
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "未知".into()),
                status,
                usage.unknown_original_records
            ));
        }
        if !exported.totals.native_usage.is_empty() {
            text.push_str("\n原生单位用量不表示余额或金额。\n\n");
        }
    }
    if exported
        .usage
        .iter()
        .any(|event| !event.attributions.is_empty())
    {
        text.push_str("## 归属\n\n");
        for event in &exported.usage {
            for attribution in &event.attributions {
                text.push_str(&format!("- 归属：{}\n", attribution_label(attribution)));
            }
        }
        text.push('\n');
    }
    for message in &exported.messages {
        text.push_str(&format!("## {}\n\n{}\n\n", message.role, message.text));
    }
    text
}

fn safe_export_filename(index: usize, title: &str, session_id: &str, ext: &str) -> String {
    let mut slug: String = title
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    let slug = slug.trim_matches('-');
    let slug: String = slug.chars().take(40).collect();
    let short_id: String = session_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let base = if slug.is_empty() {
        "session"
    } else {
        slug.as_str()
    };
    let id_suffix = if short_id.is_empty() {
        "item"
    } else {
        short_id.as_str()
    };
    format!("{:03}-{}-{}.{}", index + 1, base, id_suffix, ext)
}

type ExportWriter = BufWriter<tempfile::NamedTempFile>;

fn new_writer(target: &Path) -> Result<ExportWriter, String> {
    tempfile::NamedTempFile::new_in(target.parent().ok_or("请选择导出目录")?)
        .map(BufWriter::new)
        .map_err(export_error)
}

fn export_error(error: std::io::Error) -> String {
    format!("无法写入导出文件：{error}")
}

// The temporary file is private and on the same volume. Publish only after
// serialization and flushing succeeded, without a check-then-overwrite race.
fn publish(mut writer: ExportWriter, target: &Path) -> Result<(), String> {
    writer.flush().map_err(export_error)?;
    let temp = writer
        .into_inner()
        .map_err(|error| export_error(error.into_error()))?;
    temp.persist_noclobber(target)
        .map_err(|error| format!("导出只能创建新文件，不能覆盖现有文件：{}", error.error))?;
    Ok(())
}

fn write_session(
    writer: &mut ExportWriter,
    item: &ExportedHistory,
    format: &str,
) -> std::io::Result<()> {
    if format == "json" {
        serde_json::to_writer_pretty(writer, item)?;
    } else {
        writer.write_all(render_exported_markdown(item).as_bytes())?;
    }
    Ok(())
}

fn export_one(item: &ExportedHistory, format: &str, target: &Path) -> Result<(), String> {
    let mut writer = new_writer(target)?;
    write_session(&mut writer, item, format).map_err(export_error)?;
    publish(writer, target)
}

fn markdown_header(exported: usize, requested: usize) -> String {
    // Reserve the requested count's width so the final header can be filled
    // in without moving any transcripts, even if some sessions were skipped.
    let padding = requested.to_string().len() - exported.to_string().len();
    format!(
        "# 批量会话导出\n\n已导出：{exported} / {requested} 条会话{:padding$}\n\n",
        ""
    )
}

fn begin_batch(writer: &mut ExportWriter, format: &str, requested: usize) -> std::io::Result<()> {
    if format == "json" {
        write!(writer, "{{\n  \"exportedAt\": {},\n  \"format\": \"json\",\n  \"requestedCount\": {requested},\n  \"sessions\": [\n", now_ms())?;
    } else {
        writer.write_all(markdown_header(requested, requested).as_bytes())?;
    }
    Ok(())
}

fn end_batch(
    writer: &mut ExportWriter,
    format: &str,
    requested: usize,
    exported: usize,
    skipped: &[BatchExportSkippedItem],
) -> std::io::Result<()> {
    if format == "json" {
        write!(
            writer,
            "\n  ],\n  \"exportedCount\": {exported},\n  \"skipped\": "
        )?;
        serde_json::to_writer_pretty(&mut *writer, skipped)?;
        writer.write_all(b"\n}\n")?;
    } else if !skipped.is_empty() {
        writeln!(writer, "## 已跳过条目\n")?;
        for item in skipped {
            writeln!(writer, "- `{}`：{}", item.session_id, item.reason)?;
        }
        writer.rewind()?;
        writer.write_all(markdown_header(exported, requested).as_bytes())?;
    }
    Ok(())
}

pub fn export(db: &Database, id: &str, format: &str, destination: &Path) -> Result<String, String> {
    if !matches!(format, "markdown" | "json") {
        return Err("请选择 Markdown 或 JSON 格式".into());
    }
    if destination.file_name().is_none() || destination.is_dir() {
        return Err("请选择导出文件".into());
    }
    // A new file is required even when the chosen destination is an unindexed native source.
    let target = destination
        .parent()
        .ok_or("请选择导出目录")?
        .canonicalize()
        .map_err(|error| format!("导出目录不可用：{error}"))?
        .join(destination.file_name().ok_or("请选择导出文件")?);
    ensure_not_in_native_session_dir(db, &target)?;
    let exported = sanitize_detail_for_export(detail(db, id)?);
    export_one(&exported, format, &target)?;
    Ok(destination.display().to_string())
}

/// Batch export multiple selected history sessions to either:
/// - a new merged Markdown/JSON file (when `destination` does not exist yet), or
/// - an existing directory as individual Markdown/JSON files (when `destination` is a directory).
///
/// Corrupted or missing sessions are skipped and summarized in `BatchExportResult::skipped`.
/// Native session directories are strictly blocked, and plaintext credentials are redacted.
pub fn export_history_sessions_batch(
    db: &Database,
    ids: &[String],
    format: &str,
    destination: &Path,
) -> Result<BatchExportResult, String> {
    if !matches!(format, "markdown" | "json") {
        return Err("请选择 Markdown 或 JSON 格式".into());
    }
    let mut unique_ids = Vec::new();
    let mut seen = HashSet::new();
    for raw in ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            unique_ids.push(trimmed.to_owned());
        }
    }
    if unique_ids.is_empty() {
        return Err("请至少选择一条会话记录".into());
    }
    if unique_ids.len() > MAX_BATCH_EXPORT_SESSIONS {
        return Err(format!(
            "单次批量导出最多支持 {MAX_BATCH_EXPORT_SESSIONS} 条会话"
        ));
    }

    let is_dir_mode = match fs::symlink_metadata(destination) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("导出目标不能为符号链接".into());
            }
            if meta.is_dir() {
                true
            } else {
                return Err("导出只能创建新文件，不能覆盖现有文件".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => return Err(format!("导出路径不可用：{error}")),
    };

    let canonical_target = if is_dir_mode {
        destination
            .canonicalize()
            .map_err(|error| format!("导出目录不可用：{error}"))?
    } else {
        let file_name = destination.file_name().ok_or("请选择导出文件")?;
        let parent = destination
            .parent()
            .ok_or("请选择导出目录")?
            .canonicalize()
            .map_err(|error| format!("导出目录不可用：{error}"))?;
        parent.join(file_name)
    };
    ensure_not_in_native_session_dir(db, &canonical_target)?;

    let requested_count = unique_ids.len();
    let mut exported_count = 0;
    let mut skipped = Vec::new();
    let mut files = Vec::new();
    let mut merged: Option<ExportWriter> = None;
    let ext = if format == "json" { "json" } else { "md" };

    // Keep a single transcript in memory. Do not hold a read transaction
    // across filesystem writes or a batch of potentially very long sessions.
    for id in unique_ids {
        let item = match detail(db, &id) {
            Ok(item) => sanitize_detail_for_export(item),
            Err(reason) => {
                skipped.push(BatchExportSkippedItem {
                    session_id: search::sanitize_export_text(&id),
                    reason: search::sanitize_export_text(&reason),
                });
                continue;
            }
        };
        if is_dir_mode {
            let base =
                safe_export_filename(exported_count, &item.session.title, &item.session.id, ext);
            let mut candidate = canonical_target.join(&base);
            let mut suffix = 1usize;
            while candidate.exists() {
                let stem = base.trim_end_matches(&format!(".{ext}"));
                candidate = canonical_target.join(format!("{stem}-{suffix}.{ext}"));
                suffix += 1;
            }
            export_one(&item, format, &candidate)?;
            files.push(candidate.display().to_string());
        } else {
            let writer = match merged.as_mut() {
                Some(writer) => {
                    let separator = if format == "json" { ",\n" } else { "---\n\n" };
                    writer
                        .write_all(separator.as_bytes())
                        .map_err(export_error)?;
                    writer
                }
                None => {
                    let writer = merged.insert(new_writer(&canonical_target)?);
                    begin_batch(writer, format, requested_count).map_err(export_error)?;
                    writer
                }
            };
            write_session(writer, &item, format).map_err(export_error)?;
        }
        exported_count += 1;
    }

    if exported_count == 0 {
        return Err(format!(
            "所选 {requested_count} 条会话均损坏或不存在，未生成导出文件"
        ));
    }
    if let Some(mut writer) = merged {
        end_batch(
            &mut writer,
            format,
            requested_count,
            exported_count,
            &skipped,
        )
        .map_err(export_error)?;
        publish(writer, &canonical_target)?;
        files.push(destination.display().to_string());
    }

    Ok(BatchExportResult {
        destination: destination.display().to_string(),
        format: format.to_owned(),
        requested_count,
        exported_count,
        skipped,
        files,
    })
}
