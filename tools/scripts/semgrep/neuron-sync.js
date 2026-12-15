// ruleid: sync-insecure-random
Math.random();
// ok: sync-insecure-random
sodium.randombytes_buf(32);
// ruleid: sync-secret-log
console.log(secretToken);
// ok: sync-secret-log
console.log('connected');
// ruleid: sync-execution
eval(input);
// ok: sync-execution
JSON.parse(input);
// ruleid: sync-fs-write
fs.writeFileSync(file, value);
// ok: sync-fs-write
guardedWrite(file, value);
// ruleid: sync-http-url
const remote = 'http://example.com';
// ok: sync-http-url
const secure = 'https://example.com';
