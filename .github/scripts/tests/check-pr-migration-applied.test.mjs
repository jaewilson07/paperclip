import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { withoutApplied } from '../check-pr-migration-order.mjs';

const directory = 'packages/db/src/migrations';

test('only a byte-identical migration from the applied ref skips the compatibility check', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'applied-migrations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  const commit = (files) => {
    mkdirSync(path.join(root, directory), { recursive: true });
    for (const [name, sql] of Object.entries(files)) writeFileSync(path.join(root, directory, name), sql);
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const applied = commit({ '0001_fork.sql': 'fork;\n' });
  const head = commit({ '0009_fork.sql': 'fork;\n', '0010_new.sql': 'new;\n' });
  const files = [`${directory}/0009_fork.sql`, `${directory}/0010_new.sql`];

  assert.deepEqual(withoutApplied(files, head, applied, root), [`${directory}/0010_new.sql`]);
  assert.deepEqual(withoutApplied(files, head, '', root), files);
});

test('the migration step receives the applied ref from the release sync step', () => {
  const workflow = readFileSync(new URL('../../workflows/pr-trusted.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Validate migration ordering against target branch\n')[1].split('\n      - name: ')[0];
  assert.match(step, /APPLIED_MIGRATIONS_REF: \$\{\{ steps\.release_sync\.outputs\.applied \}\}/);
});
