// publish-preflight: will this npm release publish, with provenance, and is
// the release path locked down? See README.md for the list of checks.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { escapeText } from './escape.mjs';
import { githubSlug, runOffline } from './offline.mjs';
import { defaultExec, runOnline } from './online.mjs';
import { readRepoFile } from './safe-fs.mjs';
import { loadWorkflows } from './workflows.mjs';

export const VERSION = '0.1.0';
export const SCHEMA_VERSION = 1;
export { escapeText };

// code is 'USAGE' or 'IO'; the CLI exits 2 for both.
export class PreflightError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PreflightError';
    this.code = code;
  }
}

const STATUSES = ['fail', 'warn', 'pass', 'skipped'];

function sanitize(value) {
  if (typeof value === 'string') return escapeText(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value !== null && typeof value === 'object') {
    const clean = {};
    for (const [key, entry] of Object.entries(value)) if (entry !== undefined) clean[key] = sanitize(entry);
    return clean;
  }
  return value;
}

/**
 * Run the checks against the package in `root`.
 *
 * options: { root, tag, online, fetch, exec, env }
 * - tag: the tag you intend to push; defaults to "v" + package.json version.
 * - online: also query the npm registry and GitHub (read-only).
 * - fetch, exec, env: replace the network, subprocess and environment access
 *   of the online checks (used by the tests).
 */
export async function runPreflight(options = {}) {
  const root = path.resolve(options.root ?? process.cwd());
  try {
    if (!(await stat(root)).isDirectory()) throw new PreflightError('IO', `Not a directory: ${escapeText(root)}`);
  } catch (error) {
    if (error instanceof PreflightError) throw error;
    throw new PreflightError('IO', `Cannot read directory ${escapeText(root)} (${error.code ?? 'error'}).`);
  }

  const manifest = await readRepoFile(root, 'package.json');
  if (manifest.status !== 'ok') throw new PreflightError('IO', `Cannot read package.json in ${escapeText(root)} (${manifest.status}).`);
  let pkg;
  try { pkg = JSON.parse(manifest.buffer.toString('utf8')); } catch { throw new PreflightError('IO', 'package.json is not valid JSON.'); }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg) || typeof pkg.name !== 'string' || pkg.name === '' || typeof pkg.version !== 'string' || pkg.version === '') {
    throw new PreflightError('IO', 'package.json needs a "name" and a "version" string.');
  }

  const tagGiven = options.tag !== undefined && options.tag !== null;
  if (tagGiven && (typeof options.tag !== 'string' || options.tag.trim() === '')) throw new PreflightError('USAGE', '--tag needs a tag name such as v1.2.3.');
  const tag = tagGiven ? options.tag : `v${pkg.version}`;

  const unreadable = [];
  const cache = new Map();
  const read = (relative) => {
    if (!cache.has(relative)) {
      cache.set(relative, readRepoFile(root, relative).then((file) => {
        if (file.status !== 'ok' && file.status !== 'missing') unreadable.push({ file: relative, reason: file.status });
        return file;
      }));
    }
    return cache.get(relative);
  };
  const text = async (relative) => {
    const file = await read(relative);
    return file.status === 'ok' ? file.buffer.toString('utf8') : null;
  };

  const loaded = await loadWorkflows(root);
  unreadable.push(...loaded.unreadable);
  const context = { root, pkg, tag, tagGiven, read, text, unreadable, workflows: loaded.workflows, publishJob: null };

  const checks = await runOffline(context);
  const online = options.online === true;
  if (online) {
    const deps = { fetch: options.fetch ?? globalThis.fetch, exec: options.exec ?? defaultExec, env: options.env ?? process.env };
    checks.push(...(await runOnline(context, deps)));
  }

  const slug = githubSlug(pkg);
  const job = context.publishJob;
  const trustedPublisher = {
    verifiable: false,
    note: 'npm has no API to read a package\'s Trusted Publisher settings, so this tool cannot confirm them. Compare these values with npmjs.com > package > Settings > Trusted Publisher.',
    provider: 'GitHub Actions',
    owner: slug ? slug.owner : null,
    repository: slug ? slug.repo : null,
    workflow: job ? job.workflow.name : null,
    environment: job ? job.environment : null,
    allowNpmPublish: true,
    expires: 'An entry that no publish has used expires about 48 hours after it was created.',
  };

  const summary = { fail: 0, warn: 0, pass: 0, skipped: 0 };
  for (const check of checks) summary[check.status] += 1;
  return sanitize({
    schemaVersion: SCHEMA_VERSION,
    tool: { name: 'publish-preflight', version: VERSION },
    root,
    package: { name: pkg.name, version: pkg.version },
    tag,
    online,
    ok: summary.fail === 0,
    summary,
    checks,
    trustedPublisher,
  });
}

const HEADINGS = { fail: 'FAIL', warn: 'WARN', pass: 'PASS', skipped: 'SKIPPED' };
const MARKS = { fail: 'x', warn: '!', pass: 'ok', skipped: '-' };

/** Human-readable report for a result of runPreflight. */
export function formatText(report) {
  const lines = [];
  lines.push(`publish-preflight ${report.tool.version}`);
  lines.push(`${report.package.name} ${report.package.version} -> tag ${report.tag} (${report.online ? 'offline and online checks' : 'offline checks only; add --online for npm and GitHub'})`);
  for (const status of STATUSES) {
    const group = report.checks.filter((check) => check.status === status);
    if (group.length === 0) continue;
    lines.push('', `${HEADINGS[status]} (${group.length})`);
    for (const check of group) {
      lines.push(`  ${MARKS[status].padEnd(2)} ${check.title}  [${check.id}]`);
      lines.push(`     ${check.message}`);
      for (const finding of check.findings) {
        const place = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}  ` : '';
        lines.push(`       ${place}${finding.message}`);
      }
    }
  }
  const publisher = report.trustedPublisher;
  const value = (entry) => entry ?? '(not found in this repository)';
  lines.push('', 'CHECK BY HAND: npm Trusted Publisher');
  lines.push('  npm has no API to read these settings, so this tool cannot confirm them.');
  lines.push(`  On npmjs.com open ${report.package.name} > Settings > Trusted Publisher and compare:`);
  lines.push(`     Publisher          ${publisher.provider}`);
  lines.push(`     Organization/user  ${value(publisher.owner)}`);
  lines.push(`     Repository         ${value(publisher.repository)}`);
  lines.push(`     Workflow filename  ${value(publisher.workflow)}`);
  lines.push(`     Environment        ${value(publisher.environment)}`);
  lines.push('     "Allow npm publish" must be ticked: the workflow runs npm publish directly.');
  lines.push('  A missing or different entry makes npm publish fail with E404.');
  lines.push(`  ${publisher.expires}`);
  const { fail, warn, pass, skipped } = report.summary;
  lines.push('', `Result: ${fail} failed, ${warn} warnings, ${pass} passed, ${skipped} skipped. ${report.ok ? 'Nothing blocks the release.' : 'Fix the failed checks before pushing the tag.'}`);
  return `${lines.join('\n')}\n`;
}
