// The online checks run against a fake fetch and a fake exec. Any request the
// fakes do not know fails the test, so nothing here can reach the network.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { runPreflight } from '../src/index.mjs';
import { NAME, VERSION, byId, cleanup, makeRepo, packageJson } from './helpers.mjs';

after(cleanup);

const COMMIT = 'c'.repeat(40);
const REPO = 'repos/acme/widget';

function packument(changes = {}) {
  return {
    name: NAME,
    'dist-tags': { latest: '1.2.2' },
    versions: { '1.2.1': { dist: {} }, '1.2.2': { dist: { attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x' } } } },
    ...changes,
  };
}

// A healthy repository: everything the tool asks for, keyed by API path.
function github(changes = {}) {
  return {
    [REPO]: { default_branch: 'main' },
    [`${REPO}/git/ref/tags/v${VERSION}`]: 404,
    [`${REPO}/compare/main...${COMMIT}`]: { status: 'identical', behind_by: 0 },
    [`${REPO}/actions/runs?branch=main&per_page=40`]: { workflow_runs: [
      { workflow_id: 1, name: 'CI', path: '.github/workflows/ci.yml', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', head_sha: COMMIT },
      { workflow_id: 1, name: 'CI', path: '.github/workflows/ci.yml', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'failure', head_sha: 'd'.repeat(40) },
      { workflow_id: 2, name: 'Publish', path: '.github/workflows/publish.yml', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'failure', head_sha: COMMIT },
    ] },
    [`${REPO}/rulesets?per_page=100&includes_parents=true`]: [
      { id: 7, name: 'Protect version tags', target: 'tag', enforcement: 'active' },
      { id: 8, name: 'Protect main', target: 'branch', enforcement: 'active' },
    ],
    [`${REPO}/rulesets/7`]: { id: 7, name: 'Protect version tags', target: 'tag', enforcement: 'active', conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } }, rules: [{ type: 'deletion' }, { type: 'update' }] },
    [`${REPO}/environments/npm`]: { name: 'npm', protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] }] },
    [`${REPO}/rules/branches/main?per_page=100`]: [
      { type: 'pull_request', parameters: {} },
      { type: 'required_status_checks', parameters: { required_status_checks: [
        { context: 'test (ubuntu-latest, Node 24)', integration_id: 15368 },
        { context: 'lint', integration_id: 15368 },
        { context: 'Vercel', integration_id: 8329 },
      ] } },
    ],
    [`${REPO}/branches/main/protection/required_status_checks`]: 404,
    ...changes,
  };
}

function fakes({ api = github(), registry = packument(), gh = false, token = 'test-token', gitCommit = COMMIT } = {}) {
  const calls = { fetch: [], exec: [] };
  const respond = (value) => {
    if (typeof value === 'number') return { status: value, body: JSON.stringify({ message: 'Not Found' }) };
    return { status: 200, body: JSON.stringify(value) };
  };
  const fetch = async (url, init) => {
    calls.fetch.push({ url, init });
    assert.equal(init.method, 'GET');
    if (url === `https://registry.npmjs.org/@acme%2Fwidget`) {
      assert.equal(init.headers.authorization, undefined);
      const answer = respond(registry);
      return { status: answer.status, text: async () => answer.body };
    }
    const prefix = 'https://api.github.com/';
    assert.ok(url.startsWith(prefix), `unexpected request to ${url}`);
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    const key = url.slice(prefix.length);
    assert.ok(Object.hasOwn(api, key), `unexpected GitHub path ${key}`);
    const answer = respond(api[key]);
    return { status: answer.status, text: async () => answer.body };
  };
  const exec = async (file, args, options) => {
    calls.exec.push({ file, args, options });
    if (file === 'git') {
      if (gitCommit === null) return { code: 128, missing: false, stdout: '', stderr: 'fatal: not a git repository' };
      if (args.at(-1).startsWith('refs/tags/')) return { code: 1, missing: false, stdout: '', stderr: '' };
      return { code: 0, missing: false, stdout: `${gitCommit}\n`, stderr: '' };
    }
    assert.equal(file, 'gh');
    if (!gh) return { code: 1, missing: true, stdout: '', stderr: '' };
    const key = args.at(-1);
    assert.ok(Object.hasOwn(api, key), `unexpected gh api path ${key}`);
    const answer = respond(api[key]);
    if (answer.status === 200) return { code: 0, missing: false, stdout: answer.body, stderr: '' };
    return { code: 1, missing: false, stdout: answer.body, stderr: `gh: Not Found (HTTP ${answer.status})\n` };
  };
  return { fetch, exec, calls };
}

async function run({ changes = {}, env = { GITHUB_TOKEN: 'test-token', PATH: '/usr/bin' }, tag, ...setup } = {}) {
  const io = fakes(setup);
  const report = await runPreflight({ root: await makeRepo(changes), online: true, tag, fetch: io.fetch, exec: io.exec, env });
  return { report, calls: io.calls };
}
const status = (report, id) => byId(report, id).status;
const ONLINE = ['npm-version-unpublished', 'npm-latest-provenance', 'github-tag-absent', 'github-commit-on-default', 'github-ci-green', 'github-tag-ruleset', 'github-environment', 'github-required-checks'];

test('a healthy package passes every online check through the REST API', async () => {
  const { report, calls } = await run();
  assert.equal(report.online, true);
  assert.deepEqual(report.checks.filter((check) => check.scope === 'online').map((check) => [check.id, check.status]), ONLINE.map((id) => [id, 'pass']));
  assert.equal(report.ok, true);
  assert.match(byId(report, 'github-required-checks').message, /1 belong to another app/);
  assert.ok(calls.fetch.length > 0);
});

test('the same answers through the gh CLI, without any GitHub fetch', async () => {
  const { report, calls } = await run({ gh: true, env: { PATH: '/usr/bin' } });
  assert.deepEqual(report.checks.filter((check) => check.scope === 'online').map((check) => check.status), ONLINE.map(() => 'pass'));
  assert.deepEqual(calls.fetch.map((call) => call.url), ['https://registry.npmjs.org/@acme%2Fwidget']);
  const gh = calls.exec.filter((call) => call.file === 'gh');
  assert.ok(gh.length >= 8);
  for (const call of gh) assert.deepEqual(call.args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
});

test('git runs hardened: argv array, no hooks or fsmonitor, GIT_* removed', async () => {
  const { calls } = await run({ env: { GITHUB_TOKEN: 'test-token', GIT_DIR: '/elsewhere', GIT_SSH_COMMAND: 'evil', PATH: '/usr/bin' } });
  const git = calls.exec.filter((call) => call.file === 'git');
  assert.ok(git.length >= 1);
  for (const call of git) {
    assert.deepEqual(call.args.slice(0, 5), ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C']);
    assert.equal(call.args[6], 'rev-parse');
    assert.equal(call.options.env.GIT_DIR, undefined);
    assert.equal(call.options.env.GIT_SSH_COMMAND, undefined);
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(call.options.env.PATH, '/usr/bin');
  }
});

test('without gh and without a token every GitHub check is skipped, npm still runs', async () => {
  const { report, calls } = await run({ env: {} });
  for (const id of ONLINE.slice(2)) assert.equal(status(report, id), 'skipped', id);
  assert.equal(status(report, 'npm-version-unpublished'), 'pass');
  assert.equal(calls.fetch.length, 1);
  assert.equal(report.ok, true);
});

test('npm-version-unpublished: an already published version fails', async () => {
  const { report } = await run({ registry: packument({ versions: { [VERSION]: { dist: {} } }, 'dist-tags': { latest: VERSION } }) });
  assert.equal(status(report, 'npm-version-unpublished'), 'fail');
  assert.equal(report.ok, false);
});

test('npm: a package that is not on the registry warns that the first publish is manual', async () => {
  const { report } = await run({ registry: 404 });
  assert.equal(status(report, 'npm-version-unpublished'), 'warn');
  assert.equal(status(report, 'npm-latest-provenance'), 'skipped');
});

test('npm-latest-provenance: latest without attestations, or newer than this version, warns', async () => {
  const none = await run({ registry: packument({ 'dist-tags': { latest: '1.2.1' } }) });
  assert.equal(status(none.report, 'npm-latest-provenance'), 'warn');
  const newer = await run({ registry: packument({ 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': { dist: { attestations: {} } } } }) });
  assert.equal(status(newer.report, 'npm-latest-provenance'), 'warn');
  assert.match(byId(newer.report, 'npm-latest-provenance').message, /lower than latest 2\.0\.0/);
});

test('npm: a registry error or a custom registry is skipped', async () => {
  assert.equal(status((await run({ registry: 503 })).report, 'npm-version-unpublished'), 'skipped');
  const custom = await run({ changes: { 'package.json': packageJson({ publishConfig: { access: 'public', registry: 'https://npm.example.test/' } }) } });
  assert.equal(status(custom.report, 'npm-version-unpublished'), 'skipped');
  assert.ok(custom.calls.fetch.every((call) => call.url.startsWith('https://api.github.com/')));
});

test('github-tag-absent: an existing remote tag fails', async () => {
  const { report } = await run({ api: github({ [`${REPO}/git/ref/tags/v${VERSION}`]: { ref: `refs/tags/v${VERSION}`, object: { sha: COMMIT } } }) });
  assert.equal(status(report, 'github-tag-absent'), 'fail');
});

test('github-commit-on-default: ahead, diverged or unknown commits fail; behind passes; no git is skipped', async () => {
  const withCompare = (value) => run({ api: github({ [`${REPO}/compare/main...${COMMIT}`]: value }) });
  assert.equal(status((await withCompare({ status: 'ahead', ahead_by: 1 })).report, 'github-commit-on-default'), 'fail');
  assert.equal(status((await withCompare({ status: 'diverged' })).report, 'github-commit-on-default'), 'fail');
  assert.equal(status((await withCompare(404)).report, 'github-commit-on-default'), 'fail');
  assert.equal(status((await withCompare({ status: 'behind', behind_by: 2 })).report, 'github-commit-on-default'), 'pass');
  assert.equal(status((await run({ gitCommit: null })).report, 'github-commit-on-default'), 'skipped');
});

test('github-ci-green: a failed, running or other-commit latest run is reported', async () => {
  const withRuns = (runs) => run({ api: github({ [`${REPO}/actions/runs?branch=main&per_page=40`]: { workflow_runs: runs } }) });
  const base = { workflow_id: 1, name: 'CI', path: '.github/workflows/ci.yml', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', head_sha: COMMIT };
  assert.equal(status((await withRuns([{ ...base, conclusion: 'failure' }])).report, 'github-ci-green'), 'fail');
  assert.equal(status((await withRuns([{ ...base, status: 'in_progress', conclusion: null }])).report, 'github-ci-green'), 'warn');
  assert.equal(status((await withRuns([{ ...base, head_sha: 'e'.repeat(40) }])).report, 'github-ci-green'), 'warn');
  assert.equal(status((await withRuns([])).report, 'github-ci-green'), 'warn');
  assert.equal(status((await withRuns([{ ...base, event: 'pull_request', conclusion: 'failure' }, base])).report, 'github-ci-green'), 'pass');
});

test('github-tag-ruleset: no ruleset, a partial one, or one for other tags warns', async () => {
  const list = `${REPO}/rulesets?per_page=100&includes_parents=true`;
  assert.equal(status((await run({ api: github({ [list]: [] }) })).report, 'github-tag-ruleset'), 'warn');
  const partial = await run({ api: github({ [`${REPO}/rulesets/7`]: { name: 'Tags', conditions: { ref_name: { include: ['~ALL'], exclude: [] } }, rules: [{ type: 'deletion' }] } }) });
  assert.equal(status(partial.report, 'github-tag-ruleset'), 'warn');
  assert.match(byId(partial.report, 'github-tag-ruleset').message, /does not block updates/);
  const other = await run({ api: github({ [`${REPO}/rulesets/7`]: { name: 'Tags', conditions: { ref_name: { include: ['refs/tags/release-*'], exclude: [] } }, rules: [{ type: 'deletion' }, { type: 'update' }] } }) });
  assert.equal(status(other.report, 'github-tag-ruleset'), 'warn');
  assert.equal(status((await run({ api: github({ [list]: 403 }) })).report, 'github-tag-ruleset'), 'skipped');
});

test('github-environment: a missing environment or one without reviewers warns', async () => {
  assert.equal(status((await run({ api: github({ [`${REPO}/environments/npm`]: 404 }) })).report, 'github-environment'), 'warn');
  assert.equal(status((await run({ api: github({ [`${REPO}/environments/npm`]: { name: 'npm', protection_rules: [] } }) })).report, 'github-environment'), 'warn');
});

test('github-required-checks: a required check that no job reports fails', async () => {
  const rules = (contexts) => ({ [`${REPO}/rules/branches/main?per_page=100`]: [{ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })) } }] });
  const removed = await run({ api: github(rules(['test (ubuntu-latest, Node 24)', 'test (ubuntu-latest, Node 18)', 'build'])) });
  // "Node 18" still matches the matrix name pattern; only a missing job can be detected offline.
  const check = byId(removed.report, 'github-required-checks');
  assert.equal(check.status, 'fail');
  assert.deepEqual(check.findings.map((finding) => finding.message), ['"build" is required by a ruleset but no job in .github/workflows/ reports that name']);
  const renamed = await run({ api: github(rules(['test', 'lint'])) });
  assert.deepEqual(byId(renamed.report, 'github-required-checks').findings.length, 1);
  const classic = await run({ api: github({ [`${REPO}/rules/branches/main?per_page=100`]: [], [`${REPO}/branches/main/protection/required_status_checks`]: { contexts: ['lint', 'gone'], checks: [{ context: 'lint', app_id: 15368 }, { context: 'gone', app_id: 15368 }] } }) });
  assert.equal(status(classic.report, 'github-required-checks'), 'fail');
  assert.match(byId(classic.report, 'github-required-checks').findings[0].message, /"gone" is required by a branch protection/);
  const none = await run({ api: github({ [`${REPO}/rules/branches/main?per_page=100`]: [] }) });
  assert.equal(status(none.report, 'github-required-checks'), 'warn');
});

test('a repository that cannot be read skips the GitHub checks with the HTTP status', async () => {
  const { report } = await run({ api: github({ [REPO]: 404 }) });
  for (const id of ONLINE.slice(2)) assert.equal(status(report, id), 'skipped', id);
  assert.match(byId(report, 'github-tag-absent').message, /HTTP 404/);
});

test('a package without a github.com repository skips the GitHub checks', async () => {
  const { report, calls } = await run({ changes: { 'package.json': packageJson({ repository: 'https://gitlab.com/acme/widget.git' }) } });
  for (const id of ONLINE.slice(2)) assert.equal(status(report, id), 'skipped', id);
  assert.equal(calls.exec.length, 0);
});

test('answers from the network are escaped too', async () => {
  const { report } = await run({ api: github({ [`${REPO}/rulesets/7`]: { name: 'Tags\u202E\u0007', conditions: { ref_name: { include: ['~ALL'] } }, rules: [{ type: 'deletion' }, { type: 'update' }] } }) });
  assert.match(byId(report, 'github-tag-ruleset').message, /"Tags\\u\{202E\}\\u\{7\}"/);
});
