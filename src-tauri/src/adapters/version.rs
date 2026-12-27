//! Tested releases are evidence, not exact version locks. Native responses are still validated.

/// Accepted native contract families. A release is accepted when it is not
/// explicitly excluded and at least one verified family matches, so several
/// verified major lines can coexist without pinning patch/minor releases.
#[derive(Clone, Debug)]
pub struct VersionPolicy {
    pub requirements: Vec<String>,
    pub excluded: &'static [&'static str],
}
impl VersionPolicy {
    /// Opt into a native contract family. For 0.x this is an empirical adapter
    /// policy, not a claim that SemVer guarantees pre-1.0 compatibility.
    pub fn same_major(tested: &str) -> Self {
        Self::same_majors(&[tested])
    }
    /// Opt into several independently verified major contract families. Each
    /// tested release only pins its own major line, so patch/minor updates on
    /// any accepted line stay accepted.
    pub fn same_majors(tested: &[&str]) -> Self {
        Self {
            requirements: tested
                .iter()
                .map(|tested| {
                    let version =
                        semver::Version::parse(tested).expect("adapter has a valid tested version");
                    format!(">={}.0.0, <{}.0.0", version.major, version.major + 1)
                })
                .collect(),
            excluded: &[],
        }
    }
    /// User-facing union of the accepted intervals, e.g.
    /// `">=1.0.0, <2.0.0 或 >=2.0.0, <3.0.0"`.
    pub fn accepted_text(&self) -> String {
        self.requirements.join(" 或 ")
    }
    pub fn accepts(&self, installed: &str) -> bool {
        let Ok(version) = semver::Version::parse(installed.trim().trim_start_matches('v')) else {
            return false;
        };
        if self.excluded.iter().any(|excluded| {
            semver::Version::parse(excluded).is_ok_and(|excluded| {
                excluded.major == version.major
                    && excluded.minor == version.minor
                    && excluded.patch == version.patch
                    && excluded.pre == version.pre
            })
        }) {
            return false;
        }
        self.requirements.iter().any(|requirement| {
            semver::VersionReq::parse(requirement)
                .is_ok_and(|requirement| requirement.matches(&version))
        })
    }
}
