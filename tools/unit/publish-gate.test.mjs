// Whether a finished release build publishes to package managers.
//
// This gate decides, from a workflow_run event, whether WinGet, Chocolatey and
// Homebrew hear about a release at all -- so every way it can wrongly say yes
// puts a package in front of people who opted into nothing, and every way it
// can wrongly say no is invisible.
//
// The second is not hypothetical. v0.4.5 shipped to GitHub while this workflow
// had never run once: it was triggered `on: release: [published]`, and GitHub
// suppresses workflow triggers from events a GITHUB_TOKEN caused. Nothing
// failed and nothing logged. So the trigger is asserted here too, not just the
// decision it feeds.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const file = join(root, '.github/workflows/package-managers.yml');
const source = readFileSync(file, 'utf-8');
const workflow = parse(source);

let checks = 0;
const check = (what, fn) => { fn(); checks += 1; console.log(`  ok  ${what}`); };

// --- the trigger ------------------------------------------------------------
// `on` is YAML 1.1's boolean true, which is why this reads the way it does.
const triggers = workflow.on ?? workflow[true];

check('the workflow is triggered by the release build finishing', () => {
  assert.ok(triggers.workflow_run, 'workflow_run must be a trigger');
  assert.deepEqual(triggers.workflow_run.workflows, ['Release desktop builds'],
    'must name the release workflow exactly as release.yml declares it');
});

check('that name matches the release workflow', () => {
  const release = parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf-8'));
  assert.equal(release.name, triggers.workflow_run.workflows[0],
    'renaming release.yml silently stops package publishing');
});

check('it is NOT triggered by release: published', () => {
  // The trigger that looks correct and never fires: our releases are created by
  // release.yml with GITHUB_TOKEN, and GitHub does not start workflow runs from
  // events a GITHUB_TOKEN caused.
  assert.equal(triggers.release, undefined,
    'release: published cannot fire for a release GITHUB_TOKEN published');
});

check('it can still be run by hand', () => {
  assert.ok(triggers.workflow_dispatch?.inputs?.tag,
    'a failed token needs a re-run without cutting a new tag');
});

// --- the Microsoft Store submission -----------------------------------------
// Partner Center is the one destination where a mistake reaches users of a
// store that signs and auto-updates the app, so its guards are asserted rather
// than trusted to survive edits to release.yml.
const release = parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf-8'));
const storeWorkflow = parse(readFileSync(join(root, '.github/workflows/store.yml'), 'utf-8'));
const store = storeWorkflow.jobs.store;
const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf-8'));

check('the Store job submits only behind its environment, after the release', () => {
  assert.ok(store, 'release.yml must have a store job');
  assert.equal(store.environment, 'store', 'secrets and any approval rule live on the store environment');
  assert.equal(release.jobs.store.uses, './.github/workflows/store.yml');
  assert.equal(release.jobs.store.secrets, 'inherit');
  assert.ok(release.jobs.store.needs.includes('release'), 'a release that failed to publish must not reach the Store');
  assert.match(release.jobs.store.if, /!contains\(github\.ref_name, '-'\)/, 'prereleases must not reach the Store');
  assert.deepEqual(store.permissions, { contents: 'read', actions: 'read' });
  const publish = store.steps.find((s) => /msstore publish/.test(s.run ?? ''));
  assert.ok(publish, 'the job must publish with msstore');
  // It submits for certification. The environment approval asserted above is
  // the human review, so that guard is what this relies on.
  assert.doesNotMatch(publish.run, /--noCommit/, 'an uncommitted draft never shows the new package in Partner Center');
  const setup = store.steps.find((s) => /microsoft-store-apppublisher/.test(s.uses ?? ''));
  assert.match(setup.uses, /@[0-9a-f]{40}$/, 'a third-party action holding Partner Center credentials is pinned by commit');
  const configure = store.steps.find((s) => /msstore reconfigure/.test(s.run ?? ''))?.run ?? '';
  assert.ok(configure.indexOf('msstore reconfigure') < configure.indexOf('msstore settings'),
    'every msstore command but reconfigure fails with "SellerId is not set" until the CLI is configured');
  assert.equal(store['continue-on-error'], true, 'a Store failure must not fail the run and hold back the package managers');
});


check('Store redelivery is guarded and downloads the retained artifact', () => {
  assert.equal(storeWorkflow.on.workflow_call.inputs.tag.required, true);
  assert.equal(storeWorkflow.on.workflow_dispatch.inputs.tag.required, true);
  const guard = store.steps.find(s => /Guard manual/.test(s.name));
  assert.match(guard.run, /"\$EVENT" = workflow_dispatch/);
  assert.match(guard.run, /"\$REF" != refs\/heads\/test/);
  assert.match(guard.run, /"\$TAG" == \*-\*/);
  assert.match(guard.run, /::error::/);
  assert.equal(guard.env.REF, '$' + '{{ github.ref }}');
  assert.equal(guard.env.EVENT, '$' + '{{ github.event_name }}');
  const download = store.steps.find(s => s.id === 'retained-package');
  assert.equal(download.uses, 'actions/download-artifact@v7');
  assert.ok(download.with['run-id']);
  assert.ok(download.with['github-token']);
  const lookup = store.steps.find(s => s.id === 'release-run');
  assert.match(lookup.run, /gh run list --workflow release.yml --branch "\$TAG" --status completed --limit 1 --json databaseId/);
  assert.match(lookup.run, /::error::No completed/);
  assert.ok(store.steps.some(s => /::error::.*expired/.test(s.run ?? '')));
  const upload = release.jobs.build.steps.find(s => s.with?.name === 'neuron-store-appx');
  assert.equal(upload.with['retention-days'], 90);
});

check('CI keeps the three required platform names and pushes on test', () => {
  assert.deepEqual(ci.jobs.build.strategy.matrix.include.map(p => p.name), ['Windows', 'Linux']);
  // macOS runs last (its runners queue longest), with the same env and steps.
  const mac = ci.jobs['build-macos'];
  assert.deepEqual(mac.strategy.matrix.include.map(p => p.name), ['macOS']);
  // macOS only after Windows and Linux pass (no `if`, so the default success()).
  assert.deepEqual(mac.needs, ['changes', 'build']);
  assert.equal(mac.if, undefined);
  // Windows and Linux only after the security checks pass.
  assert.deepEqual(ci.jobs.build.needs, ['changes', 'static-analysis', 'security']);
  assert.equal(ci.jobs['static-analysis'].uses, './.github/workflows/codeql.yml');
  assert.equal(ci.jobs.security.uses, './.github/workflows/security-scan.yml');
  assert.deepEqual(mac.steps, ci.jobs.build.steps);
  assert.deepEqual(mac.env, ci.jobs.build.env);
  assert.deepEqual(ci.on.push.branches, ['main', 'test', 'dev']);
  assert.equal(ci.jobs.changes.name, 'Detect changes');
  for (const output of ['code', 'scope', 'specs']) assert.ok(ci.jobs.changes.outputs[output]);
  // Only a documentation-only change skips these; dev's narrower scope never does.
  for (const command of ['npm run typecheck', 'npm test', 'npm run build']) {
    assert.equal(ci.jobs.build.steps.find(s => s.run === command).if, "env.RUN == 'true'");
  }
  assert.equal(ci.jobs.build.steps.find(s => /Smoke-test/.test(s.name)).if, "env.RUN == 'true' && env.SCOPE == 'full'");
});

check('release jobs are gated by tag ancestry', () => {
  assert.ok(release.jobs['check-tag']);
  assert.equal(release.jobs.build.needs, 'check-tag');
  assert.equal(release.jobs.release.needs, 'build');
  const steps = release.jobs['check-tag'].steps;
  assert.equal(steps[0].with['fetch-depth'], 0);
  assert.match(steps[1].run, /git merge-base --is-ancestor HEAD "origin\/\$branch"/);
  assert.match(steps[1].run, /branch=main/);
  assert.match(steps[1].run, /branch=test/);
});

check('manual package redelivery selects a channel', () => {
  assert.equal(triggers.workflow_dispatch.inputs.channel.default, 'all');
  assert.deepEqual(triggers.workflow_dispatch.inputs.channel.options, ['all', 'winget', 'chocolatey', 'homebrew']);
  for (const channel of ['winget', 'chocolatey', 'homebrew']) {
    const condition = workflow.jobs[channel].if;
    assert.ok(condition.includes("github.event_name != 'workflow_dispatch'"));
    assert.ok(condition.includes("inputs.channel == 'all'"));
    assert.ok(condition.includes("inputs.channel == '" + channel + "'"));
  }
});

check('WinGet syncs the fork before submitting', () => {
  const steps = workflow.jobs.winget.steps;
  const sync = steps.findIndex((s) => /merge-upstream/.test(s.run ?? ''));
  const submit = steps.findIndex((s) => /winget-releaser/.test(s.uses ?? ''));
  assert.ok(sync >= 0 && sync < submit, 'a fork far behind upstream fails CreateRef');
  assert.match(steps[sync].env.GH_TOKEN, /WINGET_TOKEN/, 'the fork belongs to the account behind WINGET_TOKEN');
});

check('WinGet is told the release tag', () => {
  const winget = workflow.jobs.winget.steps.find((s) => /winget-releaser/.test(s.uses ?? ''));
  assert.match(winget.with['release-tag'] ?? '', /^v\$\{\{ needs\.manifests\.outputs\.version \}\}$/,
    'its default is github.ref_name, which is main on workflow_run and workflow_dispatch');
});

// --- the decision -----------------------------------------------------------
// Pulled out of the workflow file rather than copied into this test, so the
// script under test is the one that actually runs.
const step = workflow.jobs.manifests.steps.find((s) => s.id === 'gate');
assert.ok(step?.run, 'the gate step must exist and have a script');
assert.equal(step.env.REF, '${{ github.ref }}');
assert.equal(step.env.EVENT, '${{ github.event_name }}');

const out = mkdtempSync(join(tmpdir(), 'neuron-gate-'));
const script = join(out, 'gate.sh');
writeFileSync(script, step.run, 'utf-8');

/**
 * A bash that can run a script living at a Windows path.
 *
 * On Windows `bash` on PATH is usually WSL's shim in WindowsApps, which has a
 * different filesystem view: it cannot execute C:\...\gate.sh, and cannot write
 * the $GITHUB_OUTPUT file beside it. So this test passed from Git Bash and from
 * CI, and failed from PowerShell -- the default Windows shell -- with nothing
 * more useful than "Command failed".
 *
 * Git ships a bash that does understand those paths, and this is a git
 * repository, so it is present by definition.
 */
function bashExe() {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  const found = candidates.find((p) => p && existsSync(p));
  assert.ok(found,
    'no Git Bash found. The bash on PATH may be WSL, which cannot run a script ' +
    `at a Windows path. Looked in:\n  ${candidates.join('\n  ')}`);
  return found;
}

const BASH = bashExe();

/** Run the real gate script and read back what it wrote to $GITHUB_OUTPUT. */
const gate = ({ tag, upstream = '', event = 'workflow_run', ref = 'refs/heads/main' }) => {
  const outputs = join(out, 'outputs.txt');
  writeFileSync(outputs, '');
  const log = execFileSync(BASH, [script], {
    env: { ...process.env, TAG: tag, UPSTREAM: upstream, EVENT: event, REF: ref, GITHUB_OUTPUT: outputs },
    encoding: 'utf-8',
  });
  const parsed = Object.fromEntries(
    readFileSync(outputs, 'utf-8').split('\n').filter(Boolean).map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i), l.slice(i + 1)];
    }),
  );
  return { ...parsed, log };
};

check('a successful stable release publishes', () => {
  const r = gate({ tag: 'v0.4.5', upstream: 'success' });
  assert.equal(r.publish, 'true');
  assert.equal(r.version, '0.4.5');
});

check('a prerelease does not', () => {
  const r = gate({ tag: 'v0.4.5-beta.1', upstream: 'success' });
  assert.equal(r.publish, 'false');
  assert.match(r.log, /prerelease/);
});

check('a failed release build publishes nothing', () => {
  // workflow_run fires on every completion, failures included. Packaging the
  // artifacts of a run that failed is worse than packaging none.
  for (const upstream of ['failure', 'cancelled', 'timed_out']) {
    const r = gate({ tag: 'v0.4.5', upstream });
    assert.equal(r.publish, 'false', `${upstream} must not publish`);
    assert.match(r.log, new RegExp(upstream));
  }
});

check('release.yml running on a branch publishes nothing', () => {
  // workflow_run does not distinguish a tag build from a branch build; only the
  // shape of head_branch does.
  for (const tag of ['main', 'dev', 'feat/something']) {
    assert.equal(gate({ tag, upstream: 'success' }).publish, 'false', tag);
  }
});

check('a hand-run dispatch has no upstream conclusion and still publishes', () => {
  // workflow_dispatch leaves UPSTREAM empty; an empty conclusion must not be
  // read as a failure, or the manual re-run path would never work.
  const r = gate({ tag: 'v1.2.3', event: 'workflow_dispatch', ref: 'refs/heads/test' });
  assert.equal(r.publish, 'true');
  assert.equal(r.version, '1.2.3');
});

check('manual redelivery from main is rejected', () => {
  const r = gate({ tag: 'v1.2.3', event: 'workflow_dispatch', ref: 'refs/heads/main' });
  assert.equal(r.publish, 'false');
  assert.match(r.log, /::error::Manual redelivery runs from test/);
});

check('both outputs are always written, exactly once', () => {
  // The job's other three depend on `publish`; an unwritten output is an empty
  // string, which compares false and would skip publishing without saying why.
  for (const c of [
    { tag: 'v0.4.5', upstream: 'success' },
    { tag: 'v0.4.5-beta.1', upstream: 'success' },
    { tag: 'main', upstream: 'success' },
    { tag: 'v0.4.5', upstream: 'failure' },
  ]) {
    const outputs = join(out, 'outputs.txt');
    writeFileSync(outputs, '');
    execFileSync(BASH, [script], {
      env: { ...process.env, TAG: c.tag, UPSTREAM: c.upstream, EVENT: 'workflow_run', REF: 'refs/heads/main', GITHUB_OUTPUT: outputs },
      encoding: 'utf-8',
    });
    const lines = readFileSync(outputs, 'utf-8').split('\n').filter(Boolean);
    assert.equal(lines.filter((l) => l.startsWith('publish=')).length, 1, `publish, ${c.tag}`);
    assert.equal(lines.filter((l) => l.startsWith('version=')).length, 1, `version, ${c.tag}`);
  }
});

check('the tag comes from head_branch, which is where it survives', () => {
  // On a tag push workflow_run.head_branch is the tag name. It is the only
  // place the tag reaches this workflow -- github.ref here is the default
  // branch, because that is the ref workflow_run workflows run from.
  // Every TAG, not just one: manifest generation read github.event.release,
  // which a workflow_run never carries, while the gate beside it was correct
  // and kept a single-match check green.
  const tags = source.match(/^\s*TAG:.*$/gm) ?? [];
  assert.ok(tags.length >= 2, 'the gate and manifest generation both read the tag');
  for (const line of tags) {
    assert.match(line, /TAG:\s*\$\{\{\s*github\.event\.workflow_run\.head_branch\s*\|\|\s*inputs\.tag\s*\}\}/, line.trim());
  }
});

// --- CI's test scope by branch (D44) ------------------------------------------
// Into test and main: the full suite. Into dev: integration specs only, the
// affected ones, or all of them when the change is shared or unknown.

check('CI runs the full suite for test and main and only integration specs for dev', () => {
  const steps = ci.jobs.build.steps;
  const step = (name) => {
    const found = steps.find((s) => s.name === name);
    assert.ok(found, `ci.yml must have the step "${name}"`);
    return found;
  };
  const full = step('Run the full end-to-end suite');
  assert.equal(full.if, "env.RUN == 'true' && env.SPECS == 'full' && env.E2E_PAUSED != 'true'");
  assert.equal(full.run, '${{ matrix.wrap }} npm run test:e2e');
  const all = step('Run all integration end-to-end tests');
  assert.equal(all.if, "env.RUN == 'true' && env.SPECS == 'all' && env.E2E_PAUSED != 'true'");
  assert.match(all.run, /npm run test:e2e:integration$/);
  const affected = step('Run affected integration end-to-end tests');
  assert.equal(affected.if, "env.RUN == 'true' && env.SPECS != 'full' && env.SPECS != 'all' && env.SPECS != '' && env.E2E_PAUSED != 'true'");
  assert.match(affected.run, /npx playwright test "\$\{specs\[@\]\}"/);
  // The other e2e paths never reach the full suite.
  for (const s of [all, affected]) assert.doesNotMatch(s.run, /test:e2e(?!:integration)/);
  // The switch, the Linux keychain and the packaged smoke test stay where they were.
  assert.equal(ci.jobs.build.env.E2E_PAUSED, 'false');
  assert.ok(steps.some((s) => /keychain/i.test(s.name) && /runner\.os == 'Linux'/.test(s.if ?? '')));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
  assert.equal(pkg.scripts['test:e2e:integration'], 'playwright test e2e/integration');
  // The full suite is every spec under e2e/, which includes e2e/integration.
  assert.equal(pkg.scripts['test:e2e'], 'npm run build:main && playwright test');
});

/** Run ci.yml's real classification script for an event and read back its outputs. */
const classifyStep = ci.jobs.changes.steps.find((s) => s.id === 'filter');
const classifyScript = join(out, 'classify.sh');
writeFileSync(classifyScript, classifyStep.run, 'utf-8');
const classify = (env) => {
  const outputs = join(out, 'classify.txt');
  writeFileSync(outputs, '');
  execFileSync(BASH, [classifyScript], {
    cwd: root,
    env: { ...process.env, EVENT: '', REF: '', BASE_REF: '', BASE: '', HEAD: '', BEFORE: '', AFTER: '', ...env, GITHUB_OUTPUT: outputs },
    encoding: 'utf-8',
    // The unreachable-BEFORE case makes git complain on stderr, by design.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return Object.fromEntries(readFileSync(outputs, 'utf-8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
};

check('pushes and pull requests into test and main take the full suite', () => {
  for (const ref of ['refs/heads/test', 'refs/heads/main']) {
    assert.deepEqual(classify({ EVENT: 'push', REF: ref, BEFORE: '0'.repeat(40) }), { scope: 'full', code: 'true', specs: 'full' }, ref);
  }
  for (const base of ['test', 'main']) {
    assert.equal(classify({ EVENT: 'pull_request', BASE_REF: base, BASE: 'HEAD', HEAD: 'HEAD' }).specs, 'full', base);
  }
});

check('dev never takes the full suite: an unknown change runs every integration spec', () => {
  // The first push of dev has no BEFORE; a force-push can leave it unreachable.
  assert.deepEqual(classify({ EVENT: 'push', REF: 'refs/heads/dev', BEFORE: '0'.repeat(40), AFTER: 'HEAD' }), { scope: 'affected', code: 'true', specs: 'all' });
  assert.deepEqual(classify({ EVENT: 'push', REF: 'refs/heads/dev', BEFORE: 'f'.repeat(40), AFTER: 'HEAD' }), { scope: 'affected', code: 'true', specs: 'all' });
  // A pull request into dev runs what tools/scripts/affected-e2e.mjs selects: here, nothing changed.
  assert.deepEqual(classify({ EVENT: 'pull_request', BASE_REF: 'dev', BASE: 'HEAD', HEAD: 'HEAD' }), { scope: 'affected', code: 'true', specs: '' });
});

rmSync(out, { recursive: true, force: true });
console.log(`\npublish-gate: ${checks} checks passed`);
