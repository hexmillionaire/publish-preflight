# Security

publish-preflight reads a repository you point it at and reports on it. It is built to be safe to run on a checkout you do not fully trust, such as a pull request branch.

What it does and does not do:

- It never writes: no file is created, changed or deleted in the repository or anywhere else.
- It never runs code from the repository: no npm scripts, no workflow steps, no Git hooks.
- It opens a file only after `lstat` on every path component, so symlinks are reported and not followed, and it reads at most 1 MB per file.
- Offline checks start no subprocess and make no network request.
- With `--online` it sends `GET` requests to `registry.npmjs.org` (no credentials) and to the GitHub API, through the `gh` CLI or with `GITHUB_TOKEN`/`GH_TOKEN`. The package name and the `owner/repository` from `package.json` are part of those requests. The token is sent only to `api.github.com` and is never printed.
- With `--online` it runs `git rev-parse` in the repository with `execFile` and an argument array, `-c core.fsmonitor=false -c core.hooksPath=/dev/null`, global and system configuration disabled, and inherited `GIT_*` variables removed.
- Text from the repository and from the network is escaped before printing: control, bidirectional and invisible characters are shown as `\u{...}`.

Limits: a passing report is not proof that a release is safe. npm's Trusted Publisher settings cannot be read by any API, and the tool says so in every report. A process that can modify the repository while the tool reads it can change what is reported.

Report a suspected vulnerability through GitHub's private security reporting if available. Use public issues only for non-sensitive details. Do not post tokens or private source files.
