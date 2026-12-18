import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterPatternToRegExp, jobCheckNames, matchesFilter, tagTrigger } from '../src/workflows.mjs';
import { parseYaml } from '../src/yaml.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

test('block mappings, sequences, comments and scalars', () => {
  const doc = parseYaml(`# leading comment
name: Publish # trailing
on:
  push:
    tags: ['v*', "x # not a comment"]
empty:
list:
- one
- two: 2
  three: 'it''s'
nested:
  - - a
    - b
  -
    key: value
url: https://example.test/#fragment
`);
  assert.deepEqual(plain(doc), {
    name: 'Publish',
    on: { push: { tags: ['v*', 'x # not a comment'] } },
    empty: null,
    list: ['one', { two: '2', three: "it's" }],
    nested: [['a', 'b'], { key: 'value' }],
    url: 'https://example.test/#fragment',
  });
});

test('steps with block scalars, expressions and multi-line flow collections', () => {
  const doc = parseYaml(`jobs:
  build:
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest,
             windows-latest]
        include:
          - { os: ubuntu-latest, node: '24.8.0' }
    if: github.event_name == 'push' &&
        startsWith(github.ref, 'refs/tags/')
    steps:
      - name: Script
        run: |
          echo "a: b"
          # a shell comment

          npm publish
      - run: >-
          folded
          text
      - uses: actions/checkout@v7
        with: { persist-credentials: false }
`);
  const job = plain(doc).jobs.build;
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  assert.deepEqual(job.strategy.matrix, { os: ['ubuntu-latest', 'windows-latest'], include: [{ os: 'ubuntu-latest', node: '24.8.0' }] });
  assert.equal(job.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')");
  assert.equal(job.steps[0].run, 'echo "a: b"\n# a shell comment\n\nnpm publish');
  assert.equal(job.steps[1].run, 'folded\ntext');
  assert.deepEqual(job.steps[2], { uses: 'actions/checkout@v7', with: { 'persist-credentials': 'false' } });
});

test('CRLF files parse the same', () => {
  assert.deepEqual(plain(parseYaml('a:\r\n  - b\r\n  - c: d\r\n')), { a: ['b', { c: 'd' }] });
});

test('unsupported or broken input throws instead of guessing', () => {
  assert.throws(() => parseYaml('a: &anchor value\n'));
  assert.throws(() => parseYaml('a:\n\t- tab\n'));
  assert.throws(() => parseYaml('a: [1, 2\n'));
  assert.throws(() => parseYaml('a:\n  b: 1\n c: 2\n'));
});

test('keys cannot reach Object.prototype', () => {
  const doc = parseYaml('__proto__:\n  polluted: yes\nconstructor: x\n');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(doc), null);
});

test('GitHub tag filter patterns', () => {
  assert.ok(filterPatternToRegExp('v[0-9]+.[0-9]+.[0-9]+').test('v1.20.3'));
  assert.ok(!filterPatternToRegExp('v[0-9]+.[0-9]+.[0-9]+').test('v1.2.3-rc.1'));
  assert.ok(!filterPatternToRegExp('v[0-9]+.[0-9]+.[0-9]+').test('v1x2x3'));
  assert.ok(filterPatternToRegExp('v*').test('v1.2.3'));
  assert.ok(!filterPatternToRegExp('v*').test('v1/2'));
  assert.ok(filterPatternToRegExp('**').test('release/v1'));
  assert.ok(matchesFilter(['v*', '!v*-rc*'], 'v1.0.0'));
  assert.ok(!matchesFilter(['v*', '!v*-rc*'], 'v1.0.0-rc.1'));
});

test('tagTrigger reads every form of "on"', () => {
  const trigger = (yaml) => tagTrigger({ doc: parseYaml(yaml) }, 'v1.2.3').runs;
  assert.equal(trigger('on: push\n'), true);
  assert.equal(trigger('on: [pull_request, push]\n'), true);
  assert.equal(trigger('on:\n  push:\n'), true);
  assert.equal(trigger('on:\n  push:\n    tags-ignore: ["v*"]\n'), false);
  assert.equal(trigger('on:\n  push:\n    paths: [src/**]\n'), true);
  assert.equal(trigger('on:\n  push:\n    branches-ignore: [dev]\n'), false);
  assert.equal(trigger('on: pull_request\n'), null);
  assert.equal(trigger('name: x\n'), null);
});

test('jobCheckNames covers plain, named, matrix and reusable jobs', () => {
  const doc = parseYaml(`jobs:
  plain:
    runs-on: ubuntu-latest
  named:
    name: Unit tests
    runs-on: ubuntu-latest
  matrix:
    strategy:
      matrix:
        node: [24, 26]
    runs-on: ubuntu-latest
  templated:
    name: test (\${{ matrix.os }}, Node \${{ matrix.node }})
    runs-on: ubuntu-latest
  reused:
    uses: ./.github/workflows/shared.yml
`);
  const names = jobCheckNames([{ file: 'ci.yml', doc }]);
  const matches = (name) => names.filter((job) => job.pattern.test(name)).map((job) => job.jobId);
  assert.deepEqual(matches('plain'), ['plain']);
  assert.deepEqual(matches('Unit tests'), ['named']);
  assert.deepEqual(matches('named'), []);
  assert.deepEqual(matches('matrix (24)'), ['matrix']);
  assert.deepEqual(matches('matrix'), ['matrix']);
  assert.deepEqual(matches('test (ubuntu-latest, Node 24)'), ['templated']);
  assert.deepEqual(matches('test (ubuntu-latest)'), []);
  assert.deepEqual(matches('reused / build'), ['reused']);
  assert.deepEqual(matches('plain (24)'), []);
});
