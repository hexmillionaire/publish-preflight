# publish-preflight

Run it before you push a release tag. It answers one question: **will this npm release actually publish, with provenance, and is the release path locked down?**

It is for packages that publish from a tag-triggered GitHub Actions workflow with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, no stored token). Every check is a release that went wrong once: a tag pushed before the release pull request merged, a publish rejected with `E404` because the Trusted Publisher entry was missing, a branch rule that still required a CI job that had been removed, a README that pointed at the previous version.

Zero dependencies. Node.js 24.8 or newer. It never writes to the repository and never runs anything from it.

## 30-second example

```bash
npx -y @hexmillionaire/publish-preflight@0.1.0
```

```text
publish-preflight 0.1.0
@acme/widget 1.3.0 -> tag v1.3.0 (offline checks only; add --online for npm and GitHub)

FAIL (2)
  x  CHANGELOG has a section for this version  [changelog-section]
     CHANGELOG.md has no "## 1.3.0" heading.
  x  Version pins agree with package.json  [version-pins]
     2 version pins disagree with package.json 1.3.0.
       README.md:16  @acme/widget@1.2.3 (package.json is 1.3.0)
       server.json:3  "version" is 1.2.3 (package.json is 1.3.0)

PASS (16)
  ok Tag matches package.json version  [tag-version]
  ...

CHECK BY HAND: npm Trusted Publisher
  npm has no API to read these settings, so this tool cannot confirm them.
  On npmjs.com open @acme/widget > Settings > Trusted Publisher and compare:
     Publisher          GitHub Actions
     Organization/user  acme
     Repository         widget
     Workflow filename  publish.yml
     Environment        npm
     "Allow npm publish" must be ticked: the workflow runs npm publish directly.

Result: 2 failed, 0 warnings, 16 passed, 1 skipped. Fix the failed checks before pushing the tag.
```

Add `--online` to also ask the npm registry and GitHub (read-only):

```bash
npx -y @hexmillionaire/publish-preflight@0.1.0 --online --tag v1.3.0
```

## Usage

```text
publish-preflight [directory] [options]

  directory        the package to check (default: current directory)
  --tag vX.Y.Z     the tag you intend to push (default: v + package.json version)
  --online         also ask the npm registry and GitHub (read-only)
  --json           print JSON with "schemaVersion": 1 instead of text
  -h, --help       show help
  -v, --version    show the version
```

Exit codes: `0` no check failed (warnings and skipped checks do not fail), `1` at least one check failed, `2` usage or I/O error (unknown option, no readable `package.json`).

## Offline checks

These read files in the repository and need no network.

| Check id | What it verifies | If not |
| --- | --- | --- |
| `package-publishable` | `package.json` is not `"private": true` and `version` is a valid semantic version | fail |
| `tag-version` | the tag (`--tag`, or `v` + version) equals `v<version>` | fail |
| `changelog-section` | `CHANGELOG.md` has a `## <version>` heading. Accepted: `## 1.2.3`, `## 1.2.3 — 2026-12-17`, `## 1.2.3 (2026-12-17)`, `## [1.2.3] - 2026-12-17` | fail |
| `changelog-unreleased` | nothing is left under `## Unreleased` | fail if there is no `## <version>` section, otherwise warn |
| `version-pins` | no pin disagrees with `package.json`: `<name>@x.y.z` in `README.md`, `docs/**` and `llms.txt`; `version` and `packages[].version` in `server.json`; a `VERSION` constant in the `exports`/`main` entry; GitHub release URLs `/releases/download/vX/…-X.tgz` for this repository. Reports file and line | fail |
| `workflow-publish` | a workflow under `.github/workflows/` has a step that runs `npm publish` | fail |
| `workflow-tag-trigger` | that workflow starts on a tag push, and its `tags` filter matches this tag | fail |
| `workflow-id-token` | the publish job has `id-token: write` (job permissions replace workflow permissions) | fail |
| `workflow-environment` | the publish job names an `environment` | fail |
| `workflow-provenance` | `npm publish` has `--provenance`, or `publishConfig.provenance` is `true` | warn |
| `workflow-no-token` | no workflow takes `NODE_AUTH_TOKEN` or `NPM_TOKEN` from `secrets` | fail |
| `actions-pinned` | every `uses:` is pinned to a 40-character commit SHA (`docker://` to a `sha256` digest; `./local` actions are fine) | fail |
| `lockfile` | `package-lock.json` / `npm-shrinkwrap.json` agree with the package name and version | fail; skipped without a lockfile |
| `vendor-hashes` | for each `files.<name>.sha256` in `vendor/source.json`, the SHA-256 of `vendor/<name>` (CRLF read as LF) matches | fail; skipped without the file |
| `vendor-source-pinned` | each `files.<name>.source` URL names a commit SHA, not a tag or branch | warn |
| `package-files` | `package.json` has a `files` whitelist | warn |
| `publish-access` | a scoped package has `publishConfig.access: "public"` (or the workflow passes `--access public`) | fail |
| `engines-node` | `engines.node` is set | warn |
| `files-readable` | none of the files above was skipped as a symlink or for being over 1 MB | warn |

## Online checks (`--online`)

Every request is a `GET`. The npm registry is asked without credentials. GitHub is asked through the `gh` CLI if it is installed and signed in, otherwise through the REST API with `GITHUB_TOKEN` (or `GH_TOKEN`); with neither, the GitHub checks are reported as skipped. A setting the credentials cannot read is also reported as skipped, with the HTTP status.

| Check id | What it verifies | If not |
| --- | --- | --- |
| `npm-version-unpublished` | this version is not on the registry yet | fail; warn if the package does not exist at all (the first version has to be published by hand before a Trusted Publisher can be added) |
| `npm-latest-provenance` | reports the current `latest` and whether it has `dist.attestations` | warn; also warns when this version is lower than `latest` |
| `github-tag-absent` | the tag does not already exist on GitHub | fail |
| `github-commit-on-default` | the commit to tag (the local tag if it exists, else `HEAD`) is on the default branch | fail |
| `github-ci-green` | for each workflow file of the repository, the run on the default branch for the commit to tag (else the newest run) succeeded. Dependabot and code-scanning runs are not counted | fail; warn if still running, or if no run is for that commit |
| `github-tag-ruleset` | an active tag ruleset that applies to this tag blocks deletion and updates | warn |
| `github-environment` | the workflow's environment exists and has required reviewers | warn |
| `github-environment-policy` | the environment's deployment rules allow this tag (for example a tag rule `v*`) | fail if the tag is not allowed, because GitHub then rejects the publish job; warn if any branch or tag may deploy |
| `github-required-checks` | every required status check on the default branch (rulesets and classic branch protection) matches the name of a job in `.github/workflows/`. This catches rules that still require a job, or a matrix combination, that was renamed or removed | fail; warn if nothing is required |

### What cannot be checked

npm has no API to read a package's Trusted Publisher settings, so no tool can confirm them. The report always ends with the values that must be entered on npmjs.com (package → Settings → Trusted Publisher), taken from this repository: owner, repository, workflow filename and environment. "Allow npm publish" must be ticked when the workflow runs `npm publish` directly. If the entry is missing or differs in any field, `npm publish` fails with `E404`. An entry that no publish has used expires about 48 hours after it was created.

A job named from matrix values, such as `test (${{ matrix.os }}, Node ${{ matrix.node }})`, is expanded to the exact names its matrix produces (`include` and `exclude` are applied), so a rule that still requires `test (ubuntu-latest, Node 18)` fails once Node 18 has left the matrix. A matrix that is an expression (`fromJSON(...)`), a name that uses other expressions, and a matrix job without a `name` cannot be expanded and are matched by pattern instead.

## JSON output

`--json` prints one object. `schemaVersion` is `1` and changes only if a field is removed or changes meaning.

```json
{
  "schemaVersion": 1,
  "tool": { "name": "publish-preflight", "version": "0.1.0" },
  "root": "/work/widget",
  "package": { "name": "@acme/widget", "version": "1.3.0" },
  "tag": "v1.3.0",
  "online": false,
  "ok": false,
  "summary": { "fail": 1, "warn": 0, "pass": 17, "skipped": 1 },
  "checks": [
    {
      "id": "version-pins",
      "scope": "offline",
      "status": "fail",
      "title": "Version pins agree with package.json",
      "message": "1 version pin disagrees with package.json 1.3.0.",
      "findings": [{ "file": "README.md", "line": 16, "message": "@acme/widget@1.2.3 (package.json is 1.3.0)" }]
    }
  ],
  "trustedPublisher": {
    "verifiable": false,
    "provider": "GitHub Actions",
    "owner": "acme",
    "repository": "widget",
    "workflow": "publish.yml",
    "environment": "npm",
    "allowNpmPublish": true
  }
}
```

`status` is `fail`, `warn`, `pass` or `skipped`. `findings[].file` and `line` are present when the finding has a place in a file.

## Library

```js
import { runPreflight, formatText } from '@hexmillionaire/publish-preflight';

const report = await runPreflight({ root: '.', tag: 'v1.3.0', online: false });
if (!report.ok) console.error(formatText(report));
```

`runPreflight` returns the same object as `--json`. It throws a `PreflightError` (`code` `'USAGE'` or `'IO'`) when there is no readable `package.json`. The options `fetch`, `exec` and `env` replace the network, subprocess and environment access of the online checks.

## Safety

- Read-only. No file is created, changed or deleted, in the repository or elsewhere.
- Nothing from the repository is executed: no `npm` scripts, no workflow steps, no hooks.
- Files are opened only after `lstat` on every path component, so a symlink is reported, not followed. Nothing over 1 MB is read.
- The offline checks start no subprocess. With `--online`, `git rev-parse` resolves the commit to tag; it runs through `execFile` with an argument array, `-c core.fsmonitor=false -c core.hooksPath=/dev/null`, no global or system config, and every inherited `GIT_*` variable removed. `gh api` runs the same way, outside the repository directory.
- Text from the repository and from the network is escaped before it is printed or put in JSON: control, bidirectional and invisible characters appear as `\u{202E}`.

See [SECURITY.md](SECURITY.md).

## Limits

- Workflow files are read with a small built-in YAML reader. It covers what workflows normally use; a file with anchors, aliases or tags is reported as unparsed, and its jobs are unknown to the checks.
- `npm publish` is found only in `run:` steps of a workflow file, not inside a script that a step calls, a composite action or a reusable workflow.
- Only github.com and registry.npmjs.org are supported online.
- A `<name>@x.y.z` in the README that deliberately names an older version is reported as a stale pin.

## License

MIT
