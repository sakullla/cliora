use super::*;

fn codes(text: &str, dir: &str) -> Vec<&'static str> {
    analyze(text, dir).issues.iter().map(|issue| issue.code).collect()
}

fn skill(fields: &str) -> String {
    format!("---\n{fields}\n---\n# Body\n")
}

#[test]
fn skill_manifest_parsing_and_optional_fields() {
    let folded = analyze("---\nname: pdf\ndescription: >\n  Extract PDF text\n  and fill forms.\n---\nbody\n", "pdf");
    assert_eq!(folded.description, "Extract PDF text and fill forms.");
    assert!(folded.issues.is_empty() && folded.body_line == 6);
    assert_eq!(analyze("---\nname: pdf\ndescription: |\n  one\n  two\n---\n", "pdf").description, "one\ntwo");

    let quoted = analyze("---\r\nname: \"pdf\"\r\ndescription: \"Say \\\"hi\\\"\\tnow\"\r\nlicense: 'it''s MIT'\r\n---\r\nbody\r\n", "pdf");
    assert_eq!(quoted.description, "Say \"hi\"\tnow");
    assert_eq!(quoted.license.as_deref(), Some("it's MIT"));

    let colon = analyze(&skill("name: pdf\ndescription: Use this skill when: the user asks about PDFs"), "pdf");
    assert_eq!(colon.description, "Use this skill when: the user asks about PDFs");
    assert!(colon.issues.is_empty());

    assert_eq!(codes("# just markdown\n", "lark-apps"), ["frontmatter_missing"]);
    assert_eq!(codes("---\nname: [unclosed\ndescription: x\n---\nbody\n", "x"), ["yaml_invalid"]);
    assert_eq!(codes("---\nname: x\n", "x"), ["yaml_invalid"]);
    assert_eq!(codes("---\n- a\n- b\n---\n", "x"), ["yaml_invalid"]);

    let full = analyze(&skill("name: pdf-processing\ndescription: Extract PDFs.\nlicense: Apache-2.0\ncompatibility: Requires git\nmetadata:\n  author: example-org\n  version: \"1.0\"\nallowed-tools: Bash(git:*)  Read\ndisable-model-invocation: true"), "pdf-processing");
    assert!(full.issues.is_empty());
    assert_eq!(full.allowed_tools, ["Bash(git:*)", "Read"]);
    assert_eq!(full.extra, vec![ManifestField { key: "disable-model-invocation".into(), value: "true".into() }]);
}

#[test]
fn skill_manifest_validation_rules() {
    assert!(valid_name("pdf-processing") && valid_name("a") && valid_name(&"a".repeat(64)));
    assert!(!valid_name("") && !valid_name(&"a".repeat(65)) && !valid_name("a_b") && !valid_name("é"));
    for name in ["PDF-Processing", "-pdf", "pdf--processing"] {
        assert_eq!(codes(&skill(&format!("name: {name}\ndescription: d")), name), ["name_invalid"]);
    }
    assert_eq!(codes(&skill("name: pdf"), "pdf"), ["description_missing"]);
    assert_eq!(codes(&skill("description: d"), "pdf"), ["name_missing"]);
    assert_eq!(codes(&skill("name: other\ndescription: d"), "pdf"), ["name_mismatch"]);
    assert_eq!(codes("---\nname: other-name\ndescription:\n---\n# page\n", "crud-page"), ["name_mismatch", "description_missing"]);
    assert_eq!(analyze(&skill(&format!("name: pdf\ndescription: {}", "d".repeat(1025))), "pdf").issues, vec![SkillIssue { code: "description_too_long", limit: Some(1024), actual: Some(1025) }]);
    assert_eq!(codes(&skill("name: pdf\ndescription: d\nmetadata:\n  version: 1.0"), "pdf"), ["metadata_invalid"]);
    assert_eq!(analyze(&format!("---\nname: pdf\ndescription: d\n---\n{}", "line\n".repeat(497)), "pdf").issues, vec![SkillIssue { code: "too_many_lines", limit: Some(500), actual: Some(501) }]);
}
