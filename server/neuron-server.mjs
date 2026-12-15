#!/usr/bin/env node
// Self-hosted Neuron Server. Zero dependencies; Node 22 or later. See README.md.
//   node server/neuron-server.mjs [serve] --data <dir> [flags]
//   node server/neuron-server.mjs token --data <dir> [--token-minutes 15]
//   node server/neuron-server.mjs devices --data <dir>
//   node server/neuron-server.mjs revoke <device id> --data <dir>
// Failures print one line and exit 1: never a stack trace.
import { parseArgs, UsageError } from './lib/options.mjs';
import { listDevices, mintToken, revokeDevice } from './lib/auth.mjs';
import { startServer } from './lib/app.mjs';

const fail = (message) => { process.stderr.write(`neuron-server: ${message}\n`); process.exit(1); };
const describe = (e) => e instanceof UsageError ? e.message
  : e?.code === 'EADDRINUSE' ? 'that address and port are already in use'
    : e?.code === 'EACCES' || e?.code === 'EPERM' ? 'permission denied (port, certificate or data directory)'
      : e?.code === 'ENOENT' ? 'a file or directory given on the command line does not exist'
        : `could not start (${typeof e?.code === 'string' ? e.code : 'error'})`;

process.on('uncaughtException', (e) => fail(`stopped (${typeof e?.code === 'string' ? e.code : 'error'})`));
process.on('unhandledRejection', (e) => fail(`stopped (${typeof e?.code === 'string' ? e.code : 'error'})`));

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === 'token') {
    const { token, expires } = mintToken(options.dataDir, options.tokenMinutes);
    process.stderr.write(`One-time enrolment token, valid until ${new Date(expires).toISOString()}:\n`);
    process.stdout.write(`${token}\n`);
  } else if (options.command === 'devices') {
    for (const id of listDevices(options.dataDir)) process.stdout.write(`${id}\n`);
  } else if (options.command === 'revoke') {
    process.stdout.write(revokeDevice(options.dataDir, options.target) ? 'revoked\n' : 'no such device\n');
  } else {
    const running = await startServer(options);
    console.log(`Neuron server listening on ${running.origin}${options.appendOnly ? ' (append-only)' : ''}`);
    const stop = () => { running.close().then(() => process.exit(0)); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  }
} catch (e) { fail(describe(e)); }
