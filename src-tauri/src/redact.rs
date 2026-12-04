//! Credentials never written to disk: the same shapes as src/shared/history.ts,
//! used for shell history imported from files (live commands are redacted in
//! the renderer before they arrive).

use regex::Regex;
use std::sync::OnceLock;

pub const REDACTED: &str = "‹redacted›";

struct Patterns {
    literals: Vec<Regex>,
    bearer: Regex,
    assign: Regex,
}

fn patterns() -> &'static Patterns {
    static P: OnceLock<Patterns> = OnceLock::new();
    P.get_or_init(|| {
        let literals = [
            r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            r"\bgh[pousr]_[A-Za-z0-9]{36,}\b",
            r"\bgithub_pat_[A-Za-z0-9_]{22,}\b",
            r"\bglpat-[A-Za-z0-9_-]{20,}\b",
            r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b",
            r"\b[rs]k_live_[A-Za-z0-9]{20,}\b",
            r"\bnpm_[A-Za-z0-9]{36}\b",
            r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b",
            r"\bAIza[0-9A-Za-z_-]{35}\b",
            r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
            r"\b(?:eyJ[A-Za-z0-9_-]{10,}\.){2}[A-Za-z0-9_-]{10,}\b",
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect();

        // Redact Bearer tokens (e.g. `Authorization: Bearer <token>` or standalone `Bearer <token>`).
        let bearer = Regex::new(r#"(?i)(\bBearer\s+)(["']?)([^\s"']{4,})(["']?)"#).unwrap();

        // Key/value and flag assignments (`password=`, `passwd=`, `secret=`, `token=`, `api_key=`,
        // `access_key=`, `authorization:`, `auth=`). Intentionally excludes `pwd` so commands like
        // `pwd /tmp` or `PWD=/home/user` are never falsely redacted, and requires `=` or `:` for
        // `auth`/`authorization` so `gh auth status` is untouched.
        let assign = Regex::new(
            r#"(?i)((?:(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*\s*(?:=|:|\s)\s*|\b(?:authorization|auth)\s*(?:=|:)\s*)(?:(?:Bearer|Basic)\s+)?)(["']?)([^\s"']{4,})(["']?)"#,
        )
        .unwrap();

        Patterns { literals, bearer, assign }
    })
}

pub fn redact(text: &str) -> String {
    let p = patterns();
    let mut out = text.to_string();
    for re in &p.literals {
        out = re.replace_all(&out, REDACTED).into_owned();
    }
    let repl = format!("${{1}}${{2}}{REDACTED}${{4}}");
    out = p.bearer.replace_all(&out, repl.as_str()).into_owned();
    p.assign.replace_all(&out, repl.as_str()).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets() {
        assert_eq!(redact("export TOKEN=abcd1234"), format!("export TOKEN={REDACTED}"));
        assert_eq!(redact("password=secret123"), format!("password={REDACTED}"));
        assert_eq!(redact("passwd=hunter2"), format!("passwd={REDACTED}"));
        assert_eq!(redact("secret=topsecret"), format!("secret={REDACTED}"));
        assert_eq!(redact("OPENAI_API_KEY=abcd1234efgh"), format!("OPENAI_API_KEY={REDACTED}"));
        assert_eq!(
            redact("curl -H 'x' --password \"hunter22\""),
            format!("curl -H 'x' --password \"{REDACTED}\"")
        );
        assert_eq!(
            redact("curl -H \"Authorization: Bearer my_secret_token_123\""),
            format!("curl -H \"Authorization: Bearer {REDACTED}\"")
        );
        assert_eq!(
            redact("curl -H 'Authorization: Basic dXNlcjpwYXNz'"),
            format!("curl -H 'Authorization: Basic {REDACTED}'")
        );
        // Provider tokens: AWS, GitHub, OpenAI, Anthropic, JWT
        assert!(redact("key AKIAABCDEFGHIJKLMNOP end").contains(REDACTED));
        assert_eq!(
            redact("ghp_1234567890abcdefghijklmnopqrstuvwxyz"),
            REDACTED
        );
        assert_eq!(
            redact("sk-proj-1234567890abcdefghijklmnop"),
            REDACTED
        );
        assert_eq!(
            redact("sk-ant-api03-1234567890abcdefghijklmnop"),
            REDACTED
        );
        let fake_jwt = format!(
            "{}.{}.{}",
            "eyJhbGciOiJIUzI1NiJ9",
            "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
            "synthetic_test_signature_0123456789"
        );
        assert_eq!(redact(&fake_jwt), REDACTED);
    }

    #[test]
    fn no_false_positives_for_pwd_and_normal_commands() {
        assert_eq!(redact("pwd /tmp"), "pwd /tmp");
        assert_eq!(redact("pwd -P"), "pwd -P");
        assert_eq!(redact("PWD=/home/user/project"), "PWD=/home/user/project");
        assert_eq!(redact("gh auth status"), "gh auth status");
        assert_eq!(redact("ls -la"), "ls -la");
    }
}
