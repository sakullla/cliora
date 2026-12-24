use super::{agent_call, shell_quote, RemoteTarget};
use crate::adapters::LaunchMode;

pub(crate) fn ensure(target: &RemoteTarget) -> Result<(), String> {
    let response = agent_call(target, "session.capabilities", &serde_json::json!({}), &[])
        .map_err(|err| format!("远端会话内核不可用：{err}"))?;
    if response.meta["version"].as_u64() != Some(1) {
        return Err("远端会话内核需要更新".into());
    }
    Ok(())
}

pub(crate) fn invoke(kind: &str, action: &str, id: &str, data: &[&str]) -> String {
    let mut line = format!(
        "\"$HOME/.cliora/agent/cliora-remote-agent\" --session {kind} {action} {}",
        shell_quote(id)
    );
    for value in data {
        line.push(' ');
        line.push_str(&shell_quote(value));
    }
    line
}

pub(crate) fn command(kind: &str, action: &str, id: &str, data: &[&str]) -> String {
    format!("exec {}", invoke(kind, action, id, data))
}

pub(crate) fn create(
    kind: &str,
    id: &str,
    tool: &str,
    directory: &str,
    mode: LaunchMode,
    line: &str,
) -> String {
    let mode = match mode {
        LaunchMode::Yolo => "yolo",
        LaunchMode::Normal => "normal",
    };
    command(kind, "create", id, &[tool, directory, mode, line])
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: String,
    pub kind: crate::launch::InteractionMode,
    pub tool_id: String,
    pub directory: String,
    pub mode: LaunchMode,
    pub native_id: Option<String>,
    pub started_at: u64,
    pub controlled: bool,
}

pub(crate) fn list(target: &RemoteTarget) -> Result<Vec<Entry>, String> {
    let response = agent_call(target, "session.list", &serde_json::json!({}), &[])
        .map_err(|err| err.to_string())?;
    serde_json::from_value(response.meta).map_err(|err| format!("远端会话目录无效：{err}"))
}

pub(crate) fn windows(action: &str, id: &str, args: &[&str]) -> Result<String, String> {
    use base64::Engine;
    let values: Vec<_> = ["terminal", action, id]
        .into_iter()
        .chain(args.iter().copied())
        .collect();
    let payload = base64::engine::general_purpose::STANDARD
        .encode(serde_json::to_vec(&values).map_err(|e| e.to_string())?);
    // An encoded script is interpreted identically by cmd.exe and PowerShell SSH hosts.
    let script=format!("$ErrorActionPreference='Stop';$d=Join-Path $env:LOCALAPPDATA 'Cliora/agent';$h=[IO.File]::ReadAllText((Join-Path $d 'current.sha256')).Trim();if($h -cnotmatch '^[0-9a-f]{{64}}$'){{exit 46}};& (Join-Path $d ('cliora-remote-agent-'+$h+'.exe')) --session-request '{payload}';exit $LASTEXITCODE");
    let encoded = base64::engine::general_purpose::STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let line =
        format!("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}");
    if line.len() > 7800 {
        return Err("启动参数超过 Windows OpenSSH 的命令长度".into());
    }
    Ok(line)
}
