// Packs the package, installs the archive into an empty directory and runs
// the installed CLI and library against this repository.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const source = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(path.join(os.tmpdir(), 'publish-preflight-package-'));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run through npm run test:package.');
const run = (args, cwd = source) => execute(process.execPath, args, { cwd, windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' });
try {
  const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  const packed = JSON.parse((await run([npm, 'pack', '--json', '--pack-destination', temp])).stdout)[0];
  assert.equal(packed.version, manifest.version);
  for (const file of packed.files) assert.ok(!/^(node_modules|test|scripts|\.git|\.github)\//.test(file.path), file.path);
  const install = path.join(temp, 'install');
  await mkdir(install);
  await run([npm, 'install', '--prefix', install, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', path.join(temp, packed.filename)]);
  const installed = path.join(install, 'node_modules', ...manifest.name.split('/'));
  const report = JSON.parse((await run([path.join(installed, 'bin/publish-preflight.mjs'), source, '--json'], temp)).stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.package.name, manifest.name);
  assert.equal(report.ok, true);
  const library = await import(pathToFileURL(path.join(installed, 'src/index.mjs')).href);
  assert.equal(library.VERSION, manifest.version);
  assert.equal(typeof library.runPreflight, 'function');
  console.log('Fresh production archive installation, installed CLI self-check and library import passed.');
} finally {
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('publish-preflight-package-'));
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
