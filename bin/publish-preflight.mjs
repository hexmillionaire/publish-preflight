#!/usr/bin/env node
// Entry guard. Keep this file free of static imports and of syntax newer than
// Node 14.8, so an old Node prints the message below instead of a syntax or
// import error. The CLI itself is in ./publish-preflight-cli.mjs and loads only
// after the check passes.
const minimum = [24, 8, 0];
const current = process.versions.node.split('.').map(Number);
let tooOld = false;
for (let i = 0; i < minimum.length; i += 1) {
  if (current[i] > minimum[i]) break;
  if (current[i] < minimum[i]) { tooOld = true; break; }
}
if (tooOld) {
  process.stderr.write(
    'publish-preflight needs Node.js ' + minimum.join('.') + ' or newer. This is Node.js ' + process.versions.node + '.\n'
    + 'Older Node.js versions are not supported: the minimum was set to stay on releases with current security fixes.\n'
    + 'Install a newer Node.js from https://nodejs.org (or run: nvm install 24), then run the command again.\n',
  );
  process.exit(2);
}
await import('./publish-preflight-cli.mjs');
