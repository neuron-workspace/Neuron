import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
// The browser suites are separate from the existing npm test coverage.
const names = Object.keys(scripts).filter(name => name.startsWith('test:') && !name.startsWith('test:e2e'));
const covered = new Set(names.flatMap(name => [...scripts[name].matchAll(/tools\/unit\/([\w-]+\.test\.mjs)/g)].map(match => match[1])));
const tests = readdirSync('tools/unit').filter(name => name.endsWith('.test.mjs') && !covered.has(name));
const filter = process.argv[2]?.toLowerCase();
const jobs = [
  ...names.map(name => ({ name, command: `npm run ${name}`, files: scripts[name] })),
  ...tests.map(name => ({ name, command: `node tools/unit/${name}` })),
].filter(job => !filter || job.name.toLowerCase().includes(filter) || job.command.toLowerCase().includes(filter) || job.files?.toLowerCase().includes(filter));

if (!jobs.length) {
  console.error(`No tests match ${filter}`);
  process.exit(1);
}
for (const job of jobs) {
  console.log(`\n> ${job.name}`);
  const result = spawnSync(job.command, { shell: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
