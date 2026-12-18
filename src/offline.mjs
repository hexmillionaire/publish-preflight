// Checks that need only the files in the repository.
import { createHash } from 'node:crypto';
import { listRepoFiles } from './safe-fs.mjs';
import { publishJobs, storedTokens, unpinnedUses } from './workflows.mjs';

export const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
const SEMVER_ONLY = new RegExp(`^${SEMVER}$`);
const MAX_FINDINGS = 50;
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc|html?|json|ya?ml)$/i;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const result = (id, status, title, message, findings = []) => ({ id, scope: 'offline', status, title, message, findings });
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function checkPackage({ pkg }) {
  const title = 'package.json can be published';
  if (pkg.private === true) return result('package-publishable', 'fail', title, '"private": true makes npm refuse to publish.');
  if (!SEMVER_ONLY.test(pkg.version)) return result('package-publishable', 'fail', title, `version ${pkg.version} is not a valid semantic version.`);
  return result('package-publishable', 'pass', title, `${pkg.name} ${pkg.version} is not private and has a valid version.`);
}

function checkTag({ pkg, tag, tagGiven }) {
  const title = 'Tag matches package.json version';
  const expected = `v${pkg.version}`;
  if (tag !== expected) return result('tag-version', 'fail', title, `Tag ${tag} does not match package.json version ${pkg.version} (expected ${expected}).`);
  return result('tag-version', 'pass', title, tagGiven ? `${tag} matches version ${pkg.version}.` : `Tag ${tag} was inferred from package.json; pass --tag to check the tag you intend to push.`);
}

function parseChangelog(text) {
  const sections = [];
  let current = null;
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    const heading = /^##(?!#)\s*(.*?)\s*$/.exec(line);
    if (heading) { current = { heading: heading[1], line: index + 1, entries: 0 }; sections.push(current); return; }
    if (current && line.trim() !== '' && !/^#{1,6}\s/.test(line) && !/^\s*<!--.*-->\s*$/.test(line)) current.entries += 1;
  });
  return sections;
}

async function checkChangelog(context) {
  const sectionTitle = 'CHANGELOG has a section for this version';
  const unreleasedTitle = 'Release notes are not left under Unreleased';
  const version = context.pkg.version;
  const file = await context.text('CHANGELOG.md');
  if (file === null) {
    return [
      result('changelog-section', 'fail', sectionTitle, `CHANGELOG.md is missing or unreadable, so there is no "## ${version}" section.`),
      result('changelog-unreleased', 'skipped', unreleasedTitle, 'No CHANGELOG.md to read.'),
    ];
  }
  const sections = parseChangelog(file);
  const versionHeading = new RegExp(`^\\[?v?(${SEMVER})\\]?(?:$|[\\s(:,-])`);
  const section = sections.find((entry) => versionHeading.exec(entry.heading)?.[1] === version);
  const unreleased = sections.find((entry) => /^\[?unreleased\]?(?:$|[\s(:,-])/i.test(entry.heading));
  const pending = unreleased ? unreleased.entries : 0;
  const checks = [];
  if (section) checks.push(result('changelog-section', 'pass', sectionTitle, `"## ${section.heading}" at CHANGELOG.md:${section.line}.`));
  else checks.push(result('changelog-section', 'fail', sectionTitle, `CHANGELOG.md has no "## ${version}" heading.`));
  if (pending === 0) checks.push(result('changelog-unreleased', 'pass', unreleasedTitle, unreleased ? 'The Unreleased section is empty.' : 'There is no Unreleased section.'));
  else if (!section) {
    checks.push(result('changelog-unreleased', 'fail', unreleasedTitle, `${plural(pending, 'line')} still under "## ${unreleased.heading}" and no "## ${version}" section: rename or move them before tagging.`, [{ file: 'CHANGELOG.md', line: unreleased.line, message: `"## ${unreleased.heading}" still holds the notes for ${version}` }]));
  } else {
    checks.push(result('changelog-unreleased', 'warn', unreleasedTitle, `${plural(pending, 'line')} under "## ${unreleased.heading}" would ship without being listed under ${version}.`, [{ file: 'CHANGELOG.md', line: unreleased.line, message: `"## ${unreleased.heading}" is not empty` }]));
  }
  return checks;
}

// "owner/repo" for a github.com repository field, else null.
export function githubSlug(pkg) {
  const value = typeof pkg.repository === 'string' ? pkg.repository : isMap(pkg.repository) && typeof pkg.repository.url === 'string' ? pkg.repository.url : null;
  if (!value) return null;
  const match = /^(?:git\+)?(?:https?:\/\/|ssh:\/\/git@|git:\/\/|git@)?(?:www\.)?github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(value)
    || /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:#.*)?$/.exec(value)
    || /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+?)(?:#.*)?$/.exec(value);
  return match ? { owner: match[1], repo: match[2] } : null;
}

function entryFiles(pkg) {
  const files = new Set();
  const add = (value) => { if (typeof value === 'string' && /\.(c|m)?js$/.test(value)) files.add(value.replace(/^\.\//, '')); };
  add(pkg.main);
  const exported = isMap(pkg.exports) && pkg.exports['.'] !== undefined ? pkg.exports['.'] : pkg.exports;
  if (typeof exported === 'string') add(exported);
  else if (isMap(exported)) for (const key of ['import', 'default', 'require', 'node']) add(exported[key]);
  return [...files];
}

async function checkPins(context) {
  const title = 'Version pins agree with package.json';
  const { pkg, root } = context;
  const { name, version } = pkg;
  const findings = [];
  let scanned = 0;
  const add = (file, line, message) => { if (findings.length < MAX_FINDINGS) findings.push({ file, line, message }); };

  const before = name.startsWith('@') ? '(?<![\\w-])' : '(?<![\\w@/.-])';
  const pin = new RegExp(`${before}${escapeRegExp(name)}@v?(${SEMVER})`, 'g');
  const download = new RegExp(`/releases/download/v?(${SEMVER})/([^\\s"'<>)\\]]*?)-v?(${SEMVER})\\.tgz`, 'g');
  const slug = githubSlug(pkg);
  const packName = name.replace(/^@/, '').replace('/', '-');

  const docs = await listRepoFiles(root, 'docs');
  for (const skipped of docs.skipped) context.unreadable.push({ file: skipped, reason: 'symlink' });
  if (docs.status === 'symlink') context.unreadable.push({ file: 'docs', reason: 'symlink' });
  const textFiles = ['README.md', 'llms.txt', ...docs.files.filter((file) => DOC_FILE.test(file))];
  for (const file of textFiles) {
    const text = await context.text(file);
    if (text === null) continue;
    scanned += 1;
    text.split(/\r\n|\r|\n/).forEach((line, index) => {
      for (const match of line.matchAll(pin)) {
        if (match[1] !== version) add(file, index + 1, `${name}@${match[1]} (package.json is ${version})`);
      }
      for (const match of line.matchAll(download)) {
        const ours = (slug && line.toLowerCase().includes(`${slug.owner}/${slug.repo}/releases/download`.toLowerCase())) || match[2] === packName || (!slug && match[2] !== '');
        if (!ours) continue;
        if (match[1] !== version) add(file, index + 1, `release download URL uses tag v${match[1]} (package.json is ${version})`);
        if (match[3] !== version) add(file, index + 1, `release download URL names ${match[2]}-${match[3]}.tgz (package.json is ${version})`);
      }
    });
  }

  const server = await context.text('server.json');
  if (server !== null) {
    scanned += 1;
    let manifest = null;
    try { manifest = JSON.parse(server); } catch { add('server.json', undefined, 'is not valid JSON, so its version fields were not checked'); }
    if (isMap(manifest)) {
      const lines = server.split(/\r\n|\r|\n/);
      const lineOf = (value, from = 0) => {
        const index = lines.findIndex((line, number) => number >= from && line.includes('"version"') && line.includes(JSON.stringify(value)));
        return index === -1 ? undefined : index + 1;
      };
      if (typeof manifest.version === 'string' && manifest.version !== version) add('server.json', lineOf(manifest.version), `"version" is ${manifest.version} (package.json is ${version})`);
      const packages = Array.isArray(manifest.packages) ? manifest.packages : [];
      packages.forEach((entry, index) => {
        if (!isMap(entry) || typeof entry.version !== 'string') return;
        const identifier = entry.identifier ?? entry.name;
        if (typeof identifier === 'string' && identifier !== name) return;
        if (entry.version !== version) add('server.json', lineOf(entry.version, Math.max(0, lines.findIndex((line) => line.includes('"packages"')))), `packages[${index}].version is ${entry.version} (package.json is ${version})`);
      });
    }
  }

  for (const file of entryFiles(pkg)) {
    const text = await context.text(file);
    if (text === null) continue;
    scanned += 1;
    text.split(/\r\n|\r|\n/).forEach((line, index) => {
      const match = /^\s*(?:export\s+)?(?:const|let|var)\s+VERSION\s*=\s*(['"`])([^'"`]+)\1/.exec(line);
      if (match && SEMVER_ONLY.test(match[2]) && match[2] !== version) add(file, index + 1, `VERSION is ${match[2]} (package.json is ${version})`);
    });
  }

  if (findings.length > 0) return result('version-pins', 'fail', title, `${plural(findings.length, 'version pin')} ${findings.length === 1 ? 'disagrees' : 'disagree'} with package.json ${version}.`, findings);
  return result('version-pins', 'pass', title, `No stale pins in ${plural(scanned, 'file')} (README.md, docs/, llms.txt, server.json, entry file).`);
}

function checkWorkflows(context) {
  const { workflows, tag } = context;
  const titles = {
    'workflow-publish': 'A workflow runs npm publish',
    'workflow-tag-trigger': 'The publish workflow runs on a tag push',
    'workflow-id-token': 'The publish job has id-token: write',
    'workflow-environment': 'The publish job names an environment',
    'workflow-provenance': 'npm publish asks for provenance',
    'workflow-no-token': 'No stored npm token in workflows',
    'actions-pinned': 'Actions are pinned to commit SHAs',
  };
  const checks = [];
  const unparsed = workflows.filter((workflow) => workflow.parseError);
  const unparsedNote = unparsed.length > 0 ? ` ${plural(unparsed.length, 'workflow file')} could not be parsed: ${unparsed.map((workflow) => workflow.file).join(', ')}.` : '';
  const jobs = publishJobs(workflows, tag);
  // Prefer the job a tag push would actually start.
  const job = jobs.find((candidate) => candidate.trigger.runs === true) ?? jobs[0] ?? null;
  context.publishJob = job;

  if (!job) {
    const message = workflows.length === 0 ? 'No workflow files under .github/workflows/.' : `None of the ${plural(workflows.length, 'workflow')} runs "npm publish".${unparsedNote}`;
    checks.push(result('workflow-publish', 'fail', titles['workflow-publish'], message));
    for (const id of ['workflow-tag-trigger', 'workflow-id-token', 'workflow-environment', 'workflow-provenance']) checks.push(result(id, 'skipped', titles[id], 'No publish workflow to inspect.'));
  } else {
    const where = `${job.workflow.file} job "${job.jobId}"`;
    const others = jobs.filter((candidate) => candidate !== job).map((candidate) => `${candidate.workflow.file} job "${candidate.jobId}"`);
    checks.push(result('workflow-publish', 'pass', titles['workflow-publish'], `${where} runs "${job.commands[0]}".${others.length > 0 ? ` Also publishing: ${others.join(', ')}.` : ''}`));
    checks.push(result('workflow-tag-trigger', job.trigger.runs === true ? 'pass' : 'fail', titles['workflow-tag-trigger'], `${job.workflow.file}: ${job.trigger.reason}.`));
    checks.push(job.idToken
      ? result('workflow-id-token', 'pass', titles['workflow-id-token'], `${where} can request an OIDC token.`)
      : result('workflow-id-token', 'fail', titles['workflow-id-token'], `${where} has no "id-token: write" permission, so npm cannot verify the workflow and trusted publishing is rejected.`));
    checks.push(job.environment
      ? result('workflow-environment', 'pass', titles['workflow-environment'], `${where} uses environment "${job.environment}".`)
      : result('workflow-environment', 'fail', titles['workflow-environment'], `${where} names no environment, so there is no approval step and nothing to match the Trusted Publisher entry against.`));
    const configured = isMap(context.pkg.publishConfig) && context.pkg.publishConfig.provenance === true;
    if (job.provenanceFlag) checks.push(result('workflow-provenance', 'pass', titles['workflow-provenance'], '--provenance is on the npm publish command.'));
    else if (configured) checks.push(result('workflow-provenance', 'pass', titles['workflow-provenance'], 'publishConfig.provenance is true in package.json.'));
    else checks.push(result('workflow-provenance', 'warn', titles['workflow-provenance'], 'Neither --provenance nor publishConfig.provenance is set. Trusted publishing from a public repository adds provenance by itself; the flag makes a publish without it fail instead of passing silently.'));
  }

  const tokens = storedTokens(workflows);
  checks.push(tokens.length > 0
    ? result('workflow-no-token', 'fail', titles['workflow-no-token'], `${plural(tokens.length, 'line')} pass a stored npm token to a workflow. A long-lived token can publish from anywhere; trusted publishing needs none.`, tokens.slice(0, MAX_FINDINGS))
    : result('workflow-no-token', workflows.length === 0 ? 'skipped' : 'pass', titles['workflow-no-token'], workflows.length === 0 ? 'No workflow files.' : 'No NODE_AUTH_TOKEN or NPM_TOKEN taken from secrets.'));

  const uses = unpinnedUses(workflows);
  if (workflows.length === 0) checks.push(result('actions-pinned', 'skipped', titles['actions-pinned'], 'No workflow files.'));
  else if (uses.findings.length > 0) checks.push(result('actions-pinned', 'fail', titles['actions-pinned'], `${uses.findings.length} of ${plural(uses.total, '"uses:" reference')} can change without a commit to this repository.`, uses.findings.slice(0, MAX_FINDINGS)));
  else checks.push(result('actions-pinned', 'pass', titles['actions-pinned'], `All ${plural(uses.total, '"uses:" reference')} in ${plural(workflows.length, 'workflow')} are pinned.`));
  return checks;
}

async function checkLockfile(context) {
  const title = 'Lockfile agrees with package.json';
  const { pkg } = context;
  const findings = [];
  let present = 0;
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const text = await context.text(file);
    if (text === null) continue;
    present += 1;
    let lock;
    try { lock = JSON.parse(text); } catch { findings.push({ file, message: 'is not valid JSON' }); continue; }
    if (!isMap(lock)) { findings.push({ file, message: 'is not a JSON object' }); continue; }
    const rootPackage = isMap(lock.packages) && isMap(lock.packages['']) ? lock.packages[''] : null;
    const compare = (label, actual, expected) => { if (actual !== undefined && actual !== expected) findings.push({ file, message: `${label} is ${JSON.stringify(actual)} (package.json has ${JSON.stringify(expected)})` }); };
    compare('name', lock.name, pkg.name);
    compare('version', lock.version, pkg.version);
    if (rootPackage) {
      compare('packages[""].name', rootPackage.name, pkg.name);
      compare('packages[""].version', rootPackage.version, pkg.version);
    }
  }
  if (present === 0) return result('lockfile', 'skipped', title, 'No package-lock.json or npm-shrinkwrap.json.');
  if (findings.length > 0) return result('lockfile', 'fail', title, 'The lockfile was not regenerated after the version change; run "npm install --package-lock-only".', findings);
  return result('lockfile', 'pass', title, `Name and version match ${pkg.name} ${pkg.version}.`);
}

async function checkVendor(context) {
  const hashTitle = 'Vendored files match their recorded hashes';
  const sourceTitle = 'Vendored sources are pinned to a commit';
  const text = await context.text('vendor/source.json');
  if (text === null) {
    return [
      result('vendor-hashes', 'skipped', hashTitle, 'No vendor/source.json.'),
      result('vendor-source-pinned', 'skipped', sourceTitle, 'No vendor/source.json.'),
    ];
  }
  let manifest;
  try { manifest = JSON.parse(text); } catch { manifest = null; }
  if (!isMap(manifest) || !isMap(manifest.files)) {
    return [
      result('vendor-hashes', 'fail', hashTitle, 'vendor/source.json is not valid JSON with a "files" object.', [{ file: 'vendor/source.json', message: 'cannot be read as { "files": { "<name>": { "sha256": ... } } }' }]),
      result('vendor-source-pinned', 'skipped', sourceTitle, 'vendor/source.json could not be read.'),
    ];
  }
  const lines = text.split(/\r\n|\r|\n/);
  const lineOf = (needle) => { const index = lines.findIndex((line) => line.includes(needle)); return index === -1 ? undefined : index + 1; };
  const hashFindings = [];
  const sourceFindings = [];
  let hashed = 0;
  let sources = 0;
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (!isMap(entry)) continue;
    if (typeof entry.sha256 === 'string') {
      hashed += 1;
      const file = `vendor/${name}`;
      const read = await context.read(file);
      if (read.status !== 'ok') hashFindings.push({ file, message: `cannot be verified (${read.status})` });
      else {
        // Hash the bytes with CRLF folded to LF, so a checkout with
        // core.autocrlf gives the same digest as the recorded one.
        const normalised = Buffer.from(read.buffer.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
        const actual = createHash('sha256').update(normalised).digest('hex');
        if (actual !== entry.sha256.toLowerCase()) hashFindings.push({ file, message: `sha256 is ${actual}, vendor/source.json records ${entry.sha256}` });
      }
    }
    if (typeof entry.source === 'string') {
      sources += 1;
      if (!/(?:^|[/@#=])[0-9a-f]{40}(?:$|[/#?])/.test(entry.source)) sourceFindings.push({ file: 'vendor/source.json', line: lineOf(entry.source), message: `${name}: ${entry.source} names a tag or branch, which can move, instead of a commit SHA` });
    }
  }
  const checks = [];
  if (hashed === 0) checks.push(result('vendor-hashes', 'skipped', hashTitle, 'vendor/source.json records no sha256 values.'));
  else if (hashFindings.length > 0) checks.push(result('vendor-hashes', 'fail', hashTitle, `${hashFindings.length} of ${plural(hashed, 'vendored file')} differ from the recorded hash.`, hashFindings.slice(0, MAX_FINDINGS)));
  else checks.push(result('vendor-hashes', 'pass', hashTitle, `${plural(hashed, 'vendored file')} match vendor/source.json.`));
  if (sources === 0) checks.push(result('vendor-source-pinned', 'skipped', sourceTitle, 'vendor/source.json records no source URLs.'));
  else if (sourceFindings.length > 0) checks.push(result('vendor-source-pinned', 'warn', sourceTitle, `${sourceFindings.length} of ${plural(sources, 'source URL')} do not name a commit.`, sourceFindings.slice(0, MAX_FINDINGS)));
  else checks.push(result('vendor-source-pinned', 'pass', sourceTitle, `${plural(sources, 'source URL')} name a 40-character commit SHA.`));
  return checks;
}

function checkManifest(context) {
  const { pkg, publishJob } = context;
  const checks = [];
  const files = pkg.files;
  checks.push(Array.isArray(files) && files.length > 0
    ? result('package-files', 'pass', 'package.json has a files whitelist', `"files" lists ${files.length} ${files.length === 1 ? 'entry' : 'entries'}.`)
    : result('package-files', 'warn', 'package.json has a files whitelist', 'No "files" array: npm publishes everything that .npmignore or .gitignore does not exclude.'));

  const accessTitle = 'A scoped package publishes as public';
  if (!pkg.name.startsWith('@')) checks.push(result('publish-access', 'pass', accessTitle, `${pkg.name} is not scoped; unscoped packages are always public.`));
  else if (isMap(pkg.publishConfig) && pkg.publishConfig.access === 'public') checks.push(result('publish-access', 'pass', accessTitle, 'publishConfig.access is "public".'));
  else if (publishJob?.accessPublic) checks.push(result('publish-access', 'pass', accessTitle, `publishConfig.access is not set, but ${publishJob.workflow.file} passes --access public.`));
  else checks.push(result('publish-access', 'fail', accessTitle, 'publishConfig.access is not "public": npm treats a scoped package as private and rejects the first publish without a paid plan.'));

  const node = isMap(pkg.engines) ? pkg.engines.node : undefined;
  checks.push(typeof node === 'string' && node.trim() !== ''
    ? result('engines-node', 'pass', 'package.json declares engines.node', `engines.node is "${node}".`)
    : result('engines-node', 'warn', 'package.json declares engines.node', 'No engines.node: users on an unsupported Node.js get no warning at install.'));
  return checks;
}

export async function runOffline(context) {
  const checks = [checkPackage(context), checkTag(context), ...(await checkChangelog(context)), await checkPins(context), ...checkWorkflows(context), await checkLockfile(context), ...(await checkVendor(context)), ...checkManifest(context)];
  const seen = new Set();
  const unreadable = context.unreadable.filter((entry) => { const key = entry.file; if (seen.has(key)) return false; seen.add(key); return true; });
  checks.push(unreadable.length > 0
    ? result('files-readable', 'warn', 'Every file to check could be read', `${plural(unreadable.length, 'file')} skipped: symlinks are not followed and nothing over 1 MB is read.`, unreadable.slice(0, MAX_FINDINGS).map((entry) => ({ file: entry.file, message: `skipped (${entry.reason})` })))
    : result('files-readable', 'pass', 'Every file to check could be read', 'No symlinks or oversized files among the files checked.'));
  return checks;
}
