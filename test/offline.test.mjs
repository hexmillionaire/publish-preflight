import assert from 'node:assert/strict';
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { runPreflight } from '../src/index.mjs';
import { CI_WORKFLOW, NAME, PUBLISH_WORKFLOW, SHA, VENDORED, VERSION, byId, cleanup, makeRepo, packageJson } from './helpers.mjs';

after(cleanup);

const run = async (changes, options = {}) => runPreflight({ root: await makeRepo(changes), ...options });
const status = (report, id) => byId(report, id).status;

test('the baseline fixture passes every offline check', async () => {
  const report = await run();
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.ok, true);
  assert.equal(report.online, false);
  assert.deepEqual(report.package, { name: NAME, version: VERSION });
  assert.equal(report.tag, `v${VERSION}`);
  assert.deepEqual(report.checks.filter((check) => check.status !== 'pass').map((check) => check.id), []);
  assert.deepEqual(report.summary, { fail: 0, warn: 0, pass: report.checks.length, skipped: 0 });
  assert.ok(report.checks.every((check) => check.scope === 'offline'));
});

test('tag-version: --tag must equal v + package.json version', async () => {
  assert.equal(status(await run({}, { tag: `v${VERSION}` }), 'tag-version'), 'pass');
  const report = await run({}, { tag: 'v1.2.4' });
  assert.equal(status(report, 'tag-version'), 'fail');
  assert.equal(report.ok, false);
  assert.equal(status(await run({}, { tag: VERSION }), 'tag-version'), 'fail');
});

test('package-publishable: private packages and invalid versions fail', async () => {
  assert.equal(status(await run({ 'package.json': packageJson({ private: true }) }), 'package-publishable'), 'fail');
  assert.equal(status(await run({ 'package.json': packageJson({ version: '1.2' }) }), 'package-publishable'), 'fail');
});

test('changelog-section: accepts the three heading styles and rejects a missing section', async () => {
  for (const heading of [`## ${VERSION}`, `## ${VERSION} \u2014 2026-12-17`, `## ${VERSION} (2026-12-17)`, `## [${VERSION}] - 2026-12-17`]) {
    const report = await run({ 'CHANGELOG.md': `# Changelog\n\n${heading}\n\n- A change.\n` });
    assert.equal(status(report, 'changelog-section'), 'pass', heading);
  }
  assert.equal(status(await run({ 'CHANGELOG.md': '# Changelog\n\n## 1.2.30\n\n- Other.\n\n### 1.2.3\n' }), 'changelog-section'), 'fail');
  assert.equal(status(await run({ 'CHANGELOG.md': null }), 'changelog-section'), 'fail');
});

test('changelog-unreleased: notes left under Unreleased fail without a version section and warn with one', async () => {
  const stuck = await run({ 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n- The change being released.\n\n## 1.2.2\n\n- Older.\n' });
  assert.equal(status(stuck, 'changelog-unreleased'), 'fail');
  assert.deepEqual(byId(stuck, 'changelog-unreleased').findings.map((finding) => [finding.file, finding.line]), [['CHANGELOG.md', 3]]);
  const leftover = await run({ 'CHANGELOG.md': `# Changelog\n\n## Unreleased\n\n- Not moved.\n\n## ${VERSION}\n\n- A change.\n` });
  assert.equal(status(leftover, 'changelog-unreleased'), 'warn');
  assert.equal(leftover.ok, true);
  assert.equal(status(await run({ 'CHANGELOG.md': `# Changelog\n\n## ${VERSION}\n\n- A change.\n` }), 'changelog-unreleased'), 'pass');
});

test('version-pins: stale pins are reported with file and line', async () => {
  const report = await run({
    'README.md': `# Widget\n\nnpx -y ${NAME}@1.2.2 --help\nnpm i https://github.com/acme/widget/releases/download/v1.2.2/acme-widget-1.2.2.tgz\n`,
    'llms.txt': `- \`npx ${NAME}@1.0.0\`\n`,
    'docs/guide.md': `ok ${NAME}@${VERSION}\n\nstale ${NAME}@1.2.3-beta.1\n`,
    'docs/deep/more.md': `${NAME}@0.9.0\n`,
    'server.json': (old) => old.replaceAll(VERSION, '1.1.0'),
    'src/index.mjs': "export const VERSION = '1.2.0';\n",
  });
  const check = byId(report, 'version-pins');
  assert.equal(check.status, 'fail');
  const places = check.findings.map((finding) => `${finding.file}:${finding.line}`);
  assert.deepEqual(places, [
    'README.md:3', 'README.md:4', 'README.md:4', 'llms.txt:1', 'docs/guide.md:3', 'docs/deep/more.md:1',
    'server.json:3', 'server.json:8', 'src/index.mjs:1',
  ]);
  assert.match(check.findings[0].message, /@acme\/widget@1\.2\.2 \(package\.json is 1\.2\.3\)/);
});

test('version-pins: other packages, other repositories and the changelog are not pins', async () => {
  const report = await run({
    'README.md': `# Widget\n\n${NAME}@${VERSION} needs @acme/widget-core@0.1.0 and other@9.9.9.\nhttps://github.com/else/tool/releases/download/v0.1.0/tool-0.1.0.tgz\n`,
    'CHANGELOG.md': (old) => `${old}\nSince ${NAME}@1.0.0.\n`,
    'package.json': packageJson({ main: './src/index.mjs', exports: undefined }),
  });
  assert.equal(status(report, 'version-pins'), 'pass');
});

test('version-pins: an unscoped name does not match inside a scoped one', async () => {
  const fail = await run({ 'package.json': packageJson({ name: 'widget' }), 'package-lock.json': null, 'README.md': 'widget@1.0.0 and @acme/widget@0.1.0 and my-widget@0.2.0\n', 'llms.txt': null, 'docs/guide.md': null, 'server.json': null });
  assert.deepEqual(byId(fail, 'version-pins').findings.map((finding) => finding.message), ['widget@1.0.0 (package.json is 1.2.3)']);
});

test('workflow-publish: no workflow that runs npm publish fails and skips the dependent checks', async () => {
  const report = await run({ '.github/workflows/publish.yml': null });
  assert.equal(status(report, 'workflow-publish'), 'fail');
  for (const id of ['workflow-tag-trigger', 'workflow-id-token', 'workflow-environment', 'workflow-provenance']) assert.equal(status(report, id), 'skipped');
  assert.equal(report.trustedPublisher.workflow, null);
  const none = await run({ '.github/workflows/publish.yml': null, '.github/workflows/ci.yml': null });
  assert.equal(status(none, 'workflow-publish'), 'fail');
  assert.equal(status(none, 'actions-pinned'), 'skipped');
});

test('workflow-publish: a commented-out npm publish does not count', async () => {
  const report = await run({ '.github/workflows/publish.yml': (old) => old.replace('      - run: npm publish --provenance --access public', '      - run: |\n          # npm publish --provenance\n          echo done') });
  assert.equal(status(report, 'workflow-publish'), 'fail');
});

test('workflow-tag-trigger: branch-only, non-matching and non-push triggers fail', async () => {
  const withOn = (on) => ({ '.github/workflows/publish.yml': (old) => old.replace(/on:\n {2}push:\n {4}tags: .*\n/, on) });
  assert.equal(status(await run(withOn('on:\n  push:\n    branches: [main]\n')), 'workflow-tag-trigger'), 'fail');
  assert.equal(status(await run(withOn('on:\n  release:\n    types: [published]\n')), 'workflow-tag-trigger'), 'fail');
  assert.equal(status(await run(withOn('on: workflow_dispatch\n')), 'workflow-tag-trigger'), 'fail');
  assert.equal(status(await run(withOn('on: push\n')), 'workflow-tag-trigger'), 'pass');
  assert.equal(status(await run(withOn("on:\n  push:\n    tags:\n      - 'v*'\n")), 'workflow-tag-trigger'), 'pass');
  // A prerelease tag does not match the strict three-number filter.
  const prerelease = await run({ 'package.json': packageJson({ version: '2.0.0-rc.1' }), 'package-lock.json': null });
  assert.equal(status(prerelease, 'workflow-tag-trigger'), 'fail');
  assert.match(byId(prerelease, 'workflow-tag-trigger').message, /does not match v2\.0\.0-rc\.1/);
});

test('workflow-id-token: missing permission fails, and job permissions replace workflow permissions', async () => {
  assert.equal(status(await run({ '.github/workflows/publish.yml': (old) => old.replace('      id-token: write\n', '') }), 'workflow-id-token'), 'fail');
  const shadowed = await run({ '.github/workflows/publish.yml': (old) => old.replace('permissions:\n  contents: read\n', 'permissions:\n  id-token: write\n').replace('      id-token: write\n', '') });
  assert.equal(status(shadowed, 'workflow-id-token'), 'fail');
  const inherited = await run({ '.github/workflows/publish.yml': (old) => old.replace('permissions:\n  contents: read\n', 'permissions:\n  id-token: write\n').replace('    permissions:\n      contents: read\n      id-token: write\n', '') });
  assert.equal(status(inherited, 'workflow-id-token'), 'pass');
});

test('workflow-environment: a job without an environment fails; the mapping form is read', async () => {
  assert.equal(status(await run({ '.github/workflows/publish.yml': (old) => old.replace('    environment: npm\n', '') }), 'workflow-environment'), 'fail');
  const mapped = await run({ '.github/workflows/publish.yml': (old) => old.replace('    environment: npm\n', '    environment:\n      name: release\n      url: https://www.npmjs.com\n') });
  assert.equal(status(mapped, 'workflow-environment'), 'pass');
  assert.equal(mapped.trustedPublisher.environment, 'release');
});

test('workflow-provenance: notes a missing --provenance flag as a warning', async () => {
  const strip = { '.github/workflows/publish.yml': (old) => old.replace('npm publish --provenance --access public', 'npm publish --access public') };
  assert.equal(status(await run(strip), 'workflow-provenance'), 'warn');
  assert.equal(status(await run({ ...strip, 'package.json': packageJson({ publishConfig: { access: 'public', provenance: true } }) }), 'workflow-provenance'), 'pass');
});

test('workflow-no-token: a stored npm token is a finding with file and line', async () => {
  const report = await run({ '.github/workflows/publish.yml': (old) => `${old}        env:\n          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}\n` });
  const check = byId(report, 'workflow-no-token');
  assert.equal(check.status, 'fail');
  assert.deepEqual(check.findings.map((finding) => [finding.file, finding.line]), [['.github/workflows/publish.yml', 31]]);
  const commented = await run({ '.github/workflows/publish.yml': (old) => `${old}      # NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}\n` });
  assert.equal(status(commented, 'workflow-no-token'), 'pass');
});

test('actions-pinned: tags, branches and short SHAs fail; local actions and digests pass', async () => {
  const report = await run({ '.github/workflows/ci.yml': `name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n      - uses: actions/setup-node@${SHA.slice(0, 7)}\n      - uses: "acme/tool@main"\n      - uses: ./.github/actions/local\n      - uses: docker://alpine:3.20\n      - uses: docker://alpine@sha256:${'b'.repeat(64)}\n      # - uses: acme/commented@v1\n      - uses: acme/ok@${SHA} # v1\n` });
  const check = byId(report, 'actions-pinned');
  assert.equal(check.status, 'fail');
  assert.deepEqual(check.findings.map((finding) => finding.line), [7, 8, 9, 11]);
  assert.equal(check.findings[0].file, '.github/workflows/ci.yml');
});

test('lockfile: a lockfile left on the old version fails; no lockfile is skipped', async () => {
  const stale = await run({ 'package-lock.json': (old) => old.replaceAll(VERSION, '1.2.2') });
  assert.equal(status(stale, 'lockfile'), 'fail');
  assert.equal(byId(stale, 'lockfile').findings.length, 2);
  assert.equal(status(await run({ 'package-lock.json': (old) => old.replaceAll(NAME, '@acme/other') }), 'lockfile'), 'fail');
  assert.equal(status(await run({ 'package-lock.json': '{ not json' }), 'lockfile'), 'fail');
  assert.equal(status(await run({ 'package-lock.json': null }), 'lockfile'), 'skipped');
});

test('vendor-hashes: a changed or missing vendored file fails; CRLF checkouts still match', async () => {
  const changed = await run({ 'vendor/core.mjs': 'export const core = 2;\n' });
  assert.equal(status(changed, 'vendor-hashes'), 'fail');
  assert.equal(byId(changed, 'vendor-hashes').findings[0].file, 'vendor/core.mjs');
  assert.equal(status(await run({ 'vendor/core.mjs': null }), 'vendor-hashes'), 'fail');
  assert.equal(status(await run({ 'vendor/core.mjs': VENDORED.replaceAll('\n', '\r\n') }), 'vendor-hashes'), 'pass');
  assert.equal(status(await run({ 'vendor/source.json': '{' }), 'vendor-hashes'), 'fail');
  const none = await run({ 'vendor/source.json': null });
  assert.equal(status(none, 'vendor-hashes'), 'skipped');
  assert.equal(status(none, 'vendor-source-pinned'), 'skipped');
});

test('vendor-hashes: a file name that leaves vendor/ is refused, not read', async () => {
  const report = await run({ 'vendor/source.json': JSON.stringify({ files: { '../package.json': { sha256: 'c'.repeat(64) } } }) });
  assert.equal(status(report, 'vendor-hashes'), 'fail');
  assert.match(byId(report, 'vendor-hashes').findings[0].message, /unsafe/);
});

test('vendor-source-pinned: a source URL on a tag or branch is a warning', async () => {
  for (const ref of ['v1.0.0', 'main', SHA.slice(0, 12)]) {
    const report = await run({ 'vendor/source.json': (old) => old.replace(SHA, ref) });
    assert.equal(status(report, 'vendor-source-pinned'), 'warn', ref);
    assert.equal(status(report, 'vendor-hashes'), 'pass');
    assert.equal(byId(report, 'vendor-source-pinned').findings[0].line, 5);
  }
});

test('package-files, publish-access, engines-node', async () => {
  assert.equal(status(await run({ 'package.json': packageJson({ files: undefined }) }), 'package-files'), 'warn');
  assert.equal(status(await run({ 'package.json': packageJson({ engines: undefined }) }), 'engines-node'), 'warn');
  // --access public on the command line is enough.
  assert.equal(status(await run({ 'package.json': packageJson({ publishConfig: undefined }) }), 'publish-access'), 'pass');
  const noAccess = await run({ 'package.json': packageJson({ publishConfig: undefined }), '.github/workflows/publish.yml': (old) => old.replace(' --access public', '') });
  assert.equal(status(noAccess, 'publish-access'), 'fail');
  const unscoped = await run({ 'package.json': packageJson({ name: 'widget', publishConfig: undefined }), 'package-lock.json': null, '.github/workflows/publish.yml': (old) => old.replace(' --access public', '') });
  assert.equal(status(unscoped, 'publish-access'), 'pass');
});

test('trustedPublisher lists the values to enter on npmjs.com', async () => {
  const report = await run();
  assert.equal(report.trustedPublisher.verifiable, false);
  assert.deepEqual(
    [report.trustedPublisher.owner, report.trustedPublisher.repository, report.trustedPublisher.workflow, report.trustedPublisher.environment, report.trustedPublisher.allowNpmPublish],
    ['acme', 'widget', 'publish.yml', 'npm', true],
  );
});

test('files-readable: symlinks are reported and never followed out of the repository', { skip: process.platform === 'win32' }, async () => {
  const outside = await makeRepo({ 'README.md': `${NAME}@0.0.1\n` });
  const root = await makeRepo({ 'README.md': null });
  await symlink(path.join(outside, 'README.md'), path.join(root, 'README.md'));
  await symlink(outside, path.join(root, 'docs', 'linked'));
  const report = await runPreflight({ root });
  assert.equal(status(report, 'version-pins'), 'pass');
  const check = byId(report, 'files-readable');
  assert.equal(check.status, 'warn');
  assert.deepEqual(check.findings.map((finding) => finding.file).sort(), ['README.md', 'docs/linked']);
});

test('files-readable: a file over 1 MB is skipped, not read', async () => {
  const root = await makeRepo();
  await writeFile(path.join(root, 'llms.txt'), `${NAME}@0.0.1\n${'x'.repeat(1024 * 1024)}`);
  const report = await runPreflight({ root });
  assert.equal(status(report, 'version-pins'), 'pass');
  assert.deepEqual(byId(report, 'files-readable').findings.map((finding) => [finding.file, finding.message]), [['llms.txt', 'skipped (too-large)']]);
});

test('an unparseable workflow is named instead of guessed at', async () => {
  const report = await run({ '.github/workflows/publish.yml': 'name: Publish\non: push\njobs:\n  publish: &anchor\n    steps: *missing\n' });
  assert.equal(status(report, 'workflow-publish'), 'fail');
  assert.match(byId(report, 'workflow-publish').message, /could not be parsed: \.github\/workflows\/publish\.yml/);
});

test('repository strings are escaped in the report', async () => {
  const report = await run({
    '.github/workflows/publish.yml': PUBLISH_WORKFLOW.replace('environment: npm', 'environment: "npm\\u202E\\u200B\\u001B[31m"'),
    '.github/workflows/ci.yml': CI_WORKFLOW,
  });
  const serialised = JSON.stringify(report);
  assert.ok(!/[\u202E\u200B\u001B]/.test(serialised));
  assert.equal(report.trustedPublisher.environment, 'npm\\u{202E}\\u{200B}\\u{1B}[31m');
});

test('this repository pins the same setup-node commit in both workflows', async () => {
  const { readFile } = await import('node:fs/promises');
  const pins = await Promise.all(['ci.yml', 'publish.yml'].map(async (name) => /uses: actions\/setup-node@([0-9a-f]{40})/.exec(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'))?.[1]));
  assert.ok(pins[0]);
  assert.equal(pins[0], pins[1]);
});
