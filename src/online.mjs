// Checks that ask the npm registry and GitHub. Read-only: every request is a
// GET, git only resolves a commit, and nothing from the repository is run.
// All I/O goes through `deps` ({ fetch, exec, env }) so tests can replace it.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { githubSlug } from './offline.mjs';
import { jobCheckNames } from './workflows.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const GITHUB_API = 'https://api.github.com';
const GITHUB_ACTIONS_APP_ID = 15368;
const TIMEOUT = 20000;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const result = (id, status, title, message, findings = []) => ({ id, scope: 'online', status, title, message, findings });
const short = (sha) => String(sha).slice(0, 7);

export function defaultExec(file, args, { cwd, env, timeout = TIMEOUT } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        missing: Boolean(error && error.code === 'ENOENT'),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

function withoutGit(env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) if (!/^GIT_/i.test(key)) clean[key] = value;
  return clean;
}

// Runs git against the repository without letting the repository run
// anything: no fsmonitor, no hooks, no user or system config, no GIT_* from
// the caller, and no walking up into a parent repository.
export async function git(deps, root, args) {
  const env = {
    ...withoutGit(deps.env),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CEILING_DIRECTORIES: path.dirname(root),
  };
  return deps.exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { cwd: os.tmpdir(), env });
}

async function resolveCommit(deps, root, tag) {
  const isSha = (text) => /^[0-9a-f]{40,64}$/.test(text.trim());
  const tagged = await git(deps, root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  if (tagged.missing) return { sha: null, reason: 'git is not installed' };
  if (tagged.code === 0 && isSha(tagged.stdout)) return { sha: tagged.stdout.trim(), from: `local tag ${tag}` };
  const head = await git(deps, root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.code === 0 && isSha(head.stdout)) return { sha: head.stdout.trim(), from: 'HEAD' };
  return { sha: null, reason: 'the directory is not a git repository with a commit' };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// Returns { via, get(path) -> { status, data } }, or null when there is
// neither a working gh CLI nor a token. status 0 means no HTTP answer.
async function githubClient(deps, probePath) {
  const viaGh = async (apiPath) => {
    const run = await deps.exec('gh', ['api', '--hostname', 'github.com', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', apiPath], { cwd: os.tmpdir(), env: withoutGit(deps.env) });
    if (run.missing) return { status: 0, missing: true };
    if (run.code === 0) return { status: 200, data: parseJson(run.stdout) };
    const http = /\(HTTP (\d{3})\)/.exec(run.stderr);
    return http ? { status: Number(http[1]), data: parseJson(run.stdout) } : { status: 0 };
  };
  const probe = await viaGh(probePath);
  if (probe.status !== 0 && probe.status !== 401) return { via: 'gh CLI', get: viaGh, probe };

  const token = deps.env.GITHUB_TOKEN || deps.env.GH_TOKEN;
  if (!token) return null;
  const viaRest = async (apiPath) => {
    try {
      const response = await deps.fetch(`${GITHUB_API}/${apiPath}`, {
        method: 'GET',
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'publish-preflight' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const text = await response.text();
      return { status: response.status, data: parseJson(text) };
    } catch {
      return { status: 0 };
    }
  };
  return { via: 'REST API with GITHUB_TOKEN', get: viaRest, probe: await viaRest(probePath) };
}

function compareVersions(a, b) {
  const parse = (version) => { const [core, pre] = version.split('+')[0].split(/-(.*)/s); return { numbers: core.split('.').map(Number), pre: pre ?? null }; };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] < right.numbers[index] ? -1 : 1;
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return left.pre < right.pre ? -1 : 1;
}

async function checkRegistry(context, deps) {
  const { pkg } = context;
  const publishedTitle = 'This version is not on npm yet';
  const latestTitle = 'The current latest on npm has provenance';
  const custom = isMap(pkg.publishConfig) && typeof pkg.publishConfig.registry === 'string' ? pkg.publishConfig.registry.replace(/\/+$/, '') : null;
  if (custom && custom !== REGISTRY) {
    const message = 'publishConfig.registry is not registry.npmjs.org; only the public npm registry is queried.';
    return [result('npm-version-unpublished', 'skipped', publishedTitle, message), result('npm-latest-provenance', 'skipped', latestTitle, message)];
  }
  let status = 0;
  let data = null;
  try {
    const response = await deps.fetch(`${REGISTRY}/${encodeURIComponent(pkg.name).replace(/^%40/, '@')}`, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'publish-preflight' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
    status = response.status;
    data = parseJson(await response.text());
  } catch { status = 0; }
  if (status === 404) {
    return [
      result('npm-version-unpublished', 'warn', publishedTitle, `${pkg.name} is not on npm at all. A Trusted Publisher entry can only be added to a package that exists, so the first version has to be published by hand (npm publish with 2FA); the tag-triggered workflow will be rejected until then.`),
      result('npm-latest-provenance', 'skipped', latestTitle, 'The package has no published version.'),
    ];
  }
  if (status !== 200 || !isMap(data)) {
    const message = status === 0 ? 'The npm registry could not be reached.' : `The npm registry answered HTTP ${status}.`;
    return [result('npm-version-unpublished', 'skipped', publishedTitle, message), result('npm-latest-provenance', 'skipped', latestTitle, message)];
  }
  const versions = isMap(data.versions) ? data.versions : {};
  const checks = [];
  checks.push(Object.hasOwn(versions, pkg.version)
    ? result('npm-version-unpublished', 'fail', publishedTitle, `${pkg.name}@${pkg.version} is already published; npm never accepts the same version twice. Raise the version in package.json before tagging.`)
    : result('npm-version-unpublished', 'pass', publishedTitle, `${pkg.name}@${pkg.version} is not on the registry (${Object.keys(versions).length} other versions are).`));
  const latest = isMap(data['dist-tags']) && typeof data['dist-tags'].latest === 'string' ? data['dist-tags'].latest : null;
  if (!latest || !isMap(versions[latest])) checks.push(result('npm-latest-provenance', 'skipped', latestTitle, 'The registry reports no "latest" version.'));
  else {
    const attested = isMap(versions[latest].dist) && versions[latest].dist.attestations !== undefined && versions[latest].dist.attestations !== null;
    const older = /^\d+\.\d+\.\d+/.test(latest) && compareVersions(pkg.version, latest) < 0 ? ` Note: ${pkg.version} is lower than latest ${latest}, and a plain npm publish moves "latest" to it.` : '';
    checks.push(attested
      ? result('npm-latest-provenance', older ? 'warn' : 'pass', latestTitle, `latest is ${latest} and has a provenance attestation.${older}`)
      : result('npm-latest-provenance', 'warn', latestTitle, `latest is ${latest} and has no provenance attestation (dist.attestations is absent): it was not published through trusted publishing or --provenance.${older}`));
  }
  return checks;
}

// fnmatch-style ref patterns used by rulesets: * stays inside one path
// segment, ** crosses segments.
function refMatches(pattern, ref, defaultBranch) {
  if (pattern === '~ALL') return true;
  if (pattern === '~DEFAULT_BRANCH') return ref === `refs/heads/${defaultBranch}`;
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') { if (pattern[index + 1] === '*') { source += '.*'; index += 1; } else source += '[^/]*'; }
    else if (character === '?') source += '[^/]';
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`).test(ref);
}

function rulesetApplies(ruleset, ref, defaultBranch) {
  const refName = isMap(ruleset.conditions) && isMap(ruleset.conditions.ref_name) ? ruleset.conditions.ref_name : null;
  if (!refName) return true;
  const include = Array.isArray(refName.include) ? refName.include : [];
  const exclude = Array.isArray(refName.exclude) ? refName.exclude : [];
  return include.some((pattern) => refMatches(String(pattern), ref, defaultBranch)) && !exclude.some((pattern) => refMatches(String(pattern), ref, defaultBranch));
}

const TITLES = {
  'github-tag-absent': 'The tag does not exist on GitHub yet',
  'github-commit-on-default': 'The commit to tag is on the default branch',
  'github-ci-green': 'Latest CI on the default branch is green',
  'github-tag-ruleset': 'A ruleset protects version tags',
  'github-environment': 'The publish environment requires reviewers',
  'github-environment-policy': 'The environment lets this tag deploy',
  'github-required-checks': 'Required status checks match workflow jobs',
};

async function checkGitHub(context, deps) {
  const { pkg, tag, root, workflows, publishJob } = context;
  const skipAll = (message) => Object.entries(TITLES).map(([id, title]) => result(id, 'skipped', title, message));
  const slug = githubSlug(pkg);
  if (!slug) return skipAll('package.json "repository" is not a github.com URL.');
  const base = `repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}`;
  const client = await githubClient(deps, base);
  if (!client) return skipAll('Neither an authenticated gh CLI nor GITHUB_TOKEN is available.');
  if (client.probe.status !== 200 || !isMap(client.probe.data)) {
    return skipAll(client.probe.status === 0 ? `GitHub could not be reached through the ${client.via}.` : `GitHub answered HTTP ${client.probe.status} for ${slug.owner}/${slug.repo} through the ${client.via}.`);
  }
  const defaultBranch = typeof client.probe.data.default_branch === 'string' ? client.probe.data.default_branch : 'main';
  const unavailable = (response) => (response.status === 0 ? 'GitHub could not be reached.' : `GitHub answered HTTP ${response.status}; the credentials may lack access to this setting.`);
  const checks = [];

  // Tag
  const safeTag = /^[A-Za-z0-9._+-]+$/.test(tag);
  if (!safeTag) checks.push(result('github-tag-absent', 'skipped', TITLES['github-tag-absent'], 'The tag has characters this check does not send to GitHub.'));
  else {
    const ref = await client.get(`${base}/git/ref/tags/${encodeURIComponent(tag)}`);
    const exact = ref.status === 200 && isMap(ref.data) && ref.data.ref === `refs/tags/${tag}`;
    if (exact) checks.push(result('github-tag-absent', 'fail', TITLES['github-tag-absent'], `${tag} already exists on ${slug.owner}/${slug.repo}; pushing it again is rejected or starts nothing.`));
    else if (ref.status === 404 || ref.status === 200) checks.push(result('github-tag-absent', 'pass', TITLES['github-tag-absent'], `${tag} is not on ${slug.owner}/${slug.repo}.`));
    else checks.push(result('github-tag-absent', 'skipped', TITLES['github-tag-absent'], unavailable(ref)));
  }

  // Commit on the default branch
  const commit = await resolveCommit(deps, root, safeTag ? tag : 'HEAD');
  if (!commit.sha) checks.push(result('github-commit-on-default', 'skipped', TITLES['github-commit-on-default'], `No commit to check: ${commit.reason}.`));
  else {
    const compare = await client.get(`${base}/compare/${encodeURIComponent(defaultBranch)}...${commit.sha}`);
    const where = `${short(commit.sha)} (${commit.from})`;
    if (compare.status === 200 && isMap(compare.data)) {
      const state = compare.data.status;
      if (state === 'identical') checks.push(result('github-commit-on-default', 'pass', TITLES['github-commit-on-default'], `${where} is the tip of ${defaultBranch}.`));
      else if (state === 'behind') checks.push(result('github-commit-on-default', 'pass', TITLES['github-commit-on-default'], `${where} is on ${defaultBranch}, ${compare.data.behind_by ?? 'some'} commits behind its tip.`));
      else checks.push(result('github-commit-on-default', 'fail', TITLES['github-commit-on-default'], `${where} is not on ${defaultBranch} (GitHub compares it as "${state}"). Merge the release pull request first, then tag the merge commit.`));
    } else if (compare.status === 404) checks.push(result('github-commit-on-default', 'fail', TITLES['github-commit-on-default'], `${where} is not on GitHub. Push and merge it into ${defaultBranch} before tagging.`));
    else checks.push(result('github-commit-on-default', 'skipped', TITLES['github-commit-on-default'], unavailable(compare)));
  }

  // CI
  const runs = await client.get(`${base}/actions/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=40`);
  if (runs.status !== 200 || !isMap(runs.data) || !Array.isArray(runs.data.workflow_runs)) checks.push(result('github-ci-green', 'skipped', TITLES['github-ci-green'], unavailable(runs)));
  else {
    // Only workflow files of this repository count. Dependabot and code
    // scanning report "dynamic" runs that are not the project's CI.
    const own = runs.data.workflow_runs.filter((run) => isMap(run) && run.head_branch === defaultBranch && run.event !== 'pull_request' && run.event !== 'pull_request_target'
      && typeof run.path === 'string' && run.path.startsWith('.github/workflows/') && !(publishJob && run.path.split('@')[0] === publishJob.workflow.file));
    // Per workflow: the run for the commit being tagged if there is one,
    // else the newest (the API lists newest first).
    const latest = new Map();
    for (const run of own) {
      const chosen = latest.get(run.workflow_id);
      if (!chosen || (commit.sha && chosen.head_sha !== commit.sha && run.head_sha === commit.sha)) latest.set(run.workflow_id, run);
    }
    const list = [...latest.values()];
    const describe = (run) => ({ message: `${run.name ?? run.path}: ${run.status === 'completed' ? run.conclusion : run.status} at ${short(run.head_sha ?? '')}` });
    const bad = list.filter((run) => run.status === 'completed' && !['success', 'skipped', 'neutral'].includes(run.conclusion));
    const running = list.filter((run) => run.status !== 'completed');
    const elsewhere = commit.sha ? list.filter((run) => run.head_sha !== commit.sha) : [];
    const of = commit.sha && elsewhere.length === 0 ? ` for ${short(commit.sha)}` : '';
    if (list.length === 0) checks.push(result('github-ci-green', 'warn', TITLES['github-ci-green'], `No runs of this repository's workflows found on ${defaultBranch}.`));
    else if (bad.length > 0) checks.push(result('github-ci-green', 'fail', TITLES['github-ci-green'], `${bad.length} of ${list.length} workflows on ${defaultBranch} did not succeed in their latest run${of}.`, bad.map(describe)));
    else if (running.length > 0) checks.push(result('github-ci-green', 'warn', TITLES['github-ci-green'], `${running.length} workflow runs on ${defaultBranch} have not finished.`, running.map(describe)));
    else if (elsewhere.length > 0) checks.push(result('github-ci-green', 'warn', TITLES['github-ci-green'], `The latest runs on ${defaultBranch} succeeded, but none of them is for ${short(commit.sha)}, the commit to tag.`, elsewhere.map(describe)));
    else checks.push(result('github-ci-green', 'pass', TITLES['github-ci-green'], `${list.length === 1 ? 'The workflow run' : `All ${list.length} workflow runs`} on ${defaultBranch}${of} succeeded (${list.map((run) => run.name ?? run.path).join(', ')}).`));
  }

  // Tag ruleset
  const rulesets = await client.get(`${base}/rulesets?per_page=100&includes_parents=true`);
  if (rulesets.status !== 200 || !Array.isArray(rulesets.data)) checks.push(result('github-tag-ruleset', 'skipped', TITLES['github-tag-ruleset'], unavailable(rulesets)));
  else {
    const protectedBy = new Set();
    const names = [];
    const candidates = rulesets.data.filter((entry) => isMap(entry) && entry.target === 'tag' && entry.enforcement === 'active' && Number.isInteger(entry.id)).slice(0, 20);
    for (const entry of candidates) {
      const detail = await client.get(`${base}/rulesets/${entry.id}`);
      if (detail.status !== 200 || !isMap(detail.data) || !rulesetApplies(detail.data, `refs/tags/${tag}`, defaultBranch)) continue;
      names.push(String(detail.data.name ?? entry.id));
      for (const rule of Array.isArray(detail.data.rules) ? detail.data.rules : []) if (isMap(rule) && typeof rule.type === 'string') protectedBy.add(rule.type);
    }
    const deletion = protectedBy.has('deletion');
    const update = protectedBy.has('update') || protectedBy.has('non_fast_forward');
    if (deletion && update) checks.push(result('github-tag-ruleset', 'pass', TITLES['github-tag-ruleset'], `Ruleset ${names.map((name) => `"${name}"`).join(', ')} blocks deleting and moving ${tag}.`));
    else if (names.length > 0) checks.push(result('github-tag-ruleset', 'warn', TITLES['github-tag-ruleset'], `Ruleset ${names.map((name) => `"${name}"`).join(', ')} applies to ${tag} but does not block ${deletion ? 'updates' : update ? 'deletion' : 'deletion or updates'}.`));
    else checks.push(result('github-tag-ruleset', 'warn', TITLES['github-tag-ruleset'], `No active tag ruleset applies to ${tag}: anyone with write access can delete the tag and push it again on another commit.`));
  }

  // Environment
  const environment = publishJob?.environment ?? null;
  const policyTitle = TITLES['github-environment-policy'];
  if (!environment) {
    checks.push(result('github-environment', 'skipped', TITLES['github-environment'], 'The publish workflow names no environment.'));
    checks.push(result('github-environment-policy', 'skipped', policyTitle, 'The publish workflow names no environment.'));
  } else if (environment.includes('${{')) {
    checks.push(result('github-environment', 'skipped', TITLES['github-environment'], 'The environment name is an expression and cannot be resolved here.'));
    checks.push(result('github-environment-policy', 'skipped', policyTitle, 'The environment name is an expression and cannot be resolved here.'));
  } else {
    const environmentPath = `${base}/environments/${encodeURIComponent(environment)}`;
    const response = await client.get(environmentPath);
    if (response.status === 404) {
      checks.push(result('github-environment', 'warn', TITLES['github-environment'], `Environment "${environment}" does not exist. GitHub creates it on the first run, with no protection rules.`));
      checks.push(result('github-environment-policy', 'skipped', policyTitle, `Environment "${environment}" does not exist.`));
    } else if (response.status !== 200 || !isMap(response.data)) {
      checks.push(result('github-environment', 'skipped', TITLES['github-environment'], unavailable(response)));
      checks.push(result('github-environment-policy', 'skipped', policyTitle, unavailable(response)));
    } else {
      const rules = Array.isArray(response.data.protection_rules) ? response.data.protection_rules : [];
      const reviewers = rules.filter((rule) => isMap(rule) && rule.type === 'required_reviewers').flatMap((rule) => (Array.isArray(rule.reviewers) ? rule.reviewers : []));
      checks.push(reviewers.length > 0
        ? result('github-environment', 'pass', TITLES['github-environment'], `Environment "${environment}" needs approval from ${reviewers.length} required reviewer${reviewers.length === 1 ? '' : 's'} before a publish runs.`)
        : result('github-environment', 'warn', TITLES['github-environment'], `Environment "${environment}" exists but has no required reviewers, so a pushed tag publishes without anyone approving.`));

      // Which refs may deploy to the environment. A policy that leaves the
      // tag out makes GitHub reject the publish job before it starts.
      const policy = response.data.deployment_branch_policy;
      if (!isMap(policy)) checks.push(result('github-environment-policy', 'warn', policyTitle, `Environment "${environment}" accepts deployments from any branch or tag. Limit it to the release tags (for example a tag rule "v*").`));
      else if (policy.custom_branch_policies !== true) checks.push(result('github-environment-policy', 'fail', policyTitle, `Environment "${environment}" only accepts deployments from protected branches, so the job started by tag ${tag} is rejected. Add a tag rule such as "v*".`));
      else {
        const listed = await client.get(`${environmentPath}/deployment-branch-policies?per_page=100`);
        if (listed.status !== 200 || !isMap(listed.data) || !Array.isArray(listed.data.branch_policies)) checks.push(result('github-environment-policy', 'skipped', policyTitle, unavailable(listed)));
        else {
          const entries = listed.data.branch_policies.filter((entry) => isMap(entry) && typeof entry.name === 'string');
          const allowing = entries.find((entry) => entry.type === 'tag' && refMatches(entry.name, tag, defaultBranch));
          const describeEntry = (entry) => `${entry.type === 'tag' ? 'tag' : 'branch'} "${entry.name}"`;
          checks.push(allowing
            ? result('github-environment-policy', 'pass', policyTitle, `Environment "${environment}" allows ${describeEntry(allowing)}, which matches ${tag}.`)
            : result('github-environment-policy', 'fail', policyTitle, `Environment "${environment}" allows only ${entries.map(describeEntry).join(', ') || 'nothing'}; tag ${tag} matches none of them, so the publish job is rejected.`));
        }
      }
    }
  }

  // Required status checks against job names
  const required = new Map();
  let readable = false;
  const branchRules = await client.get(`${base}/rules/branches/${encodeURIComponent(defaultBranch)}?per_page=100`);
  if (branchRules.status === 200 && Array.isArray(branchRules.data)) {
    readable = true;
    for (const rule of branchRules.data) {
      if (!isMap(rule) || rule.type !== 'required_status_checks' || !isMap(rule.parameters)) continue;
      for (const entry of Array.isArray(rule.parameters.required_status_checks) ? rule.parameters.required_status_checks : []) {
        if (isMap(entry) && typeof entry.context === 'string') required.set(entry.context, { source: 'ruleset', external: Number.isInteger(entry.integration_id) && entry.integration_id !== GITHUB_ACTIONS_APP_ID });
      }
    }
  }
  const classic = await client.get(`${base}/branches/${encodeURIComponent(defaultBranch)}/protection/required_status_checks`);
  if (classic.status === 200 && isMap(classic.data)) {
    readable = true;
    for (const entry of Array.isArray(classic.data.checks) ? classic.data.checks : []) {
      if (isMap(entry) && typeof entry.context === 'string' && !required.has(entry.context)) required.set(entry.context, { source: 'branch protection', external: Number.isInteger(entry.app_id) && entry.app_id !== GITHUB_ACTIONS_APP_ID });
    }
    for (const name of Array.isArray(classic.data.contexts) ? classic.data.contexts : []) if (typeof name === 'string' && !required.has(name)) required.set(name, { source: 'branch protection', external: false });
  }
  if (!readable) checks.push(result('github-required-checks', 'skipped', TITLES['github-required-checks'], unavailable(branchRules)));
  else if (required.size === 0) checks.push(result('github-required-checks', 'warn', TITLES['github-required-checks'], `${defaultBranch} has no required status checks, so a release pull request can merge with failing CI.`));
  else {
    const names = jobCheckNames(workflows);
    const unparsed = workflows.filter((workflow) => workflow.parseError).length;
    const missing = [];
    let external = 0;
    for (const [name, info] of required) {
      if (info.external) { external += 1; continue; }
      if (names.some((job) => job.pattern.test(name))) continue;
      const stale = names.find((job) => job.names && job.loose.test(name));
      missing.push({ message: stale
        ? `"${name}" is required by a ${info.source}, but the matrix of job "${stale.jobId}" in ${stale.file} no longer produces it (it produces: ${stale.names.join('; ')})`
        : `"${name}" is required by a ${info.source} but no job in .github/workflows/ reports that name` });
    }
    const note = `${external > 0 ? ` ${external} belong to another app and were not compared.` : ''}${unparsed > 0 ? ` ${unparsed} workflow files could not be parsed, so their jobs are unknown.` : ''}`;
    checks.push(missing.length > 0
      ? result('github-required-checks', 'fail', TITLES['github-required-checks'], `${missing.length} of ${required.size} required checks on ${defaultBranch} can never report, so no pull request can merge until the rule or the job name is fixed.${note}`, missing)
      : result('github-required-checks', 'pass', TITLES['github-required-checks'], `All ${required.size} required checks on ${defaultBranch} match a workflow job.${note}`));
  }
  return checks;
}

export async function runOnline(context, deps) {
  return [...(await checkRegistry(context, deps)), ...(await checkGitHub(context, deps))];
}
