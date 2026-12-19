//! Select the first usable value. Each dialect owns its field names and precedence.
use serde_json::Value;

pub(super) fn str_any<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .find(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_title_does_not_hide_the_actual_step() {
        let entry = serde_json::json!({"title":"  ", "step":" Verify ", "subject":"later"});
        assert_eq!(str_any(&entry, &["content", "title", "step", "subject"]), Some("Verify"));
        assert_eq!(str_any(&entry, &["title", "missing"]), None);
    }
}
