//! Codex starts its shell tools with a second environment policy. A variable in
//! the PTY alone is lost under core inheritance. Set only the selected public
//! entries for this invocation, without changing the user's config or widening
//! inheritance. Codex still applies its final allowlist and reserved-key checks.

pub(super) fn arguments(entries: &[(&str, &str)]) -> Vec<String> {
    let mut args = Vec::new();
    for &(name, value) in entries {
        // Even a plain entry with a credential-like name stays off the process
        // command line. The ordinary environment still reaches Codex itself.
        let upper = name.to_ascii_uppercase();
        if upper.split('_').any(|part| {
            matches!(
                part,
                "KEY"
                    | "TOKEN"
                    | "SECRET"
                    | "PASSWORD"
                    | "PASSWD"
                    | "CREDENTIAL"
                    | "AUTH"
                    | "COOKIE"
                    | "BEARER"
                    | "APIKEY"
                    | "PRIVATE"
            )
        }) {
            continue;
        }
        // -c parses the RHS as TOML. Quote even numbers, booleans and empty
        // strings. JSON string escapes are also valid TOML basic string escapes.
        let quoted = serde_json::Value::String(value.to_owned())
            .to_string()
            .replace('\u{7f}', "\\u007F");
        args.push("-c".to_owned());
        args.push(format!("shell_environment_policy.set.{name}={quoted}"));
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::CliAdapter;

    #[test]
    fn explicit_shell_entries_preserve_string_types_and_do_not_change_inheritance() {
        let entries = [
            ("EXAMPLE_STAGE", "staging"),
            ("NUMBER", "001"),
            ("BOOL", "true"),
            ("EMPTY", ""),
            ("TEXT", "a=b\n\"quote\"\\path\t试验\u{7f}"),
        ];
        let args = super::super::Codex.terminal_environment_args(&entries);
        assert_eq!(args.len(), entries.len() * 2);
        let (pairs, remainder) = args.as_chunks::<2>();
        assert!(remainder.is_empty());
        for ((key, value), pair) in entries.iter().zip(pairs) {
            assert_eq!(pair[0], "-c");
            let table: toml::Table = toml::from_str(&pair[1]).unwrap();
            assert_eq!(
                table["shell_environment_policy"]["set"][*key].as_str(),
                Some(*value)
            );
            assert_eq!(
                table["shell_environment_policy"].as_table().unwrap().len(),
                1
            );
        }
    }

    #[test]
    fn credentials_and_empty_selections_do_not_generate_shell_flags() {
        assert!(arguments(&[]).is_empty());
        for key in [
            "ACCESS_TOKEN",
            "api_key",
            "DB_PASSWORD",
            "app_secret",
            "COOKIE",
        ] {
            assert!(arguments(&[(key, "synthetic")]).is_empty());
        }
    }
}
