//! One bounded download and extraction per selection, scoped to one preview
//! or commit. Confirmation always reads the upstream again and checks both
//! digests. No repository contents survive in a background cache.
use super::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedSkill {
    subpath: String,
    expected_new: String,
    expected_existing: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOutcome {
    package: Option<SkillPackage>,
    error: Option<String>,
}

fn selected_candidates(
    spec: &GitHubSkillSource,
    paths: &[&str],
    outcome: DownloadOutcome,
) -> Result<Vec<Candidate>, String> {
    let DownloadOutcome::Modified {
        bytes,
        etag,
        resolved_ref,
    } = outcome
    else {
        return Err("未获取到远程仓库归档内容".into());
    };
    let files = strip_single_top_dir(skills::zip_files(bytes)?);
    let mut names = std::collections::HashSet::new();
    let mut candidates = Vec::with_capacity(paths.len());
    for &path in paths {
        if spec
            .subpath
            .as_deref()
            .is_some_and(|root| path != root && !path.starts_with(&format!("{root}/")))
        {
            return Err("选中的技能不在扫描范围内，请重新扫描".into());
        }
        let candidate = github_candidate(
            spec,
            &resolved_ref,
            etag.clone(),
            "github",
            Some(path),
            &files,
        )?;
        if !names.insert(candidate.name.clone()) {
            return Err(format!(
                "已选技能中存在同名包 {}，请分别导入",
                candidate.name
            ));
        }
        candidates.push(candidate);
    }
    Ok(candidates)
}

fn download_selection(source: &str, paths: &[&str]) -> Result<Vec<Candidate>, String> {
    if paths.is_empty() || paths.len() > MAX_FILES {
        return Err("请选择有效数量的 Skills 包".into());
    }
    let spec = parse_github_source(source)?;
    let outcome = download_github_archive(&spec, None)?;
    selected_candidates(&spec, paths, outcome)
}

pub fn preview_github_selection(
    db: &Database,
    source: &str,
    subpaths: &[String],
) -> Result<Vec<SkillImportPreview>, String> {
    let paths = subpaths.iter().map(String::as_str).collect::<Vec<_>>();
    let candidates = download_selection(source, &paths)?;
    candidates
        .iter()
        .map(|candidate| skills::preview_candidate(db, candidate))
        .collect()
}

pub fn import_github_selection(
    db: &Database,
    source: &str,
    selections: &[SelectedSkill],
) -> Result<Vec<ImportOutcome>, String> {
    let paths = selections
        .iter()
        .map(|entry| entry.subpath.as_str())
        .collect::<Vec<_>>();
    let candidates = download_selection(source, &paths)?;
    Ok(commit_selection(db, candidates, selections))
}

fn commit_selection(
    db: &Database,
    candidates: Vec<Candidate>,
    selections: &[SelectedSkill],
) -> Vec<ImportOutcome> {
    candidates
        .into_iter()
        .zip(selections)
        .map(|(candidate, entry)| {
            match skills::save_candidate(
                db,
                candidate,
                Some(&entry.expected_new),
                entry.expected_existing.as_deref(),
            ) {
                Ok(package) => ImportOutcome {
                    package: Some(package),
                    error: None,
                },
                Err(error) => ImportOutcome {
                    package: None,
                    error: Some(error),
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resources::skill_remote::tests::make_zip;

    #[test]
    fn one_archive_preserves_selection_order_and_checks_each_digest_before_saving() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let spec = parse_github_source("demo/skills@release/x#group").unwrap();
        let make = || DownloadOutcome::Modified {
            bytes: make_zip(&[
                (
                    "src/group/a/SKILL.md",
                    b"---\nname: a\ndescription: A\n---\nA",
                    None,
                ),
                (
                    "src/group/b/SKILL.md",
                    b"---\nname: b\ndescription: B\n---\nB",
                    None,
                ),
                ("src/group/b/note.txt", b"only b", None),
                (
                    "src/other/c/SKILL.md",
                    b"---\nname: c\ndescription: C\n---\nC",
                    None,
                ),
            ]),
            etag: None,
            resolved_ref: "release/x".into(),
        };
        assert!(selected_candidates(&spec, &["other/c"], make()).is_err());
        assert!(selected_candidates(&spec, &["group/a", "group/a"], make()).is_err());
        let candidates = selected_candidates(&spec, &["group/b", "group/a"], make()).unwrap();
        assert_eq!(candidates[0].files.len(), 2);
        assert_eq!(candidates[1].files.len(), 1);
        let items = [
            SelectedSkill {
                subpath: "group/b".into(),
                expected_new: candidates[0].digest.clone(),
                expected_existing: None,
            },
            SelectedSkill {
                subpath: "group/a".into(),
                expected_new: "stale".into(),
                expected_existing: None,
            },
        ];
        let result = commit_selection(&db, candidates, &items);
        assert_eq!(result[0].package.as_ref().unwrap().name, "b");
        assert!(result[1].error.is_some());
        assert_eq!(skills::list(&db).unwrap().len(), 1);
    }

    #[test]
    fn reject_parent_segments_and_backslash_paths_even_inside_the_archive() {
        for name in [
            "src/sub/../SKILL.md",
            "src\\other\\SKILL.md",
            "src/D:/SKILL.md",
        ] {
            assert!(skills::zip_files(make_zip(&[(name, b"ignored", None)])).is_err());
        }
    }
}
