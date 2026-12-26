//! Credentials never written to disk: the same shapes as src/shared/history.ts,
//! used for shell history imported from files and server-side defense-in-depth.

use regex::{Captures, Regex, Replacer};
use std::borrow::Cow;
use std::sync::OnceLock;

pub const REDACTED: &str = "‹redacted›";

struct Patterns {
    literals: Vec<Regex>,
    url_creds: Regex,
    url_repl: String,
    sshpass: Regex,
    curl_user: Regex,
    mysql_pass: Regex,
    redis_auth: Regex,
    archive_pass: Regex,
    openssl_cmd: Regex,
    openssl_pass: Regex,
    pwsh_secure_pre: Regex,
    pwsh_secure_post: Regex,
    bearer: Regex,
    assign: Regex,
}

fn apply_cow<'a, R: Replacer>(re: &Regex, text: Cow<'a, str>, rep: R) -> Cow<'a, str> {
    match re.replace_all(&text, rep) {
        Cow::Borrowed(_) => text,
        Cow::Owned(s) => Cow::Owned(s),
    }
}

/// Replaces capture groups `(prefix)(?:"..."|'...'|unquoted)` while preserving
/// the matched quote delimiters (double, single, or unquoted) without cloning
/// when nothing matches.
fn replace_quoted<'a>(re: &Regex, text: Cow<'a, str>) -> Cow<'a, str> {
    apply_cow(re, text, |caps: &Captures| {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        if caps.get(2).is_some() {
            format!("{prefix}\"{REDACTED}\"")
        } else if caps.get(3).is_some() {
            format!("{prefix}'{REDACTED}'")
        } else {
            format!("{prefix}{REDACTED}")
        }
    })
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
            r"\bhf_[A-Za-z0-9]{20,}\b",
            r"\bxai-[A-Za-z0-9_-]{20,}\b",
            r"\bgsk_[A-Za-z0-9]{20,}\b",
            r"\bpypi-[A-Za-z0-9_-]{20,}\b",
            r"\bdckr_pat_[A-Za-z0-9_-]{20,}\b",
            r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
            r"\b(?:eyJ[A-Za-z0-9_-]{10,}\.){2}[A-Za-z0-9_-]{10,}\b",
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect();

        // Inline URL credentials: scheme://user:pass@host -> scheme://user:‹redacted›@host
        let url_creds = Regex::new(
            r"(?i)(\b(?:https?|ftps?|postgres(?:ql)?|mysql|mariadb|rediss?|mongodb(?:\+srv)?|amqps?|mssql|ssh|socks5h?)://[^/\s:@]+:)([^/\s@]+)(@)",
        )
        .unwrap();

        // sshpass -p <pw> or sshpass -p<pw>
        let sshpass = Regex::new(
            r#"((?i:\bsshpass\b)[^\r\n;|&]*?[ \t]-p[ \t]*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))"#,
        )
        .unwrap();

        // curl -u user:pass / --user user:pass -> redact `:pass` only
        let curl_user = Regex::new(
            r#"((?i:\bcurl\b)[^\r\n;|&]*?[ \t](?:-u|--user)(?:=|[ \t]+))(?:"([^:\s"]+:)([^"\r\n]+)"|'([^:\s']+:)([^'\r\n]+)'|([^:\s"']+:)([^\s"';|&]+))"#,
        )
        .unwrap();

        // mysql/mysqldump/mariadb -p<pw> or -p <pw> (not bare `-p` before another `-flag` or EOL,
        // and not uppercase `-P <port>`).
        let mysql_pass = Regex::new(
            r#"((?i:\b(?:mysql|mysqldump|mariadb)\b)[^\r\n;|&]*?[ \t]-p[ \t]*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&-][^\s"';|&]*))"#,
        )
        .unwrap();

        // redis-cli -a <pw>
        let redis_auth = Regex::new(
            r#"((?i:\bredis-cli\b)[^\r\n;|&]*?[ \t]-a[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))"#,
        )
        .unwrap();

        // 7z/7za/7zr -p<pw> (attached only) and unzip -P <pw> (uppercase -P only)
        let archive_pass = Regex::new(
            r#"((?i:\b(?:7za?|7zr)\b)[^\r\n;|&]*?[ \t]-p|(?i:\bunzip\b)[^\r\n;|&]*?[ \t]-P[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))"#,
        )
        .unwrap();

        // openssl -pass pass:<pw> / -passin pass:<pw> / -passout pass:<pw>
        // Matched per openssl command segment so commands with both -passin and -passout redact both.
        let openssl_cmd = Regex::new(r"(?i)\bopenssl\b[^\r\n;|&]*").unwrap();
        let openssl_pass = Regex::new(
            r#"(?i)([ \t]-pass(?:in|out)?[ \t]+)(?:"pass:([^"\r\n]+)"|'pass:([^'\r\n]+)'|pass:([^\s"';|&]+))"#,
        )
        .unwrap();

        // PowerShell ConvertTo-SecureString '<pw>' -AsPlainText (and -String '<pw>', either arg order)
        let pwsh_secure_pre = Regex::new(
            r#"(?i)(\bConvertTo-SecureString\b(?:[ \t]+-String)?[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)')([^\r\n;|&]*?-AsPlainText\b)"#,
        )
        .unwrap();
        let pwsh_secure_post = Regex::new(
            r#"(?i)(\bConvertTo-SecureString\b[^\r\n;|&]*?-AsPlainText\b[^\r\n;|&]*?-String[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)')"#,
        )
        .unwrap();

        // Redact Bearer tokens (e.g. `Authorization: Bearer <token>` or standalone `Bearer <token>`).
        let bearer = Regex::new(
            r#"(?i)(\bBearer[ \t]+)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))"#,
        )
        .unwrap();

        // Key/value assignments and CLI secret flags (`--password val`, `-token val`, `password=`,
        // `TOKEN:`, `OPENAI_API_KEY="my secret"`, `authorization:`, `auth=`, `SSHPASS=`, `MYSQL_PWD=`,
        // `REDISCLI_AUTH=`). Requires key words to either be preceded by `-`/`--` (CLI flag) or
        // followed by `=`/`:` (assignment/header), so bare words like `gh secret list`, `npm token list`,
        // or `fix token parsing` are untouched.
        let assign = Regex::new(
            r#"(?i)((?:(?:^|[\s;|&(])-+(?:[\w-]*?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*)(?:[ \t]*(?:=|:)[ \t]*|[ \t]+)|(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*[ \t]*(?:=|:)[ \t]*|\b(?:authorization|auth)[ \t]*(?:=|:)[ \t]*|\b(?:SSHPASS|MYSQL_PWD|REDISCLI_AUTH)[ \t]*=[ \t]*)(?:(?:Bearer|Basic)[ \t]+)?)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))"#,
        )
        .unwrap();

        Patterns {
            literals,
            url_creds,
            url_repl: format!("${{1}}{REDACTED}${{3}}"),
            sshpass,
            curl_user,
            mysql_pass,
            redis_auth,
            archive_pass,
            openssl_cmd,
            openssl_pass,
            pwsh_secure_pre,
            pwsh_secure_post,
            bearer,
            assign,
        }
    })
}

fn redact_cow(text: &str) -> Cow<'_, str> {
    let p = patterns();
    let mut out = Cow::Borrowed(text);
    for re in &p.literals {
        out = apply_cow(re, out, REDACTED);
    }
    out = apply_cow(&p.url_creds, out, p.url_repl.as_str());
    out = replace_quoted(&p.sshpass, out);
    out = apply_cow(&p.curl_user, out, |caps: &Captures| {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        if let Some(u) = caps.get(2) {
            format!("{prefix}\"{}{REDACTED}\"", u.as_str())
        } else if let Some(u) = caps.get(4) {
            format!("{prefix}'{}{REDACTED}'", u.as_str())
        } else {
            let u = caps.get(6).map_or("", |m| m.as_str());
            format!("{prefix}{u}{REDACTED}")
        }
    });
    out = replace_quoted(&p.mysql_pass, out);
    out = replace_quoted(&p.redis_auth, out);
    out = replace_quoted(&p.archive_pass, out);
    out = apply_cow(&p.openssl_cmd, out, |seg: &Captures| {
        let seg_str = seg.get(0).map_or("", |m| m.as_str());
        p.openssl_pass
            .replace_all(seg_str, |caps: &Captures| {
                let prefix = caps.get(1).map_or("", |m| m.as_str());
                if caps.get(2).is_some() {
                    format!("{prefix}\"pass:{REDACTED}\"")
                } else if caps.get(3).is_some() {
                    format!("{prefix}'pass:{REDACTED}'")
                } else {
                    format!("{prefix}pass:{REDACTED}")
                }
            })
            .into_owned()
    });
    out = apply_cow(&p.pwsh_secure_pre, out, |caps: &Captures| {
        let prefix = caps.get(1).map_or("", |m| m.as_str());
        let suffix = caps.get(4).map_or("", |m| m.as_str());
        if caps.get(2).is_some() {
            format!("{prefix}\"{REDACTED}\"{suffix}")
        } else {
            format!("{prefix}'{REDACTED}'{suffix}")
        }
    });
    out = replace_quoted(&p.pwsh_secure_post, out);
    out = replace_quoted(&p.bearer, out);
    replace_quoted(&p.assign, out)
}

pub fn redact(text: &str) -> String {
    redact_cow(text).into_owned()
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
        // Provider tokens: AWS, GitHub, OpenAI, Anthropic, HuggingFace, xAI, Groq, PyPI, Docker, JWT
        assert!(redact("key AKIAABCDEFGHIJKLMNOP end").contains(REDACTED));
        assert_eq!(redact("ghp_1234567890abcdefghijklmnopqrstuvwxyz"), REDACTED);
        assert_eq!(redact("sk-proj-1234567890abcdefghijklmnop"), REDACTED);
        assert_eq!(redact("sk-ant-api03-1234567890abcdefghijklmnop"), REDACTED);
        assert_eq!(redact(&format!("hf_{}", "a".repeat(24))), REDACTED);
        assert_eq!(redact(&format!("xai-{}", "b".repeat(24))), REDACTED);
        assert_eq!(redact(&format!("gsk_{}", "c".repeat(24))), REDACTED);
        assert_eq!(redact(&format!("pypi-{}", "d".repeat(24))), REDACTED);
        assert_eq!(redact(&format!("dckr_pat_{}", "e".repeat(24))), REDACTED);
        let fake_jwt = format!(
            "{}.{}.{}",
            "eyJhbGciOiJIUzI1NiJ9",
            "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
            "synthetic_test_signature_0123456789"
        );
        assert_eq!(redact(&fake_jwt), REDACTED);
    }

    #[test]
    fn cli_passwords_url_creds_and_pwsh_secure_string() {
        // sshpass & SSHPASS
        assert_eq!(
            redact("sshpass -p hunter2 ssh deploy@10.0.0.1"),
            format!("sshpass -p {REDACTED} ssh deploy@10.0.0.1")
        );
        assert_eq!(
            redact("sshpass -phunter2 ssh deploy@10.0.0.1"),
            format!("sshpass -p{REDACTED} ssh deploy@10.0.0.1")
        );
        assert_eq!(
            redact("sshpass -p 's3cr3t!pw' scp a.txt host:/tmp"),
            format!("sshpass -p '{REDACTED}' scp a.txt host:/tmp")
        );
        assert_eq!(
            redact("SSHPASS=mysecret sshpass -e ssh host"),
            format!("SSHPASS={REDACTED} sshpass -e ssh host")
        );

        // Inline URL credentials
        assert_eq!(
            redact("psql postgresql://admin:s3cr3t@db.internal:5432/prod"),
            format!("psql postgresql://admin:{REDACTED}@db.internal:5432/prod")
        );
        assert_eq!(
            redact("git clone https://alice:gh_pass123@github.com/org/repo.git"),
            format!("git clone https://alice:{REDACTED}@github.com/org/repo.git")
        );
        assert_eq!(
            redact("redis-cli -u rediss://default:topsecret@cache.local:6379"),
            format!("redis-cli -u rediss://default:{REDACTED}@cache.local:6379")
        );

        // curl -u / --user
        assert_eq!(
            redact("curl -u alice:s3cr3t https://api.example.com"),
            format!("curl -u alice:{REDACTED} https://api.example.com")
        );
        assert_eq!(
            redact("curl --user \"alice:s3cr3t\" https://api.example.com"),
            format!("curl --user \"alice:{REDACTED}\" https://api.example.com")
        );
        assert_eq!(
            redact("curl --user='alice:s3cr3t' https://api.example.com"),
            format!("curl --user='alice:{REDACTED}' https://api.example.com")
        );

        // mysql / mysqldump / mariadb & MYSQL_PWD
        assert_eq!(
            redact("mysql -u root -psecret123 mydb"),
            format!("mysql -u root -p{REDACTED} mydb")
        );
        assert_eq!(
            redact("mysql -u root -p secret123 mydb"),
            format!("mysql -u root -p {REDACTED} mydb")
        );
        assert_eq!(
            redact("mysqldump -u admin -p\"p@ss\" mydb > dump.sql"),
            format!("mysqldump -u admin -p\"{REDACTED}\" mydb > dump.sql")
        );
        assert_eq!(
            redact("mariadb -u admin -p 'p@ss' mydb"),
            format!("mariadb -u admin -p '{REDACTED}' mydb")
        );
        assert_eq!(
            redact("mysql -u root -p\"my-pass\" mydb"),
            format!("mysql -u root -p\"{REDACTED}\" mydb")
        );
        assert_eq!(
            redact("mysql -u root -p'my-pass' mydb"),
            format!("mysql -u root -p'{REDACTED}' mydb")
        );
        assert_eq!(
            redact("mysql -u root -pmy-pass mydb"),
            format!("mysql -u root -p{REDACTED} mydb")
        );
        assert_eq!(
            redact("password=\"my secret pass\""),
            format!("password=\"{REDACTED}\"")
        );
        assert_eq!(
            redact("OPENAI_API_KEY=\"my secret\""),
            format!("OPENAI_API_KEY=\"{REDACTED}\"")
        );
        assert_eq!(
            redact("TOKEN: abcd1234"),
            format!("TOKEN: {REDACTED}")
        );
        assert_eq!(
            redact("tool --password hunter2 -token abcdef"),
            format!("tool --password {REDACTED} -token {REDACTED}")
        );
        assert_eq!(
            redact("ConvertTo-SecureString -AsPlainText -String 'pw'"),
            format!("ConvertTo-SecureString -AsPlainText -String '{REDACTED}'")
        );
        assert_eq!(
            redact("MYSQL_PWD=rootpass mysql -u root"),
            format!("MYSQL_PWD={REDACTED} mysql -u root")
        );

        // redis-cli & REDISCLI_AUTH
        assert_eq!(
            redact("redis-cli -h 127.0.0.1 -a myredispass PING"),
            format!("redis-cli -h 127.0.0.1 -a {REDACTED} PING")
        );
        assert_eq!(
            redact("REDISCLI_AUTH=myredispass redis-cli PING"),
            format!("REDISCLI_AUTH={REDACTED} redis-cli PING")
        );

        // 7z / 7za / 7zr & unzip
        assert_eq!(
            redact("7z x -pmyarchivepw secret.7z"),
            format!("7z x -p{REDACTED} secret.7z")
        );
        assert_eq!(
            redact("7za a -p\"my pw\" out.7z dir/"),
            format!("7za a -p\"{REDACTED}\" out.7z dir/")
        );
        assert_eq!(
            redact("7zr e -p'abc123' a.7z"),
            format!("7zr e -p'{REDACTED}' a.7z")
        );
        assert_eq!(
            redact("unzip -P zippass secret.zip"),
            format!("unzip -P {REDACTED} secret.zip")
        );

        // openssl -pass / -passin / -passout
        assert_eq!(
            redact("openssl enc -aes-256-cbc -pass pass:mysecret -in a -out b"),
            format!("openssl enc -aes-256-cbc -pass pass:{REDACTED} -in a -out b")
        );
        assert_eq!(
            redact("openssl rsa -passin pass:oldpass -passout pass:newpass -in k.pem"),
            format!("openssl rsa -passin pass:{REDACTED} -passout pass:{REDACTED} -in k.pem")
        );

        // PowerShell ConvertTo-SecureString -AsPlainText
        assert_eq!(
            redact("ConvertTo-SecureString 'P@ssw0rd!' -AsPlainText -Force"),
            format!("ConvertTo-SecureString '{REDACTED}' -AsPlainText -Force")
        );
        assert_eq!(
            redact("ConvertTo-SecureString -String \"My Secret\" -AsPlainText -Force"),
            format!("ConvertTo-SecureString -String \"{REDACTED}\" -AsPlainText -Force")
        );
        assert_eq!(
            redact("ConvertTo-SecureString -AsPlainText -Force -String 'OtherOrder'"),
            format!("ConvertTo-SecureString -AsPlainText -Force -String '{REDACTED}'")
        );

        // Idempotency: redacting an already-redacted string produces the exact same string.
        let once = redact("sshpass -p hunter2 curl -u alice:pw https://bob:xyz@host/p");
        assert_eq!(redact(&once), once);
    }

    #[test]
    fn no_false_positives_for_pwd_and_normal_commands() {
        assert_eq!(redact("pwd /tmp"), "pwd /tmp");
        assert_eq!(redact("pwd -P"), "pwd -P");
        assert_eq!(redact("PWD=/home/user/project"), "PWD=/home/user/project");
        assert_eq!(redact("gh auth status"), "gh auth status");
        assert_eq!(redact("gh secret list"), "gh secret list");
        assert_eq!(redact("npm token list"), "npm token list");
        assert_eq!(
            redact("git commit -m \"fix token parsing\""),
            "git commit -m \"fix token parsing\""
        );
        assert_eq!(redact("ls -la"), "ls -la");
        assert_eq!(redact("mkdir -p src/components/ui"), "mkdir -p src/components/ui");
        assert_eq!(redact("git add -p src/main.rs"), "git add -p src/main.rs");
        assert_eq!(redact("lsof -p 1234"), "lsof -p 1234");
        assert_eq!(redact("mysql -u root -p --host=db"), "mysql -u root -p --host=db");
        assert_eq!(redact("mysql -u root -p"), "mysql -u root -p");
        assert_eq!(redact("mysql -u root -P 3306 mydb"), "mysql -u root -P 3306 mydb");
        assert_eq!(redact("mysql -u root -p\necho done"), "mysql -u root -p\necho done");
        assert_eq!(redact("sshpass -p\necho done"), "sshpass -p\necho done");
        assert_eq!(redact("redis-cli -a\necho done"), "redis-cli -a\necho done");
        assert_eq!(redact("unzip -p archive.zip README.md"), "unzip -p archive.zip README.md");
        assert_eq!(redact("unzip -P\necho done"), "unzip -P\necho done");
        assert_eq!(redact("7z x -p archive.7z"), "7z x -p archive.7z");
        assert_eq!(redact("curl -u alice https://api.example.com"), "curl -u alice https://api.example.com");
        assert_eq!(redact("openssl rsa -passin env:MY_KEY -in k.pem"), "openssl rsa -passin env:MY_KEY -in k.pem");
        assert_eq!(
            redact("ConvertTo-SecureString '01000000d08c9ddf'"),
            "ConvertTo-SecureString '01000000d08c9ddf'"
        );
    }

    #[test]
    fn clean_strings_are_zero_copy() {
        assert!(matches!(redact_cow("git status"), Cow::Borrowed(_)));
        assert!(matches!(redact_cow("gh secret list"), Cow::Borrowed(_)));
        assert!(matches!(redact_cow("mysql -u root -P 3306 mydb"), Cow::Borrowed(_)));
        assert!(matches!(redact_cow("password=secret123"), Cow::Owned(_)));
    }
}
