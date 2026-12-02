use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredRevEntry {
    pub target: String,
    pub user_name: Option<String>,
    pub last_written: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CredRevResponse {
    pub entries: Vec<CredRevEntry>,
}

pub fn filetime_to_decimal(low: u32, high: u32) -> String {
    (((high as u64) << 32) | (low as u64)).to_string()
}

pub fn matches_suffix(target: &str, suffix: &str) -> bool {
    if suffix.is_empty() || target.len() < suffix.len() {
        return false;
    }
    let start = target.len() - suffix.len();
    target.is_char_boundary(start) && target[start..].eq_ignore_ascii_case(suffix)
}

pub fn normalize_entries(mut entries: Vec<CredRevEntry>) -> CredRevResponse {
    entries.sort_by(|a, b| {
        a.target
            .cmp(&b.target)
            .then_with(|| a.user_name.cmp(&b.user_name))
            .then_with(|| a.last_written.cmp(&b.last_written))
    });
    CredRevResponse { entries }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_full_64bit_filetime_without_precision_loss() {
        // 2026-12-02 FILETIME exceeds JS Number.MAX_SAFE_INTEGER (2^53 - 1).
        let ticks: u64 = 134_092_416_000_000_123;
        let low = (ticks & 0xffff_ffff) as u32;
        let high = (ticks >> 32) as u32;
        assert_eq!(filetime_to_decimal(low, high), "134092416000000123");
    }

    #[test]
    fn matches_target_suffix_case_insensitively() {
        assert!(matches_suffix("cli|abc123.Codex Auth", ".Codex Auth"));
        assert!(matches_suffix("cli|abc123.codex auth", ".Codex Auth"));
        assert!(!matches_suffix("gemini:antigravity", ".Codex Auth"));
        assert!(!matches_suffix("short", ".Codex Auth"));
        assert!(!matches_suffix("abc", ""));
    }

    #[test]
    fn normalizes_order_and_serializes_only_metadata_fields() {
        let resp = normalize_entries(vec![
            CredRevEntry {
                target: "b.Codex Auth".to_string(),
                user_name: Some("user-b".to_string()),
                last_written: "200".to_string(),
            },
            CredRevEntry {
                target: "a.Codex Auth".to_string(),
                user_name: None,
                last_written: "100".to_string(),
            },
        ]);
        let json: serde_json::Value = serde_json::to_value(&resp).expect("serialize");
        let entries = json["entries"].as_array().expect("entries array");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["target"], "a.Codex Auth");
        assert_eq!(entries[1]["target"], "b.Codex Auth");
        for entry in entries {
            let obj = entry.as_object().expect("entry object");
            let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
            keys.sort_unstable();
            assert_eq!(keys, vec!["lastWritten", "target", "userName"]);
        }
    }
}
