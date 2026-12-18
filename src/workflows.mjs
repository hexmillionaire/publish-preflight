// Loads .github/workflows/*.yml and answers questions about them. The files
// are only read and parsed; nothing in them is ever run.
import { listRepoFiles, readRepoFile } from './safe-fs.mjs';
import { parseYaml, stripComment } from './yaml.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function loadWorkflows(root) {
  const listing = await listRepoFiles(root, '.github/workflows', { maxDepth: 0, maxFiles: 200 });
  const workflows = [];
  const unreadable = listing.skipped.map((file) => ({ file, reason: 'symlink' }));
  if (listing.status === 'symlink') unreadable.push({ file: '.github/workflows', reason: 'symlink' });
  for (const file of listing.files) {
    if (!/\.ya?ml$/i.test(file)) continue;
    const read = await readRepoFile(root, file);
    if (read.status !== 'ok') { unreadable.push({ file, reason: read.status }); continue; }
    const text = read.buffer.toString('utf8');
    const workflow = { file, name: file.split('/').at(-1), text, lines: text.split(/\r\n|\r|\n/), doc: null, parseError: null };
    try {
      const doc = parseYaml(text);
      if (isMap(doc)) workflow.doc = doc;
      else workflow.parseError = 'not a mapping';
    } catch (error) {
      workflow.parseError = error.message;
    }
    workflows.push(workflow);
  }
  return { workflows, unreadable };
}

export function jobsOf(workflow) {
  const jobs = workflow.doc?.jobs;
  return isMap(jobs) ? Object.entries(jobs).filter(([, job]) => isMap(job)) : [];
}

function runScripts(job) {
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return steps.filter((step) => isMap(step) && typeof step.run === 'string').map((step) => step.run);
}

// The `npm publish ...` command lines of a job, shell comments removed.
function publishCommands(job) {
  const commands = [];
  for (const script of runScripts(job)) {
    for (const raw of script.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('#')) continue;
      const match = /(?:^|[\s;&|(])npm\s+publish\b(.*)$/.exec(line);
      if (match) commands.push(`npm publish${match[1]}`.trim());
    }
  }
  return commands;
}

// GitHub's filter patterns for branches and tags: * ** ? + [] and a leading !.
export function filterPatternToRegExp(pattern) {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      if (pattern[index + 1] === '*') { source += '.*'; index += 1; } else source += '[^/]*';
    } else if (character === '?' || character === '+') {
      source += source === '' ? `\\${character}` : character;
    } else if (character === '[') {
      const close = pattern.indexOf(']', index + 1);
      if (close === -1) source += '\\[';
      else { source += `[${pattern.slice(index + 1, close).replace(/\\/g, '\\\\').replace(/\[/g, '\\[')}]`; index = close; }
    } else if (character === '\\' && index + 1 < pattern.length) {
      source += escapeRegExp(pattern[index + 1]); index += 1;
    } else source += escapeRegExp(character);
  }
  return new RegExp(`^${source}$`);
}

export function matchesFilter(patterns, name) {
  let matched = false;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue;
    try {
      if (pattern.startsWith('!')) { if (filterPatternToRegExp(pattern.slice(1)).test(name)) matched = false; }
      else if (filterPatternToRegExp(pattern).test(name)) matched = true;
    } catch { /* an unreadable pattern matches nothing */ }
  }
  return matched;
}

const asList = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

// How a workflow reacts to pushing `tag`:
// { runs: true|false, reason } for push triggers, { runs: null, reason } otherwise.
export function tagTrigger(workflow, tag) {
  const on = workflow.doc?.on;
  let push;
  let events;
  if (typeof on === 'string') events = [on];
  else if (Array.isArray(on)) events = on.filter((event) => typeof event === 'string');
  else if (isMap(on)) { events = Object.keys(on); push = on.push; }
  else return { runs: null, reason: 'no "on:" trigger found' };
  if (!events.includes('push')) return { runs: null, reason: `triggers on ${events.join(', ') || 'nothing'}, not on a tag push` };
  if (!isMap(push)) return { runs: true, reason: 'runs on every push, tags included' };
  if (push.tags !== undefined && push.tags !== null) {
    const patterns = asList(push.tags).map(String);
    if (matchesFilter(patterns, tag)) return { runs: true, reason: `tags filter ${patterns.join(', ')} matches ${tag}` };
    return { runs: false, reason: `tags filter ${patterns.join(', ')} does not match ${tag}` };
  }
  if (push['tags-ignore'] !== undefined && push['tags-ignore'] !== null) {
    const patterns = asList(push['tags-ignore']).map(String);
    if (matchesFilter(patterns, tag)) return { runs: false, reason: `tags-ignore ${patterns.join(', ')} excludes ${tag}` };
    return { runs: true, reason: 'push trigger with tags-ignore that does not exclude the tag' };
  }
  if (push.branches !== undefined || push['branches-ignore'] !== undefined) return { runs: false, reason: 'the push trigger filters on branches only, so a tag push does not start it' };
  return { runs: true, reason: 'runs on every push, tags included' };
}

function idTokenWrite(permissions) {
  if (permissions === 'write-all') return true;
  return isMap(permissions) && permissions['id-token'] === 'write';
}

function environmentName(job) {
  if (typeof job.environment === 'string') return job.environment;
  if (isMap(job.environment) && typeof job.environment.name === 'string') return job.environment.name;
  return null;
}

// Every job that runs `npm publish`, with what the checks need to know.
export function publishJobs(workflows, tag) {
  const found = [];
  for (const workflow of workflows) {
    for (const [id, job] of jobsOf(workflow)) {
      const commands = publishCommands(job);
      if (commands.length === 0) continue;
      // Job-level permissions replace the workflow-level block entirely.
      const permissions = job.permissions !== undefined ? job.permissions : workflow.doc.permissions;
      found.push({
        workflow,
        jobId: id,
        commands,
        trigger: tagTrigger(workflow, tag),
        idToken: idTokenWrite(permissions),
        environment: environmentName(job),
        provenanceFlag: commands.some((command) => /(?:^|\s)--provenance(?:[\s=]|$)/.test(command)),
        accessPublic: commands.some((command) => /(?:^|\s)--access[\s=]+public(?:\s|$)/.test(command)),
      });
    }
  }
  return found;
}

function lineScan(workflows, visit) {
  for (const workflow of workflows) {
    workflow.lines.forEach((raw, index) => {
      const line = stripComment(raw);
      if (line.trim() !== '') visit(workflow, line, index + 1);
    });
  }
}

// `uses:` references that are not pinned to a full commit SHA.
export function unpinnedUses(workflows) {
  const findings = [];
  let total = 0;
  lineScan(workflows, (workflow, line, number) => {
    const match = /^\s*(?:-\s+)?uses\s*:\s*(\S.*)$/.exec(line);
    if (!match) return;
    const reference = match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    total += 1;
    if (reference.startsWith('./')) return;
    if (reference.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(reference)) findings.push({ file: workflow.file, line: number, message: `${reference} is not pinned to a sha256 digest` });
      return;
    }
    if (!/@[0-9a-f]{40}$/.test(reference)) findings.push({ file: workflow.file, line: number, message: `${reference} is not pinned to a 40-character commit SHA` });
  });
  return { findings, total };
}

// Lines that hand a stored npm token to a step.
export function storedTokens(workflows) {
  const findings = [];
  lineScan(workflows, (workflow, line, number) => {
    const assigned = /\b(NODE_AUTH_TOKEN|NPM_TOKEN|NPM_AUTH_TOKEN)\s*:\s*.*\bsecrets\./.exec(line);
    const named = /\bsecrets\.([A-Za-z0-9_]*NPM[A-Za-z0-9_]*|NODE_AUTH_TOKEN)\b/i.exec(line);
    if (assigned) findings.push({ file: workflow.file, line: number, message: `${assigned[1]} is set from a repository secret` });
    else if (named) findings.push({ file: workflow.file, line: number, message: `secrets.${named[1]} is used` });
  });
  return findings;
}

// The check names GitHub reports for the jobs in these workflows. A matrix
// job or a name built from an expression becomes a pattern.
export function jobCheckNames(workflows) {
  const names = [];
  for (const workflow of workflows) {
    for (const [id, job] of jobsOf(workflow)) {
      const display = typeof job.name === 'string' && job.name !== '' ? job.name : id;
      let source = display.split(/\$\{\{.*?\}\}/).map(escapeRegExp).join('.*');
      if (typeof job.uses === 'string') source += ' / .+';
      else if (!display.includes('${{') && isMap(job.strategy) && job.strategy.matrix !== undefined && job.strategy.matrix !== null) source += '(?: \\(.+\\))?';
      names.push({ file: workflow.file, jobId: id, display, pattern: new RegExp(`^${source}$`) });
    }
  }
  return names;
}
