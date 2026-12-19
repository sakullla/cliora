use super::*;
#[cfg(test)]
use std::collections::BTreeMap;
pub struct Registry {
    entries: Vec<&'static dyn CliAdapter>,
    #[cfg(test)]
    pub(crate) fixture_installations: BTreeMap<String, Vec<crate::native::adapter::Installation>>,
}

impl Registry {
    pub fn builtins() -> Self {
        Self {
            entries: vec![
                &CODEX,
                &CLAUDE,
                &GROK,
                &PI,
                &OPENCODE,
                &ZCODE,
                &qoder_cn::QODER_CN,
                &KIMI_CODE,
                &DEEPSEEK,
                &CODEBUDDY,
                &MIMO_CODE,
                &CLINE,
                &DEVIN,
                &COMMAND_CODE,
                &ANTIGRAVITY,
                &KIRO,
                &CURSOR,
                &MINIMAX_CODE,
                &OMP,
                &COPILOT,
                &GOOSE,
            ],
            #[cfg(test)]
            fixture_installations: BTreeMap::new(),
        }
    }

    pub fn with_adapters(entries: Vec<&'static dyn CliAdapter>) -> Result<Self, String> {
        let mut ids = std::collections::HashSet::new();
        for entry in &entries {
            if entry.id().is_empty() || !ids.insert(entry.id()) {
                return Err("CLI 适配器 ID 为空或重复".into());
            }
        }
        Ok(Self {
            entries,
            #[cfg(test)]
            fixture_installations: BTreeMap::new(),
        })
    }

    #[cfg(test)]
    pub(crate) fn with_fixture_installation(self, id: &str, version: &str) -> Self {
        self.with_fixture_installation_at(id, version, format!("fixture-cli/{id}"))
    }

    /// A fixture installation at a chosen path. A bridge that binds the selected
    /// installation runs it without a shell, and Windows refuses an
    /// extension-less entry as a script, so such a test names the native image.
    #[cfg(test)]
    pub(crate) fn with_fixture_installation_at(mut self, id: &str, version: &str, path: impl Into<String>) -> Self {
        assert!(
            self.get(id).is_some(),
            "fixture must reference a registered adapter"
        );
        self.fixture_installations.insert(
            id.into(),
            vec![crate::native::adapter::Installation {
                path: path.into(),
                version: Some(version.to_owned()),
                source: "test_fixture",
                status: "available",
                detail: None,
            }],
        );
        self
    }

    /// A registered CLI that probe cannot see. Tests use it instead of the developer PATH.
    #[cfg(test)]
    pub(crate) fn with_fixture_not_installed(mut self, id: &str) -> Self {
        assert!(
            self.get(id).is_some(),
            "fixture must reference a registered adapter"
        );
        self.fixture_installations.insert(id.into(), Vec::new());
        self
    }

    /// A selected installation whose version probe yielded nothing: models an
    /// install that is present but unverified for write-boundary tests.
    #[cfg(test)]
    pub(crate) fn with_fixture_unverified_installation(mut self, id: &str) -> Self {
        assert!(
            self.get(id).is_some(),
            "fixture must reference a registered adapter"
        );
        self.fixture_installations.insert(
            id.into(),
            vec![crate::native::adapter::Installation {
                path: format!("fixture-cli/{id}"),
                version: None,
                source: "test_fixture",
                status: "available",
                detail: None,
            }],
        );
        self
    }

    pub fn iter(&self) -> impl Iterator<Item = &'static dyn CliAdapter> + '_ {
        self.entries.iter().copied()
    }

    pub fn get(&self, id: &str) -> Option<&'static dyn CliAdapter> {
        self.entries.iter().copied().find(|entry| entry.id() == id)
    }

    pub fn descriptors(&self) -> Vec<AdapterDescriptor> {
        self.entries
            .iter()
            .map(|entry| entry.descriptor())
            .collect()
    }
}

#[cfg(test)]
#[path = "../../../tests/adapter/registry-additions.rs"]
mod registry_additions_tests;
#[cfg(test)]
#[path = "../../../tests/adapter/acp-agents.rs"]
mod acp_tests;
