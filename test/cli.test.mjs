import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { VERSION as TOOL_VERSION, escapeText, formatText, runPreflight } from '../src/index.mjs';
import { NAME, VERSION, cleanup, makeRepo } from './helpers.mjs';

after(cleanup);

const bin = fileURLToPath(new URL('../bin/publish-preflight.mjs', import.meta.url));
const cli = (args, options = {}) => new Promise((resolve) => {
  execFile(process.execPath, [bin, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000, ...options }, (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, stdout, stderr });
  });
});

test('exit 0 and grouped text for a passing package', async () => {
  const root = await makeRepo();
  const result = await cli([root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^publish-preflight ${TOOL_VERSION.replaceAll('.', '\\.')}\\n`));
  assert.match(result.stdout, /\nPASS \(\d+\)\n/);
  assert.doesNotMatch(result.stdout, /\nFAIL \(/);
  assert.match(result.stdout, /CHECK BY HAND: npm Trusted Publisher/);
  assert.match(result.stdout, /Organization\/user {2}acme\n\s+Repository {9}widget\n\s+Workflow filename {2}publish\.yml\n\s+Environment {8}npm\n\s+"Allow npm publish" must be ticked/);
  assert.match(result.stdout, /npm has no API to read these settings/);
  assert.match(result.stdout, /Result: 0 failed/);
});

test('exit 1 with fail, warn, pass and skipped groups in that order', async () => {
  const root = await makeRepo({ 'package-lock.json': null, 'CHANGELOG.md': `# Changelog\n\n## Unreleased\n\n- Left behind.\n\n## ${VERSION}\n\n- A change.\n` });
  const result = await cli([root, '--tag', 'v9.9.9']);
  assert.equal(result.code, 1);
  const order = ['FAIL (1)', 'WARN (1)', 'PASS (', 'SKIPPED (1)'].map((heading) => result.stdout.indexOf(`\n${heading}`));
  assert.ok(order.every((index) => index > 0), result.stdout);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(result.stdout, /Tag v9\.9\.9 does not match package\.json version 1\.2\.3/);
  assert.match(result.stdout, /CHANGELOG\.md:3 {2}"## Unreleased" is not empty/);
});

test('--json prints schemaVersion 1 with stable top-level keys', async () => {
  const root = await makeRepo();
  const result = await cli(['--json', `--tag=v${VERSION}`, root]);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report), ['schemaVersion', 'tool', 'root', 'package', 'tag', 'online', 'ok', 'summary', 'checks', 'trustedPublisher']);
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(report.package, { name: NAME, version: VERSION });
  for (const check of report.checks) {
    assert.deepEqual(Object.keys(check), ['id', 'scope', 'status', 'title', 'message', 'findings']);
    assert.ok(['fail', 'warn', 'pass', 'skipped'].includes(check.status));
  }
  assert.equal(new Set(report.checks.map((check) => check.id)).size, report.checks.length);
});

test('the current directory is the default', async () => {
  const root = await makeRepo();
  const result = await cli(['--json'], { cwd: root });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).package.name, NAME);
});

test('exit 2 on usage and I/O errors', async () => {
  const root = await makeRepo();
  const empty = await mkdtemp(path.join(os.tmpdir(), 'publish-preflight-test-empty-'));
  try {
    for (const args of [['--nope'], [root, 'extra'], [root, '--tag'], [root, '--tag', ' '], [path.join(root, 'missing')], [empty], [path.join(root, 'package.json')]]) {
      const result = await cli(args);
      assert.equal(result.code, 2, args.join(' '));
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^publish-preflight: /);
    }
    const broken = await cli([await makeRepo({ 'package.json': '{ "name": ' })]);
    assert.equal(broken.code, 2);
    const nameless = await cli([await makeRepo({ 'package.json': '{ "version": "1.0.0" }' })]);
    assert.equal(nameless.code, 2);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test('--help and --version', async () => {
  const help = await cli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: publish-preflight \[directory\] \[options\]/);
  assert.match(help.stdout, /--online/);
  const version = await cli(['-v']);
  assert.equal(version.stdout, `${TOOL_VERSION}\n`);
});

test('a run leaves the repository untouched', async () => {
  const root = await makeRepo();
  const snapshot = async () => {
    const entries = await readdir(root, { recursive: true });
    const stats = await Promise.all(entries.sort().map(async (entry) => { const info = await stat(path.join(root, entry)); return `${entry} ${info.size} ${info.mtimeMs}`; }));
    return stats.join('\n');
  };
  const before = await snapshot();
  assert.equal((await cli([root])).code, 0);
  assert.equal((await cli([root, '--json', '--tag', 'v0.0.1'])).code, 1);
  assert.equal(await snapshot(), before);
});

test('escapeText makes control, bidi and invisible characters visible', () => {
  assert.equal(escapeText('plain text: caf\u00E9 \u65E5\u672C'), 'plain text: caf\u00E9 \u65E5\u672C');
  assert.equal(escapeText('a\u001B[2Jb'), 'a\\u{1B}[2Jb');
  assert.equal(escapeText('line\nbreak\ttab'), 'line\\u{A}break\\u{9}tab');
  assert.equal(escapeText('\u202Egnp.exe\u2066\u2069'), '\\u{202E}gnp.exe\\u{2066}\\u{2069}');
  assert.equal(escapeText('zero\u200Bwidth\uFEFF\u00AD\u2028'), 'zero\\u{200B}width\\u{FEFF}\\u{AD}\\u{2028}');
  assert.equal(escapeText('tag\u{E0041}'), 'tag\\u{E0041}');
  assert.equal(escapeText('x'.repeat(500)).length, 403);
});

test('formatText escapes nothing twice and prints findings with file and line', async () => {
  const report = await runPreflight({ root: await makeRepo({ 'README.md': `${NAME}@0.0.1\n` }) });
  const text = formatText(report);
  assert.match(text, /\nFAIL \(1\)\n {2}x {2}Version pins agree with package\.json {2}\[version-pins\]\n/);
  assert.match(text, /\n {7}README\.md:1 {2}@acme\/widget@0\.0\.1 \(package\.json is 1\.2\.3\)\n/);
  assert.match(text, /Fix the failed checks before pushing the tag\.\n$/);
});
