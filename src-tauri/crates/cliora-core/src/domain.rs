use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Identifiers are stable across installs, migrations and IPC. The presentation names can change.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliId {
    Codex,
    ClaudeCode,
    Grok,
    Pi,
    OpenCode,
}

impl CliId {
    pub const ALL: [CliId; 5] = [
        CliId::Codex,
        CliId::ClaudeCode,
        CliId::Grok,
        CliId::Pi,
        CliId::OpenCode,
    ];

    pub fn name(self) -> &'static str {
        match self {
            CliId::Codex => "Codex",
            CliId::ClaudeCode => "Claude Code",
            CliId::Grok => "Grok",
            CliId::Pi => "Pi",
            CliId::OpenCode => "OpenCode",
        }
    }

    pub fn stable_id(self) -> &'static str {
        match self {
            CliId::Codex => "codex",
            CliId::ClaudeCode => "claude_code",
            CliId::Grok => "grok",
            CliId::Pi => "pi",
            CliId::OpenCode => "open_code",
        }
    }

    pub fn from_stable_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.stable_id() == id)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    System,
    Light,
    Dark,
}

fn default_true() -> bool {
    true
}

fn default_dnd_start() -> String {
    "22:00".to_owned()
}

fn default_dnd_end() -> String {
    "08:00".to_owned()
}

fn default_shortcut() -> String {
    "CmdOrCtrl+Shift+U".to_owned()
}

fn default_quota_low_threshold_pct() -> u8 {
    20
}

/// Saved notification policy. Every field has a default so an older preferences
/// record opens without a migration; the wire type keeps unknown fields out.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPreferences {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub needs_you: bool,
    #[serde(default = "default_true")]
    pub failure: bool,
    #[serde(default)]
    pub completed: bool,
    #[serde(default = "default_true")]
    pub sound: bool,
    #[serde(default)]
    pub dnd_enabled: bool,
    #[serde(default = "default_dnd_start")]
    pub dnd_start: String,
    #[serde(default = "default_dnd_end")]
    pub dnd_end: String,
    #[serde(default = "default_true")]
    pub shortcut_enabled: bool,
    #[serde(default = "default_shortcut")]
    pub shortcut: String,
    #[serde(default = "default_true")]
    pub quota_alerts_enabled: bool,
    #[serde(default = "default_quota_low_threshold_pct")]
    pub quota_low_threshold_pct: u8,
    #[serde(default = "default_true")]
    pub quota_depletion_alert: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_cost_budget_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_cost_budget_usd: Option<f64>,
}

impl Default for NotificationPreferences {
    fn default() -> Self {
        Self {
            enabled: true,
            needs_you: true,
            failure: true,
            completed: false,
            sound: true,
            dnd_enabled: false,
            dnd_start: default_dnd_start(),
            dnd_end: default_dnd_end(),
            shortcut_enabled: true,
            shortcut: default_shortcut(),
            quota_alerts_enabled: true,
            quota_low_threshold_pct: default_quota_low_threshold_pct(),
            quota_depletion_alert: true,
            daily_cost_budget_usd: None,
            monthly_cost_budget_usd: None,
        }
    }
}

impl NotificationPreferences {
    /// Validates the fields that are read as time windows or registered as a
    /// global shortcut. The shortcut grammar itself is checked by the caller,
    /// which owns the plugin type.
    pub fn validate(&self) -> Result<(), String> {
        valid_hhmm(&self.dnd_start).then_some(()).ok_or_else(|| "免打扰开始时间格式应为 HH:MM".to_owned())?;
        valid_hhmm(&self.dnd_end).then_some(()).ok_or_else(|| "免打扰结束时间格式应为 HH:MM".to_owned())?;
        if self.shortcut.trim().is_empty() {
            return Err("全局快捷键不能为空；不需要时可以关闭".to_owned());
        }
        if self.shortcut.len() > 80 {
            return Err("全局快捷键过长".to_owned());
        }
        if self.quota_low_threshold_pct > 100 {
            return Err("低余量提醒阈值应在 0 到 100 之间".to_owned());
        }
        if let Some(budget) = self.daily_cost_budget_usd {
            if !budget.is_finite() || budget <= 0.0 {
                return Err("日估算预算上限必须为大于 0 的有限数值".to_owned());
            }
        }
        if let Some(budget) = self.monthly_cost_budget_usd {
            if !budget.is_finite() || budget <= 0.0 {
                return Err("月估算预算上限必须为大于 0 的有限数值".to_owned());
            }
        }
        Ok(())
    }
}

fn valid_hhmm(value: &str) -> bool {
    let Some((hour, minute)) = value.split_once(':') else {
        return false;
    };
    hour.len() == 2 && minute.len() == 2
        && hour.parse::<u32>().is_ok_and(|hour| hour < 24)
        && minute.parse::<u32>().is_ok_and(|minute| minute < 60)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(from = "PreferencesWire", into = "PreferencesWire")]
pub struct Preferences {
    pub schema_version: u32,
    pub managed_tools: Vec<CliId>,
    pub theme: Theme,
    pub tool_icons: BTreeMap<String, String>,
    /// Interface language mirrored to `cliora:language`. Absent until chosen.
    pub language: Option<String>,
    /// Remote SSH management is opt-in. Existing databases and browser mode
    /// must remain local-only until the user enables this preference.
    pub remote_ssh_enabled: bool,
    /// Agent teams start several sessions on their own and use quota quickly.
    /// They stay off, in old and new databases alike, until the user opts in.
    pub agent_teams_enabled: bool,
    /// Automatically recover teams that were active before an application restart.
    /// Stays off by default so restarts never consume tokens without explicit opt-in.
    pub agent_teams_auto_resume: bool,
    /// Out-of-window notifications, badge and tray policy. Defaults keep the
    /// feature on for waiting turns and failures.
    pub notifications: NotificationPreferences,
    /// Keep the system from idle sleep while an ACP turn is generating
    /// (`power`). On unless the user turns it off.
    pub keep_awake_while_generating: bool,
    /// Whether the user has completed or dismissed first-run onboarding.
    /// Legacy records without this field deserialize as `true` so existing
    /// users are not interrupted; brand-new databases default to `false`.
    pub onboarding_completed: bool,
    /// Future/absent adapters remain in the saved setting without entering
    /// the current five-tool UI or being silently dropped by another update.
    unknown_managed_tools: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct PreferencesWire {
    schema_version: u32,
    managed_tools: Vec<String>,
    theme: Theme,
    #[serde(default)]
    tool_icons: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    #[serde(default)]
    remote_ssh_enabled: bool,
    #[serde(default)]
    agent_teams_enabled: bool,
    #[serde(default)]
    agent_teams_auto_resume: bool,
    #[serde(default)]
    notifications: NotificationPreferences,
    #[serde(default = "default_true")]
    keep_awake_while_generating: bool,
    #[serde(default = "default_true")]
    onboarding_completed: bool,
}

impl From<PreferencesWire> for Preferences {
    fn from(wire: PreferencesWire) -> Self {
        let mut managed_tools = Vec::new();
        let mut unknown_managed_tools = Vec::new();
        for id in wire.managed_tools {
            if let Some(tool) = CliId::from_stable_id(&id) {
                if !managed_tools.contains(&tool) {
                    managed_tools.push(tool);
                }
            } else if !unknown_managed_tools.contains(&id) {
                unknown_managed_tools.push(id);
            }
        }
        Self {
            schema_version: wire.schema_version,
            managed_tools,
            theme: wire.theme,
            tool_icons: wire.tool_icons,
            language: wire
                .language
                .filter(|value| matches!(value.as_str(), "zh" | "en")),
            remote_ssh_enabled: wire.remote_ssh_enabled,
            agent_teams_enabled: wire.agent_teams_enabled,
            agent_teams_auto_resume: wire.agent_teams_auto_resume,
            notifications: wire.notifications,
            keep_awake_while_generating: wire.keep_awake_while_generating,
            onboarding_completed: wire.onboarding_completed,
            unknown_managed_tools,
        }
    }
}

impl From<Preferences> for PreferencesWire {
    fn from(preferences: Preferences) -> Self {
        let mut managed_tools: Vec<String> = preferences
            .managed_tools
            .into_iter()
            .map(|tool| tool.stable_id().to_owned())
            .collect();
        managed_tools.extend(preferences.unknown_managed_tools);
        Self {
            schema_version: preferences.schema_version,
            managed_tools,
            theme: preferences.theme,
            tool_icons: preferences.tool_icons,
            language: preferences.language,
            remote_ssh_enabled: preferences.remote_ssh_enabled,
            agent_teams_enabled: preferences.agent_teams_enabled,
            agent_teams_auto_resume: preferences.agent_teams_auto_resume,
            notifications: preferences.notifications,
            keep_awake_while_generating: preferences.keep_awake_while_generating,
            onboarding_completed: preferences.onboarding_completed,
        }
    }
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            schema_version: 1,
            managed_tools: CliId::ALL.to_vec(),
            theme: Theme::System,
            tool_icons: BTreeMap::new(),
            language: None,
            remote_ssh_enabled: false,
            agent_teams_enabled: false,
            agent_teams_auto_resume: false,
            notifications: NotificationPreferences::default(),
            keep_awake_while_generating: true,
            onboarding_completed: false,
            unknown_managed_tools: Vec::new(),
        }
    }
}

impl Preferences {
    pub fn unknown_managed_tools(&self) -> &[String] {
        &self.unknown_managed_tools
    }

    /// Enum-managed and registered adapters share one string-ID view for registry consumers.
    pub fn managed_tool_ids(&self) -> Vec<String> {
        self.managed_tools
            .iter()
            .map(|tool| tool.stable_id().to_owned())
            .chain(self.unknown_managed_tools.iter().cloned())
            .collect()
    }

    pub fn set_managed(&mut self, ids: &[CliId]) {
        self.managed_tools = CliId::ALL
            .into_iter()
            .filter(|id| ids.contains(id))
            .collect();
    }

    pub fn set_registered_managed(
        &mut self,
        ids: &[String],
        is_registered: impl Fn(&str) -> bool,
    ) -> Result<(), String> {
        if ids.iter().any(|id| !is_registered(id)) {
            return Err("不能管理未注册的 CLI 适配器".into());
        }
        self.managed_tools = CliId::ALL
            .into_iter()
            .filter(|tool| ids.iter().any(|id| id == tool.stable_id()))
            .collect();
        self.unknown_managed_tools.retain(|id| !is_registered(id));
        for id in ids {
            if CliId::from_stable_id(id).is_none() && !self.unknown_managed_tools.contains(id) {
                self.unknown_managed_tools.push(id.clone());
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ToolSummary {
    pub id: CliId,
    pub name: &'static str,
    /// T1 has not probed installations or read native files. No placeholder may imply success.
    pub installation: &'static str,
    pub configuration: &'static str,
}

#[derive(Clone, Debug, Serialize)]
pub struct Bootstrap {
    pub preferences: Preferences,
    pub tools: Vec<ToolSummary>,
}

impl Bootstrap {
    pub fn new(mut preferences: Preferences) -> Self {
        // The active UI only understands registered built-ins. The database
        // keeps unknown IDs; the adapter catalog exposes them read-only.
        preferences.unknown_managed_tools.clear();
        Self {
            preferences,
            tools: CliId::ALL
                .into_iter()
                .map(|id| ToolSummary {
                    id,
                    name: id.name(),
                    installation: "not_checked",
                    configuration: "not_checked",
                })
                .collect(),
        }
    }
}

/// Portable raster content only: device paths and remote image URLs never enter preferences.
pub fn valid_icon_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub fn valid_tool_icons(icons: &BTreeMap<String, String>) -> bool {
    use base64::Engine;
    icons.len() <= 100
        && icons.iter().all(|(id, data)| {
            valid_icon_id(id)
                && data.len() <= 180_000
                && [
                    "data:image/png;base64,",
                    "data:image/jpeg;base64,",
                    "data:image/webp;base64,",
                ]
                .iter()
                .any(|prefix| {
                    data.strip_prefix(prefix)
                        .and_then(|value| {
                            base64::engine::general_purpose::STANDARD.decode(value).ok()
                        })
                        .is_some_and(|bytes| {
                            bytes.len() <= 128 * 1024
                                && match *prefix {
                                    "data:image/png;base64," => {
                                        bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                                    }
                                    "data:image/jpeg;base64," => {
                                        bytes.starts_with(&[0xff, 0xd8, 0xff])
                                    }
                                    _ => {
                                        bytes.starts_with(b"RIFF")
                                            && bytes.get(8..12) == Some(b"WEBP")
                                    }
                                }
                        })
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_teams_are_off_until_the_user_opts_in() {
        assert!(!Preferences::default().agent_teams_enabled);
        assert!(!Preferences::default().agent_teams_auto_resume);
        let old = r#"{"schema_version":1,"managed_tools":["codex"],"theme":"dark","remote_ssh_enabled":true}"#;
        let mut preferences: Preferences = serde_json::from_str(old).unwrap();
        assert!(
            !preferences.agent_teams_enabled
                && !preferences.agent_teams_auto_resume
                && preferences.remote_ssh_enabled
        );
        preferences.agent_teams_enabled = true;
        preferences.agent_teams_auto_resume = true;
        let json = serde_json::to_string(&preferences).unwrap();
        assert!(json.contains(r#""agent_teams_enabled":true"#));
        assert!(json.contains(r#""agent_teams_auto_resume":true"#));
        assert_eq!(serde_json::from_str::<Preferences>(&json).unwrap(), preferences);
    }

    #[test]
    fn preferences_icons_managed_tools_and_notification_policy_contract() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII=";
        assert!(valid_tool_icons(&BTreeMap::from([("sixth_cli".into(), png.into())])));
        for value in [
            "C:/icons/icon.png",
            "https://example.com/logo.png",
            "data:image/svg+xml;base64,PHN2Zz4=",
            "data:image/png;base64,bm90LWFuLWltYWdl",
        ] {
            assert!(!valid_tool_icons(&BTreeMap::from([("codex".into(), value.into())])));
        }
        assert!(!valid_tool_icons(&BTreeMap::from([("../tool".into(), png.into())])));

        let old: Preferences = serde_json::from_str(
            r#"{"schema_version":1,"managed_tools":["codex"],"theme":"system"}"#,
        )
        .unwrap();
        assert!(old.tool_icons.is_empty());
        assert!(old.notifications.enabled && old.notifications.needs_you && old.notifications.failure && !old.notifications.completed);
        assert_eq!(old.notifications.shortcut, "CmdOrCtrl+Shift+U");
        assert_eq!(old.notifications.dnd_start, "22:00");
        assert!(old.keep_awake_while_generating && Preferences::default().keep_awake_while_generating);

        let mut off = old;
        off.keep_awake_while_generating = false;
        let stored = serde_json::to_string(&off).unwrap();
        assert!(!serde_json::from_str::<Preferences>(&stored).unwrap().keep_awake_while_generating);

        let mut policy = NotificationPreferences::default();
        assert!(policy.validate().is_ok());
        policy.dnd_start = "24:00".into();
        assert!(policy.validate().is_err());
        policy.dnd_start = "22:00".into();
        policy.shortcut = "  ".into();
        assert!(policy.validate().is_err());

        let mut preferences: Preferences = serde_json::from_str(
            r#"{"schema_version":1,"managed_tools":["codex","future_cli","missing_cli"],"theme":"system"}"#,
        ).unwrap();
        let registered = |id: &str| CliId::from_stable_id(id).is_some() || id == "future_cli";
        preferences.set_registered_managed(&["pi".into(), "future_cli".into()], registered).unwrap();
        assert_eq!(preferences.managed_tools, vec![CliId::Pi]);
        assert_eq!(preferences.unknown_managed_tools(), &["missing_cli", "future_cli"]);
        assert!(preferences.set_registered_managed(&["missing_cli".into()], registered).is_err());

        let mut p = Preferences::default();
        assert!(!p.onboarding_completed);
        p.set_managed(&[CliId::Grok, CliId::Codex, CliId::Grok]);
        assert_eq!(p.managed_tools, vec![CliId::Codex, CliId::Grok]);
        p.set_managed(&[]);
        assert!(p.managed_tools.is_empty());
    }

    #[test]
    fn quota_alert_preferences_and_onboarding_completed_backward_compatibility() {
        // Legacy JSON missing all new notification fields and onboarding_completed.
        let legacy: Preferences = serde_json::from_str(
            r#"{"schema_version":1,"managed_tools":["codex"],"theme":"light","notifications":{"enabled":true,"needsYou":false}}"#,
        )
        .unwrap();
        assert!(legacy.onboarding_completed, "legacy records default onboarding_completed to true");
        assert!(legacy.notifications.quota_alerts_enabled);
        assert_eq!(legacy.notifications.quota_low_threshold_pct, 20);
        assert!(legacy.notifications.quota_depletion_alert);
        assert_eq!(legacy.notifications.daily_cost_budget_usd, None);
        assert_eq!(legacy.notifications.monthly_cost_budget_usd, None);
        assert!(!legacy.notifications.needs_you);

        // Fresh Preferences defaults onboarding_completed to false and round-trips it.
        let mut fresh = Preferences::default();
        assert!(!fresh.onboarding_completed);
        fresh.notifications.quota_alerts_enabled = false;
        fresh.notifications.quota_low_threshold_pct = 15;
        fresh.notifications.quota_depletion_alert = false;
        fresh.notifications.daily_cost_budget_usd = Some(12.5);
        fresh.notifications.monthly_cost_budget_usd = Some(200.0);
        assert!(fresh.notifications.validate().is_ok());

        let json = serde_json::to_string(&fresh).unwrap();
        assert!(json.contains("\"quotaAlertsEnabled\":false"));
        assert!(json.contains("\"quotaLowThresholdPct\":15"));
        assert!(json.contains("\"quotaDepletionAlert\":false"));
        assert!(json.contains("\"dailyCostBudgetUsd\":12.5"));
        assert!(json.contains("\"monthlyCostBudgetUsd\":200.0"));
        assert!(json.contains("\"onboarding_completed\":false"));

        let decoded: Preferences = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, fresh);

        // Validation rejects out-of-range thresholds and non-positive/non-finite budgets.
        let mut bad = NotificationPreferences {
            quota_low_threshold_pct: 101,
            ..Default::default()
        };
        assert!(bad.validate().is_err());
        bad.quota_low_threshold_pct = 100;
        assert!(bad.validate().is_ok());

        for invalid_budget in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let p = NotificationPreferences {
                daily_cost_budget_usd: Some(invalid_budget),
                ..Default::default()
            };
            assert!(p.validate().is_err(), "expected invalid daily budget {invalid_budget}");

            let p = NotificationPreferences {
                monthly_cost_budget_usd: Some(invalid_budget),
                ..Default::default()
            };
            assert!(p.validate().is_err(), "expected invalid monthly budget {invalid_budget}");
        }
    }
}
