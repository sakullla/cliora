//! Group by archive, independently verify every selected package, and keep
//! only the first changed package's diff in a bulk response. Other previews
//! are read on demand when the user selects an update.
use super::*;

pub(super) fn fetch(
    pkg: &SkillPackage,
    etag: Option<&str>,
    enforce_public_https: bool,
) -> Result<DownloadOutcome, String> {
    if pkg.source_kind == "https_zip" {
        let url = pkg.source.split('#').next().unwrap_or_default();
        return match fetch_archive_url(url, etag, enforce_public_https)? {
            (304, etag, _) => Ok(DownloadOutcome::NotModified { etag }),
            (200..=299, etag, bytes) => Ok(DownloadOutcome::Modified {
                bytes,
                etag,
                resolved_ref: String::new(),
            }),
            (status, _, _) => Err(format!("远程 ZIP 返回 HTTP {status}")),
        };
    }
    download_github_archive(&github_spec_from_package(pkg)?, etag)
}

enum Archive {
    Same(Option<String>),
    Modified {
        files: BTreeMap<String, Vec<u8>>,
        etag: Option<String>,
        resolved_ref: String,
    },
}

impl Archive {
    fn read(pkg: &SkillPackage, reply: DownloadOutcome) -> Result<Self, String> {
        match reply {
            DownloadOutcome::NotModified { etag } => Ok(Self::Same(etag)),
            DownloadOutcome::Modified {
                bytes,
                etag,
                resolved_ref,
            } => {
                let files = skills::zip_files(bytes)?;
                let files = if pkg.source_kind == "https_zip" {
                    files
                } else {
                    strip_single_top_dir(files)
                };
                Ok(Self::Modified {
                    files,
                    etag,
                    resolved_ref,
                })
            }
        }
    }

    fn check(
        &self,
        db: &Database,
        pkg: &SkillPackage,
        preview: bool,
    ) -> Result<SkillUpdateCheck, String> {
        let checked_at = now_secs();
        let (etag, candidate) = match self {
            Self::Same(etag) => (etag.clone().or_else(|| pkg.upstream_etag.clone()), None),
            Self::Modified {
                files,
                etag,
                resolved_ref,
            } => {
                let candidate = if pkg.source_kind == "https_zip" {
                    let (base, root) = pkg.source.split_once('#').unwrap_or((&pkg.source, ""));
                    let prefix = format!("{root}/");
                    let selected = files
                        .iter()
                        .filter(|(path, _)| root.is_empty() || path.starts_with(&prefix))
                        .map(|(path, contents)| (path.clone(), contents.clone()))
                        .collect();
                    skills::candidate_from_zip_files(
                        base,
                        root.to_owned(),
                        selected,
                        SkillUpstreamMeta::https_zip(etag.clone(), Some(checked_at)),
                    )?
                } else {
                    let spec = github_spec_from_package(pkg)?;
                    github_candidate(
                        &spec,
                        resolved_ref,
                        etag.clone(),
                        &pkg.source_kind,
                        Some(pkg.upstream_subpath.as_deref().unwrap_or("")),
                        files,
                    )?
                };
                if candidate.name != pkg.name {
                    return Err("上游技能名称已变化，请重新导入".into());
                }
                (
                    etag.clone(),
                    (candidate.digest != pkg.digest).then_some(candidate),
                )
            }
        };
        // A new ETag describes the local files only when their digest matched.
        let saved_etag = if candidate.is_some() {
            None
        } else {
            etag.as_deref()
        };
        skills::update_last_checked(db, pkg, checked_at, saved_etag)?;
        let diff = if preview {
            candidate
                .as_ref()
                .map(|item| skills::preview_candidate(db, item))
                .transpose()?
        } else {
            None
        };
        if diff
            .as_ref()
            .is_some_and(|item| item.existing_digest.as_deref() != Some(pkg.digest.as_str()))
        {
            return Err("技能在比较期间已变化，请重新检查".into());
        }
        Ok(SkillUpdateCheck {
            package_id: pkg.id.clone(),
            name: pkg.name.clone(),
            status: if candidate.is_some() {
                "update_available"
            } else {
                "up_to_date"
            },
            current_digest: pkg.digest.clone(),
            upstream_digest: Some(
                candidate
                    .map(|item| item.digest)
                    .unwrap_or_else(|| pkg.digest.clone()),
            ),
            upstream_etag: etag,
            preview: diff,
            error: None,
            checked_at,
        })
    }
}

fn failed(pkg: &SkillPackage, status: &'static str, message: String) -> SkillUpdateCheck {
    SkillUpdateCheck {
        package_id: pkg.id.clone(),
        name: pkg.name.clone(),
        status,
        current_digest: pkg.digest.clone(),
        upstream_digest: None,
        upstream_etag: pkg.upstream_etag.clone(),
        preview: None,
        error: Some(message),
        checked_at: now_secs(),
    }
}

pub(super) fn check_archive(
    db: &Database,
    pkg: &SkillPackage,
    reply: DownloadOutcome,
) -> Result<SkillUpdateCheck, String> {
    Archive::read(pkg, reply)?.check(db, pkg, true)
}

fn tracked(pkg: &SkillPackage) -> bool {
    matches!(
        pkg.source_kind.as_str(),
        "github" | "registry" | "public_index" | "https_zip"
    )
}

pub fn check_skill_updates(db: &Database, package_id: &str) -> Result<SkillUpdateCheck, String> {
    let (pkg, _) = skills::package(db, package_id)?;
    if !tracked(&pkg) {
        return Ok(failed(
            &pkg,
            "unsupported_source",
            "本地来源的 Skill 无远程上游".into(),
        ));
    }
    Ok(fetch(&pkg, pkg.upstream_etag.as_deref(), true)
        .and_then(|response| check_archive(db, &pkg, response))
        .unwrap_or_else(|message| failed(&pkg, "error", message)))
}

fn grouped_checks(
    db: &Database,
    packages: &[SkillPackage],
    mut download: impl FnMut(&SkillPackage, Option<&str>) -> Result<DownloadOutcome, String>,
) -> Vec<SkillUpdateCheck> {
    // One archive at a time bounds memory even for a large library.
    let mut groups = BTreeMap::new();
    for (index, pkg) in packages.iter().enumerate().filter(|(_, pkg)| tracked(pkg)) {
        let key = if pkg.source_kind == "https_zip" {
            (true, pkg.source.split('#').next(), None)
        } else {
            (
                false,
                pkg.upstream_repo.as_deref(),
                pkg.upstream_ref.as_deref(),
            )
        };
        groups.entry(key).or_insert_with(Vec::new).push(index);
    }
    let mut results = Vec::new();
    let mut need_preview = true;
    for indices in groups.into_values() {
        let first = &packages[indices[0]];
        let etag = first.upstream_etag.as_deref().filter(|tag| {
            indices
                .iter()
                .all(|&i| packages[i].upstream_etag.as_deref() == Some(tag))
        });
        let archive = download(first, etag).and_then(|response| Archive::read(first, response));
        for index in indices {
            let pkg = &packages[index];
            let report = archive
                .as_ref()
                .map_err(Clone::clone)
                .and_then(|archive| archive.check(db, pkg, need_preview))
                .unwrap_or_else(|error| failed(pkg, "error", error));
            need_preview &= report.preview.is_none();
            results.push((index, report));
        }
    }
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, report)| report).collect()
}

pub fn check_all_skill_updates(db: &Database) -> Result<Vec<SkillUpdateCheck>, String> {
    let packages = skills::list(db)?;
    Ok(grouped_checks(db, &packages, |pkg, etag| {
        fetch(pkg, etag, true)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resources::skill_remote::tests::make_zip;

    #[test]
    fn bulk_checks_share_downloads_keep_only_one_diff_and_reject_stale_metadata() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let spec = parse_github_source("demo/skills@main").unwrap();
        let original = make_zip(&[
            (
                "src/a/SKILL.md",
                b"---\nname: a\ndescription: A\n---\nA",
                None,
            ),
            (
                "src/b/SKILL.md",
                b"---\nname: b\ndescription: B\n---\nB",
                None,
            ),
            (
                "src/c/SKILL.md",
                b"---\nname: c\ndescription: C\n---\nC",
                None,
            ),
        ]);
        for (root, kind, ref_name) in [
            ("a", "public_index", "main"),
            ("b", "github", "main"),
            ("c", "registry", "staging"),
        ] {
            let item = build_github_candidate_from_zip_bytes(
                &spec,
                ref_name,
                Some("old".into()),
                kind,
                Some(root),
                original.clone(),
            )
            .unwrap();
            skills::save_candidate(&db, item, None, None).unwrap();
        }
        let mut calls = Vec::new();
        let packages = skills::list(&db).unwrap();
        let results = grouped_checks(&db, &packages, |pkg, etag| {
            calls.push(pkg.name.clone());
            assert_eq!(etag, Some("old"));
            if pkg.upstream_ref.as_deref() == Some("staging") {
                return Err("offline".into());
            }
            Ok(DownloadOutcome::Modified {
                bytes: make_zip(&[
                    (
                        "src/a/SKILL.md",
                        b"---\nname: a\ndescription: A2\n---\nA",
                        None,
                    ),
                    (
                        "src/b/SKILL.md",
                        b"---\nname: b\ndescription: B2\n---\nB",
                        None,
                    ),
                ]),
                etag: Some("v2".into()),
                resolved_ref: "main".into(),
            })
        });
        assert_eq!(calls, ["a", "c"]);
        assert_eq!(
            results.iter().map(|item| item.status).collect::<Vec<_>>(),
            ["update_available", "update_available", "error"]
        );
        assert!(results[0].preview.is_some() && results[1].preview.is_none());
        assert_eq!(results[2].error.as_deref(), Some("offline"));
        let pending = skills::list(&db).unwrap();
        assert!(pending
            .iter()
            .all(|pkg| pkg.upstream_etag.as_deref() == Some("old")));
        skills::update_last_checked(&db, &pending[0], now_secs(), Some("new")).unwrap();
        assert!(skills::update_last_checked(&db, &pending[0], now_secs(), Some("stale")).is_err());
        let mixed = skills::list(&db).unwrap();
        let results = grouped_checks(&db, &mixed[..2], |_, etag| {
            assert!(etag.is_none());
            Ok(DownloadOutcome::Modified {
                bytes: original.clone(),
                etag: Some("shared".into()),
                resolved_ref: "main".into(),
            })
        });
        assert!(results.iter().all(|result| result.status == "up_to_date"));
    }
}
