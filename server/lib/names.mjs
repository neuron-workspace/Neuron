// Object names and listing prefixes: the same grammar as src/main/sync/types.ts
// (format v1). Anything else is refused before it reaches the file system.
const OBJECT = [
  /^neuron-sync\.json$/,
  /^devices\/[0-9a-f]{32}\.json$/,
  /^keys\/[1-9][0-9]{0,9}\/(?:[0-9a-f]{32}|recovery|passphrase)\.env$/,
  /^log\/[0-9a-f]{32}\/[1-9][0-9]{0,15}\.c$/,
  /^checkpoints\/[0-9a-f]{64}\.k$/,
  /^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/,
  /^mailbox\/[0-9a-f]{32}\.m$/,
];
const PREFIX = /^(?:|devices\/|keys\/(?:[1-9][0-9]{0,9}\/)?|log\/(?:[0-9a-f]{32}\/)?|checkpoints\/|blobs\/(?:[0-9a-f]{2}\/)?|mailbox\/)$/;
/** Directories a listing may descend through. */
export const GRAMMAR_DIR = /^(?:devices|keys|log|checkpoints|blobs|mailbox|keys\/[1-9][0-9]{0,9}|log\/[0-9a-f]{32}|blobs\/[0-9a-f]{2})$/;
export const MAX_NAME = 160;

export function validName(name) {
  if (typeof name !== 'string' || name.length > MAX_NAME || !OBJECT.some((re) => re.test(name))) return false;
  const parts = name.split('/');
  if (parts[0] === 'keys' && Number(parts[1]) > 2 ** 31) return false;
  if (parts[0] === 'log' && !Number.isSafeInteger(Number(parts[2].slice(0, -2)))) return false;
  return parts[0] !== 'blobs' || parts[1] === parts[2].slice(0, 2);
}

export function validPrefix(prefix) {
  return typeof prefix === 'string' && PREFIX.test(prefix)
    && (!prefix.startsWith('keys/') || prefix === 'keys/' || Number(prefix.split('/')[1]) <= 2 ** 31);
}
