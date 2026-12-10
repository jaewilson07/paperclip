import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../upstream-release-base.mjs', import.meta.url));
const migrations = 'packages/db/src/migrations';

// master holds a fork migration; upstream holds a release; `declare` names the release on master.
function fixture(t, { declare = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'release-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'master');
  commit({ [`${migrations}/0001_a.sql`]: 'a;\n' });
  git('checkout', '-q', '-b', 'upstream');
  const release = commit({ [`${migrations}/0002_up.sql`]: 'up;\n' });
  git('checkout', '-q', 'master');
  const files = { [`${migrations}/0002_fork.sql`]: 'fork;\n' };
  if (declare) files['.github/upstream-release.json'] = JSON.stringify({ tag: 'v1', commit: release });
  const base = commit(files);
  const run = (head, baseSha = base) => {
    const output = path.join(root, '.output');
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, BASE_SHA: baseSha, HEAD_SHA: head, GITHUB_OUTPUT: output },
    });
    return { status: result.status, stdout: result.stdout, output: readFileSync(output, 'utf8') };
  };
  // A branch from the release that carries the fork changes and records the base history.
  const sync = (forkFiles) => {
    git('checkout', '-q', '-B', 'sync', release);
    commit(forkFiles);
    git('merge', '-q', '--no-ff', '-s', 'ours', '-m', 'record fork history', base);
    return git('rev-parse', 'HEAD');
  };
  return { git, commit, run, sync, release, base };
}

test('a sync pull request is measured from the declared release', (t) => {
  const { run, sync, release, base } = fixture(t);
  const result = run(sync({ [`${migrations}/0003_fork.sql`]: 'fork;\n' }));
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.output, `base=${release}\napplied=${base}\n`);
});

test('a sync that loses or edits a base-branch migration fails', (t) => {
  const { run, sync } = fixture(t);
  const result = run(sync({ [`${migrations}/0003_fork.sql`]: 'fork, edited;\n' }));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /0002_fork\.sql/);
  assert.equal(result.output, '');
});

test('a sync that changes or renames a release migration fails', (t) => {
  for (const forkFiles of [
    { [`${migrations}/0002_up.sql`]: 'up, edited;\n', [`${migrations}/0003_fork.sql`]: 'fork;\n' },
    { [`${migrations}/0002_up.sql`]: 'fork;\n' },
  ]) {
    const { run, sync } = fixture(t);
    const result = run(sync(forkFiles));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /Release migrations.*0002_up\.sql/);
    assert.equal(result.output, '');
  }
});

test("the repository's own declaration is well formed", () => {
  const declaration = JSON.parse(readFileSync(new URL('../../upstream-release.json', import.meta.url), 'utf8'));
  assert.match(declaration.commit, /^[0-9a-f]{40}$/);
  assert.match(declaration.tag, /^v\d{4}\.\d+\.\d+$/);
});

test('an ordinary pull request keeps the base branch', (t) => {
  const { git, commit, run } = fixture(t);
  git('checkout', '-q', '-b', 'feature');
  const result = run(commit({ 'file.txt': 'x\n' }));
  assert.deepEqual([result.status, result.output], [0, '']);
});

test('a pull request cannot declare its own release', (t) => {
  const { commit, run, sync, release } = fixture(t, { declare: false });
  sync({ [`${migrations}/0003_fork.sql`]: 'fork;\n' });
  const result = run(commit({ '.github/upstream-release.json': JSON.stringify({ tag: 'v1', commit: release }) }));
  assert.deepEqual([result.status, result.output], [0, '']);
});

test('the exception ends when the base branch holds the release', (t) => {
  const { run, sync } = fixture(t);
  const merged = sync({ [`${migrations}/0003_fork.sql`]: 'fork;\n' });
  const result = run(merged, merged);
  assert.deepEqual([result.status, result.output], [0, '']);
});

test('the policy job loads the script from the base tip and passes its result to every diff check', () => {
  const workflow = readFileSync(new URL('../../workflows/pr-trusted.yml', import.meta.url), 'utf8');
  assert.match(workflow, /git show "\$trusted_base:\.github\/scripts\/upstream-release-base\.mjs" > "\$script"/);
  assert.match(workflow, /RELEASE_BASE: \$\{\{ steps\.release_sync\.outputs\.base \}\}/);
  assert.match(workflow, /BASE_SHA="\$\{RELEASE_BASE:-\$trusted_base\}" node "\$policy" pr/);
  const policyJob = workflow.split('\n  policy:\n')[1].split('\n  typecheck_release_registry:\n')[0];
  assert.doesNotMatch(policyJob, /"\$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
});
