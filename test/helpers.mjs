// Builds a small, fully passing package in a temp directory. Each test then
// changes the one file its check is about.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SHA = 'a'.repeat(40);
export const NAME = '@acme/widget';
export const VERSION = '1.2.3';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const VENDORED = 'export const core = 1;\n';

export const PUBLISH_WORKFLOW = `name: Publish
on:
  push:
    tags: ['v[0-9]+.[0-9]+.[0-9]+']
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    environment: npm
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@${SHA} # v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@${SHA} # v7
        with:
          node-version: '24'
          registry-url: 'https://registry.npmjs.org'
      - name: Verify
        env:
          TAG: \${{ github.ref_name }}
        run: |
          version="$(node -p "require('./package.json').version")"
          if [ "$TAG" != "v$version" ]; then exit 1; fi
      - run: npm test
      - run: npm publish --provenance --access public
`;

export const CI_WORKFLOW = `name: CI
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest]
        node: ['24', '26']
    runs-on: \${{ matrix.os }}
    name: test (\${{ matrix.os }}, Node \${{ matrix.node }})
    steps:
      - uses: actions/checkout@${SHA} # v7
      - run: npm test
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA} # v7
      - run: npm run lint
`;

export function packageJson(changes = {}) {
  const manifest = {
    name: NAME,
    version: VERSION,
    type: 'module',
    exports: { '.': './src/index.mjs' },
    files: ['src', 'README.md'],
    engines: { node: '>=24.8.0' },
    repository: { type: 'git', url: 'git+https://github.com/acme/widget.git' },
    publishConfig: { access: 'public' },
    ...changes,
  };
  for (const key of Object.keys(manifest)) if (manifest[key] === undefined) delete manifest[key];
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function baseline() {
  return {
    'package.json': packageJson(),
    'package-lock.json': `${JSON.stringify({ name: NAME, version: VERSION, lockfileVersion: 3, packages: { '': { name: NAME, version: VERSION } } }, null, 2)}\n`,
    'CHANGELOG.md': `# Changelog\n\n## Unreleased\n\n## ${VERSION} (2026-12-17)\n\n- A change.\n\n## 1.2.2\n\n- Older.\n`,
    'README.md': `# Widget\n\n\`\`\`bash\nnpx -y ${NAME}@${VERSION} --help\nnpm install -g https://github.com/acme/widget/releases/download/v${VERSION}/acme-widget-${VERSION}.tgz\n\`\`\`\n`,
    'llms.txt': `# Widget\n\n- \`npx -y ${NAME}@${VERSION}\` runs it.\n`,
    'docs/guide.md': `# Guide\n\nInstall ${NAME}@${VERSION}.\n`,
    'server.json': `${JSON.stringify({ name: 'io.github.acme/widget', version: VERSION, packages: [{ registryType: 'npm', identifier: NAME, version: VERSION }] }, null, 2)}\n`,
    'src/index.mjs': `export const VERSION = '${VERSION}';\n`,
    'vendor/core.mjs': VENDORED,
    'vendor/source.json': `${JSON.stringify({ version: '9.9.9', files: { 'core.mjs': { source: `https://github.com/acme/core/blob/${SHA}/src/core.mjs`, sha256: sha256(VENDORED) } } }, null, 2)}\n`,
    '.github/workflows/publish.yml': PUBLISH_WORKFLOW,
    '.github/workflows/ci.yml': CI_WORKFLOW,
  };
}

const created = [];

// changes: { 'path': 'new content' | null (leave the file out) | (old) => new }
export async function makeRepo(changes = {}) {
  const files = baseline();
  for (const [file, change] of Object.entries(changes)) {
    if (change === null) delete files[file];
    else files[file] = typeof change === 'function' ? change(files[file]) : change;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'publish-preflight-test-'));
  created.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

export async function cleanup() {
  for (const root of created.splice(0)) {
    if (path.dirname(root) === path.resolve(os.tmpdir()) || path.basename(root).startsWith('publish-preflight-test-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

export const byId = (report, id) => {
  const check = report.checks.find((entry) => entry.id === id);
  if (!check) throw new Error(`no check with id ${id}`);
  return check;
};
