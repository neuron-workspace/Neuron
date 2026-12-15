// Command line: `neuron-server.mjs [serve|token|devices|revoke <id>] --data <dir> [flags]`.
// Every mistake is a UsageError: the CLI prints its message, never a stack.
import path from 'node:path';
import { isIP } from 'node:net';

export class UsageError extends Error {}

const FLAGS = new Set(['data', 'objects', 'host', 'port', 'cert', 'key', 'behind-proxy', 'max-object-bytes',
  'quota-bytes', 'quota-objects', 'rate', 'token-minutes']);
const SWITCHES = new Set(['append-only']);
const COMMANDS = new Set(['serve', 'token', 'devices', 'revoke']);

export const DEFAULTS = {
  host: '127.0.0.1', port: 8787, maxObjectBytes: 32 * 1024 * 1024, quotaBytes: 10 * 1024 ** 3,
  quotaObjects: 1_000_000, rate: 1200, tokenMinutes: 15,
};

/** 127.0.0.0/8, ::1 and their IPv4-mapped form. */
export function isLoopback(address) {
  const a = String(address ?? '').toLowerCase().replace(/^::ffff:/, '');
  return a === '::1' || (isIP(a) === 4 && a.startsWith('127.'));
}

export function parseArgs(argv) {
  const values = {}, switches = new Set(), positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (SWITCHES.has(name)) { switches.add(name); continue; }
    if (!FLAGS.has(name)) throw new UsageError(`Unknown option --${name}`);
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`--${name} needs a value`);
    if (Object.hasOwn(values, name)) throw new UsageError(`--${name} given twice`);
    values[name] = argv[++i];
  }
  const command = positional[0] ?? 'serve';
  if (!COMMANDS.has(command)) throw new UsageError(`Unknown command ${command}`);
  if (positional.length > (command === 'revoke' ? 2 : 1)) throw new UsageError('Too many arguments');
  if (!values.data) throw new UsageError('--data <directory> is required');
  const int = (name, fallback, min = 1) => {
    if (values[name] === undefined) return fallback;
    const n = Number(values[name]);
    if (!/^\d+$/.test(values[name]) || !Number.isSafeInteger(n) || n < min) throw new UsageError(`--${name} must be a whole number of at least ${min}`);
    return n;
  };
  const options = {
    command, target: positional[1],
    dataDir: path.resolve(values.data),
    objectsDir: values.objects ? path.resolve(values.objects) : undefined,
    host: values.host ?? DEFAULTS.host,
    port: int('port', DEFAULTS.port, 0),
    cert: values.cert, key: values.key,
    behindProxy: values['behind-proxy'],
    appendOnly: switches.has('append-only'),
    maxObjectBytes: int('max-object-bytes', DEFAULTS.maxObjectBytes),
    quotaBytes: int('quota-bytes', DEFAULTS.quotaBytes),
    quotaObjects: int('quota-objects', DEFAULTS.quotaObjects),
    rate: int('rate', DEFAULTS.rate),
    tokenMinutes: int('token-minutes', DEFAULTS.tokenMinutes),
  };
  if (options.port > 65535) throw new UsageError('--port must be at most 65535');
  if (command === 'revoke' && !/^[0-9a-f]{32}$/.test(options.target ?? '')) throw new UsageError('revoke needs a device id (32 hex characters)');
  checkTransport(options);
  return options;
}

/** TLS, or plain http on loopback, or plain http from exactly one named proxy address. */
export function checkTransport(o) {
  if (!!o.cert !== !!o.key) throw new UsageError('--cert and --key go together');
  if (o.behindProxy !== undefined && !isIP(o.behindProxy)) throw new UsageError('--behind-proxy takes the proxy\'s IP address');
  if (o.cert && o.behindProxy !== undefined) throw new UsageError('--behind-proxy is for plain http behind a TLS proxy; drop --cert/--key or the proxy');
  const loopback = o.host === 'localhost' || isLoopback(o.host);
  if (!o.cert && !loopback && o.behindProxy === undefined) {
    throw new UsageError('Plain http is only allowed on loopback. Give --cert and --key, or --behind-proxy <proxy IP> when a TLS proxy forwards to this server.');
  }
  const inside = (a, b) => a === b || a.startsWith(b + path.sep);
  if (o.objectsDir && (inside(o.dataDir, o.objectsDir) || inside(o.objectsDir, path.join(o.dataDir, 'server')))) {
    throw new UsageError('--objects must not hold --data or its server/ folder (device keys and tokens are not objects)');
  }
}
