# Changelog

## Unreleased

## 0.1.0

- Offline checks: tag against `package.json`, CHANGELOG section and leftover Unreleased notes, version pins (README, `docs/`, `llms.txt`, `server.json`, `VERSION` constant, GitHub release URLs), the publish workflow (tag trigger, `id-token: write`, environment, `--provenance`, stored tokens), SHA-pinned actions, lockfile, vendored file hashes from `vendor/source.json`, `files`, `publishConfig.access` and `engines.node`.
- Online checks behind `--online`, read-only: npm registry (version not published, provenance of `latest`) and GitHub through the `gh` CLI or `GITHUB_TOKEN` (remote tag, commit on the default branch, CI for that commit, tag ruleset, environment reviewers and deployment rules, required status checks against workflow job names with matrix names expanded).
- Every report lists the npm Trusted Publisher values to verify by hand, because npm has no API for them.
- Text output grouped as fail, warn, pass and skipped; `--json` with `schemaVersion: 1`; exit codes 0, 1 and 2.
- ESM library: `runPreflight`, `formatText`, `escapeText`.
