//! Desktop links use the OS default browser on Windows, macOS and Linux.
use std::path::Path;
use tauri_plugin_opener::OpenerExt;

fn validated_twiglane_workspace_url(value: &str) -> Result<String, String> {
    if value.len() > 16_384 || value.chars().any(|c| c.is_control() || c == ' ') || value.contains('#') {
        return Err("项目清单链接无效".into());
    }
    let query = value
        .strip_prefix("twiglane://workspace?")
        .or_else(|| value.strip_prefix("twiglane://workspace/?"))
        .ok_or_else(|| "项目清单链接无效".to_string())?;
    if query.contains('+') {
        return Err("项目清单链接无效".into());
    }
    let mut version = None;
    let mut path = None;
    let mut repository = None;
    for (key, val) in url::form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "v" if version.is_none() => version = Some(val.into_owned()),
            "file" if path.is_none() => path = Some(val.into_owned()),
            "repository" if repository.is_none() => repository = Some(val.into_owned()),
            "v" | "file" | "repository" => return Err("项目清单链接含重复参数".into()),
            // Keep outbound validation in step with the receiver: unknown keys are ignored.
            _ => {}
        }
    }
    // The receiver needs both the file and the member repository it should continue.
    let supported = version
        .as_deref()
        .and_then(|value| value.parse::<u32>().ok())
        .is_some_and(|value| value >= 2);
    if !supported {
        return Err("仅支持 v=2 及更新的项目清单链接，旧版项目链接请重新发起".into());
    }
    let path = path.ok_or_else(|| "项目清单链接缺少 file 参数".to_string())?;
    if !Path::new(&path).is_absolute() || path.chars().any(char::is_control) {
        return Err("项目清单链接需使用本机绝对路径".into());
    }
    let repository = repository.ok_or_else(|| "项目清单链接缺少 repository 参数".to_string())?;
    uuid::Uuid::parse_str(&repository)
        .map_err(|_| "项目清单链接里的 repository 不是有效仓库 ID".to_string())?;
    Ok(value.to_owned())
}

pub(crate) fn validated_url(value: &str) -> Result<String, String> {
    if value.starts_with("twiglane://") {
        return validated_twiglane_workspace_url(value);
    }
    if value.len() > 8192 || value.chars().any(char::is_control) {
        return Err("外部链接格式无效".into());
    }
    let url = url::Url::parse(value).map_err(|_| "外部链接格式无效")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅允许不含凭据的 HTTP/HTTPS 文档链接".into());
    }
    Ok(url.into())
}
pub(crate) fn open(app: &tauri::AppHandle, value: &str) -> Result<(), String> {
    let url = validated_url(value)?;
    let is_twiglane = url.starts_with("twiglane://");
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| {
            if is_twiglane {
                "无法打开 Twiglane，请确认已安装 Twiglane 或在 Twiglane 中手动打开清单文件".into()
            } else {
                "无法打开系统浏览器，请复制链接到浏览器打开".into()
            }
        })
}
