import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  capOutput,
  formatByteSize,
  formatDurationMs,
  formatRelativeTime,
  formatShellName,
  isImportedEntry,
  isValidTimestamp,
  redact,
  REDACTED,
  shouldRemember,
  unescapeCommandLine
} from '../src/shared/history.ts'

test('633;E command lines decode the way VS Code escapes them', () => {
  assert.equal(unescapeCommandLine('printf "a\\x3bb\\\\n"'), 'printf "a;b\\n"')
  assert.equal(unescapeCommandLine('echo one\\x0aecho two'), 'echo one\necho two')
  assert.equal(unescapeCommandLine('plain'), 'plain')
})

// Fake credentials are assembled at run time, so the source holds nothing a
// secret scanner would take for a real one.
const fake = {
  github: ['gh', 'p_', 'x'.repeat(36)].join(''),
  aws: ['AK', 'IA', 'X'.repeat(16)].join(''),
  password: ['not', 'a', 'real', 'one'].join('-'),
  anthropic: ['sk', 'ant', 'y'.repeat(24)].join('-'),
  hf: ['hf', '_', 'a'.repeat(24)].join(''),
  xai: ['xai', '-', 'b'.repeat(24)].join(''),
  groq: ['gsk', '_', 'c'.repeat(24)].join(''),
  pypi: ['pypi', '-', 'd'.repeat(24)].join(''),
  docker: ['dckr', '_pat_', 'e'.repeat(24)].join(''),
  key: ['-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nzzz\n-----END OPENSSH ', 'PRIVATE KEY-----'].join('')
}

test('secrets are redacted in commands and output', () => {
  assert.equal(redact(`export GH=${fake.github}`), `export GH=${REDACTED}`)
  assert.equal(redact(`aws key ${fake.aws} here`), `aws key ${REDACTED} here`)
  assert.equal(redact(`mysql --${'pass'}word=${fake.password} -u root`), `mysql --password=${REDACTED} -u root`)
  assert.equal(redact(`API_KEY="${fake.anthropic}"`), `API_KEY="${REDACTED}"`)
  assert.equal(redact(`HF_TOKEN=${fake.hf}`), `HF_TOKEN=${REDACTED}`)
  assert.equal(redact(`echo ${fake.xai}`), `echo ${REDACTED}`)
  assert.equal(redact(`echo ${fake.groq}`), `echo ${REDACTED}`)
  assert.equal(redact(`echo ${fake.pypi}`), `echo ${REDACTED}`)
  assert.equal(redact(`echo ${fake.docker}`), `echo ${REDACTED}`)
  assert.match(redact(fake.key), new RegExp(REDACTED))
  assert.equal(redact('git status'), 'git status')
  assert.equal(redact('tokenizer.py passes'), 'tokenizer.py passes')
})

test('expanded CLI password, URL credential, and PowerShell secret redaction', () => {
  // sshpass & SSHPASS
  assert.equal(redact('sshpass -p hunter2 ssh deploy@10.0.0.1'), `sshpass -p ${REDACTED} ssh deploy@10.0.0.1`)
  assert.equal(redact('sshpass -phunter2 ssh deploy@10.0.0.1'), `sshpass -p${REDACTED} ssh deploy@10.0.0.1`)
  assert.equal(redact("sshpass -p 's3cr3t!' scp a.txt host:/tmp"), `sshpass -p '${REDACTED}' scp a.txt host:/tmp`)
  assert.equal(redact('SSHPASS=mysecret sshpass -e ssh host'), `SSHPASS=${REDACTED} sshpass -e ssh host`)

  // Inline URL credentials
  assert.equal(
    redact('psql postgresql://admin:s3cr3t@db.internal:5432/prod'),
    `psql postgresql://admin:${REDACTED}@db.internal:5432/prod`
  )
  assert.equal(
    redact('git clone https://alice:pass123@github.com/org/repo.git'),
    `git clone https://alice:${REDACTED}@github.com/org/repo.git`
  )
  assert.equal(
    redact('redis-cli -u rediss://default:topsecret@cache.local:6379'),
    `redis-cli -u rediss://default:${REDACTED}@cache.local:6379`
  )

  // curl -u / --user
  assert.equal(
    redact('curl -u alice:s3cr3t https://api.example.com'),
    `curl -u alice:${REDACTED} https://api.example.com`
  )
  assert.equal(
    redact('curl --user "alice:s3cr3t" https://api.example.com'),
    `curl --user "alice:${REDACTED}" https://api.example.com`
  )
  assert.equal(
    redact("curl --user='alice:s3cr3t' https://api.example.com"),
    `curl --user='alice:${REDACTED}' https://api.example.com`
  )

  // mysql / mysqldump / mariadb & MYSQL_PWD
  assert.equal(redact('mysql -u root -psecret123 mydb'), `mysql -u root -p${REDACTED} mydb`)
  assert.equal(redact('mysql -u root -p secret123 mydb'), `mysql -u root -p ${REDACTED} mydb`)
  assert.equal(redact('mysql -u root -p"my-pass"'), `mysql -u root -p"${REDACTED}"`)
  assert.equal(redact("mysql -u root -p'my-pass'"), `mysql -u root -p'${REDACTED}'`)
  assert.equal(redact('mysql -u root -pmy-pass mydb'), `mysql -u root -p${REDACTED} mydb`)
  assert.equal(redact('mysqldump -u admin -p"p@ss" mydb > dump.sql'), `mysqldump -u admin -p"${REDACTED}" mydb > dump.sql`)
  assert.equal(redact("mariadb -u admin -p 'p@ss' mydb"), `mariadb -u admin -p '${REDACTED}' mydb`)
  assert.equal(redact('MYSQL_PWD=rootpass mysql -u root'), `MYSQL_PWD=${REDACTED} mysql -u root`)

  // Quoted assignments with spaces & CLI secret flags
  assert.equal(redact('password="my secret pass"'), `password="${REDACTED}"`)
  assert.equal(redact('OPENAI_API_KEY="my secret"'), `OPENAI_API_KEY="${REDACTED}"`)
  assert.equal(redact('TOKEN: abcd1234'), `TOKEN: ${REDACTED}`)
  assert.equal(redact('cli --password hunter2 -token abcdef'), `cli --password ${REDACTED} -token ${REDACTED}`)

  // redis-cli & REDISCLI_AUTH
  assert.equal(redact('redis-cli -h 127.0.0.1 -a myredispass PING'), `redis-cli -h 127.0.0.1 -a ${REDACTED} PING`)
  assert.equal(redact('REDISCLI_AUTH=myredispass redis-cli PING'), `REDISCLI_AUTH=${REDACTED} redis-cli PING`)

  // 7z / 7za / 7zr & unzip
  assert.equal(redact('7z x -pmyarchivepw secret.7z'), `7z x -p${REDACTED} secret.7z`)
  assert.equal(redact('7za a -p"s3cr3t" out.7z dir/'), `7za a -p"${REDACTED}" out.7z dir/`)
  assert.equal(redact("7zr e -p'abc123' a.7z"), `7zr e -p'${REDACTED}' a.7z`)
  assert.equal(redact('unzip -P zippass secret.zip'), `unzip -P ${REDACTED} secret.zip`)

  // openssl -pass / -passin / -passout (multiple occurrences in same command segment)
  assert.equal(
    redact('openssl enc -aes-256-cbc -pass pass:mysecret -in a -out b'),
    `openssl enc -aes-256-cbc -pass pass:${REDACTED} -in a -out b`
  )
  assert.equal(
    redact('openssl rsa -passin pass:a -passout pass:b -in key.pem'),
    `openssl rsa -passin pass:${REDACTED} -passout pass:${REDACTED} -in key.pem`
  )

  // PowerShell ConvertTo-SecureString -AsPlainText (both arg orders)
  assert.equal(
    redact("ConvertTo-SecureString 'P@ssw0rd!' -AsPlainText -Force"),
    `ConvertTo-SecureString '${REDACTED}' -AsPlainText -Force`
  )
  assert.equal(
    redact('ConvertTo-SecureString -String "My Secret" -AsPlainText -Force'),
    `ConvertTo-SecureString -String "${REDACTED}" -AsPlainText -Force`
  )
  assert.equal(
    redact("ConvertTo-SecureString -AsPlainText -Force -String 'pw'"),
    `ConvertTo-SecureString -AsPlainText -Force -String '${REDACTED}'`
  )
  assert.equal(
    redact("ConvertTo-SecureString -AsPlainText -String 'pw'"),
    `ConvertTo-SecureString -AsPlainText -String '${REDACTED}'`
  )
})

test('no false positives for common flags, pwd, and bare mysql -p', () => {
  assert.equal(redact('pwd'), 'pwd')
  assert.equal(redact('pwd /tmp'), 'pwd /tmp')
  assert.equal(redact('PWD=/home/user/project'), 'PWD=/home/user/project')
  assert.equal(redact('gh auth status'), 'gh auth status')
  assert.equal(redact('gh secret list'), 'gh secret list')
  assert.equal(redact('npm token list'), 'npm token list')
  assert.equal(redact('git commit -m "fix token parsing"'), 'git commit -m "fix token parsing"')
  assert.equal(redact('mkdir -p src/components/ui'), 'mkdir -p src/components/ui')
  assert.equal(redact('git add -p src/main.rs'), 'git add -p src/main.rs')
  assert.equal(redact('lsof -p 1234'), 'lsof -p 1234')
  assert.equal(redact('mysql -u root -p --host=db'), 'mysql -u root -p --host=db')
  assert.equal(redact('mysql -u root -p'), 'mysql -u root -p')
  assert.equal(redact('mysql -u root -P 3306 mydb'), 'mysql -u root -P 3306 mydb')
  assert.equal(redact('mysql -u root -p\necho done'), 'mysql -u root -p\necho done')
  assert.equal(redact('sshpass -p\necho done'), 'sshpass -p\necho done')
  assert.equal(redact('redis-cli -a\necho done'), 'redis-cli -a\necho done')
  assert.equal(redact('unzip -p archive.zip README.md'), 'unzip -p archive.zip README.md')
  assert.equal(redact('unzip -P\necho done'), 'unzip -P\necho done')
  assert.equal(redact('7z x -p archive.7z'), '7z x -p archive.7z')
  assert.equal(redact('curl -u alice https://api.example.com'), 'curl -u alice https://api.example.com')
  assert.equal(redact('openssl rsa -passin env:MY_KEY -in k.pem'), 'openssl rsa -passin env:MY_KEY -in k.pem')
  assert.equal(redact("ConvertTo-SecureString '01000000d08c9ddf'"), "ConvertTo-SecureString '01000000d08c9ddf'")
})

test('long output keeps its start and its end', () => {
  const big = 'a'.repeat(1000) + 'MIDDLE' + 'z'.repeat(1000)
  const r = capOutput(big, 400)
  assert.ok(r.capped)
  assert.ok(r.text.startsWith('a'.repeat(200)))
  assert.ok(r.text.endsWith('z'.repeat(200)))
  assert.ok(!r.text.includes('MIDDLE'))
  assert.equal(capOutput('short').capped, false)
})

test('empty commands, leading-space commands, and pure comments are not remembered', () => {
  assert.equal(shouldRemember('ls'), true)
  assert.equal(shouldRemember(' ls'), false)
  assert.equal(shouldRemember('   '), false)
  assert.equal(shouldRemember('# On your local machine:'), false)
  assert.equal(shouldRemember('# first comment\n# second comment\n'), false)
  assert.equal(shouldRemember(':: batch comment'), false)
  assert.equal(shouldRemember('REM batch comment'), false)
  assert.equal(shouldRemember('rem'), false)
  assert.equal(shouldRemember('Remove-Item foo.txt'), true)
  assert.equal(shouldRemember('# step 1\ncargo test'), true)
  assert.equal(shouldRemember(':: setup\necho hello'), true)
})

test('timestamp, duration, shell, and byte-size formatting helpers', () => {
  // isValidTimestamp filters 0, null/undefined, NaN, and synthetic 1970 indices (< 1e11)
  assert.equal(isValidTimestamp(0), false)
  assert.equal(isValidTimestamp(42), false)
  assert.equal(isValidTimestamp(99_999_999_999), false)
  assert.equal(isValidTimestamp(null), false)
  assert.equal(isValidTimestamp(undefined), false)
  assert.equal(isValidTimestamp(Number.NaN), false)
  assert.equal(isValidTimestamp(100_000_000_000), true)
  assert.equal(isValidTimestamp(Date.now()), true)

  assert.equal(isImportedEntry({ session: 'imported' }), true)
  assert.equal(isImportedEntry({ session: 'abc-1' }), false)
  assert.equal(isImportedEntry(null), false)

  // formatRelativeTime returns empty string for invalid/1970 timestamps
  assert.equal(formatRelativeTime(0), '')
  assert.equal(formatRelativeTime(123), '')
  const now = 1_750_000_000_000
  assert.equal(formatRelativeTime(now - 10_000, now), 'just now')
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago')
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago')
  assert.equal(formatRelativeTime(now - 4 * 86400_000, now), '4d ago')

  // formatDurationMs
  assert.equal(formatDurationMs(0), '')
  assert.equal(formatDurationMs(-5), '')
  assert.equal(formatDurationMs(null), '')
  assert.equal(formatDurationMs(245), '245ms')
  assert.equal(formatDurationMs(1500), '1.5s')
  assert.equal(formatDurationMs(60_000), '1m')
  assert.equal(formatDurationMs(125_000), '2m 5s')
  assert.equal(formatDurationMs(3_600_000), '1h')
  assert.equal(formatDurationMs(3_900_000), '1h 5m')

  // formatShellName
  assert.equal(formatShellName(''), '')
  assert.equal(formatShellName(null), '')
  assert.equal(formatShellName('pwsh'), 'PowerShell')
  assert.equal(formatShellName('pwsh.exe'), 'PowerShell')
  assert.equal(formatShellName('powershell'), 'Windows PowerShell')
  assert.equal(formatShellName('bash'), 'Bash')
  assert.equal(formatShellName('git-bash'), 'Bash')
  assert.equal(formatShellName('zsh'), 'Zsh')
  assert.equal(formatShellName('cmd.exe'), 'Command Prompt')
  assert.equal(formatShellName('fish'), 'Fish')
  assert.equal(formatShellName('nushell'), 'Nushell')
  assert.equal(formatShellName('wsl'), 'WSL')
  assert.equal(formatShellName('custom-sh'), 'custom-sh')

  // formatByteSize
  assert.equal(formatByteSize(0), '')
  assert.equal(formatByteSize(-10), '')
  assert.equal(formatByteSize(null), '')
  assert.equal(formatByteSize(512), '512 B')
  assert.equal(formatByteSize(1536), '1.5 KB')
  assert.equal(formatByteSize(2.5 * 1024 * 1024), '2.5 MB')
})
