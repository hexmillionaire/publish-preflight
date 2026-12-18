import { PreflightError, VERSION, escapeText, formatText, runPreflight } from '../src/index.mjs';

const HELP = `publish-preflight ${VERSION}
Will this npm release publish, with provenance, and is the release path locked down?

Usage: publish-preflight [directory] [options]

  directory        the package to check (default: current directory)
  --tag vX.Y.Z     the tag you intend to push (default: v + package.json version)
  --online         also ask the npm registry and GitHub (read-only; uses the gh
                   CLI if it is signed in, else GITHUB_TOKEN, else reports "skipped")
  --json           print JSON with "schemaVersion": 1 instead of text
  -h, --help       show this help
  -v, --version    show the version

Exit codes: 0 no check failed; 1 a check failed; 2 usage or I/O error.
Nothing is written to the repository and nothing from it is run.
`;

function parseArguments(argv) {
  const options = { root: undefined, tag: undefined, online: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '-h' || argument === '--help') return { help: true };
    if (argument === '-v' || argument === '--version') return { version: true };
    if (argument === '--online') options.online = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--tag') {
      index += 1;
      if (index >= argv.length) throw new PreflightError('USAGE', '--tag needs a tag name such as v1.2.3.');
      options.tag = argv[index];
    } else if (argument.startsWith('--tag=')) options.tag = argument.slice('--tag='.length);
    else if (argument.startsWith('-') && argument !== '-') throw new PreflightError('USAGE', `Unknown option: ${escapeText(argument)}`);
    else if (options.root === undefined) options.root = argument;
    else throw new PreflightError('USAGE', `Unexpected argument: ${escapeText(argument)}`);
  }
  return { options };
}

try {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.help) process.stdout.write(HELP);
  else if (parsed.version) process.stdout.write(`${VERSION}\n`);
  else {
    const report = await runPreflight(parsed.options);
    process.stdout.write(parsed.options.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
    process.exitCode = report.ok ? 0 : 1;
  }
} catch (error) {
  if (error instanceof PreflightError) {
    process.stderr.write(`publish-preflight: ${error.message}\n${error.code === 'USAGE' ? 'Run publish-preflight --help for usage.\n' : ''}`);
  } else {
    process.stderr.write(`publish-preflight: unexpected error: ${escapeText(error?.message ?? String(error))}\n`);
  }
  process.exitCode = 2;
}
