#!/usr/bin/env node
/**
 * upstream-release-base.mjs (fork only)
 *
 * A pull request that brings an upstream release into the fork carries all upstream changes since
 * the last sync. Measured from the base branch, the diff-based policy checks then judge upstream's
 * work as the pull request's own. For such a pull request this script reports the release commit as
 * the diff base, so the checks judge only what the fork adds to the release.
 *
 * The release is declared in .github/upstream-release.json ON THE BASE BRANCH, so a pull request
 * cannot declare its own. The exception applies only while the pull request holds the declared
 * commit and the base branch does not. After the merge it switches itself off.
 *
 * Keep this file free of imports outside node:*. The PR policy job runs the copy from the current
 * base-branch tip.
 *
 * Environment: BASE_SHA (base-branch tip), HEAD_SHA, GITHUB_OUTPUT.
 * Output, only when the exception applies: `base=<release commit>`, and `applied=<base-branch tip>`,
 * whose migrations the running deployment can already have applied.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const DECLARATION = '.github/upstream-release.json';
const MIGRATIONS = 'packages/db/src/migrations';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const succeeds = (...args) => spawnSync('git', args, { stdio: 'ignore' }).status === 0;
const isAncestor = (ancestor, descendant) => succeeds('merge-base', '--is-ancestor', ancestor, descendant);

/** Map of blob id to path for the migration SQL files at `ref`. */
function migrationBlobs(ref) {
  const entries = git('ls-tree', '-r', '-z', ref, '--', MIGRATIONS).split('\0').filter(Boolean);
  return new Map(entries.filter((entry) => entry.endsWith('.sql')).map((entry) => {
    const [meta, file] = entry.split('\t');
    return [meta.split(' ')[2], file];
  }));
}

function fail(message) {
  console.log(`::error title=Upstream release sync::${message}`);
  process.exit(1);
}

const { BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output } = process.env;
if (!base || !head || !succeeds('cat-file', '-e', `${base}:${DECLARATION}`)) process.exit(0);

const { tag, commit } = JSON.parse(git('show', `${base}:${DECLARATION}`));
if (!/^[0-9a-f]{40}$/.test(commit ?? '')) fail(`${DECLARATION} must name a full commit id.`);
if (!isAncestor(commit, head) || isAncestor(commit, base)) process.exit(0);

// Migration order is then measured from the release, so check here that no migration the base
// branch can already have applied is lost or edited. A renumbered file with the same bytes passes.
const headBlobs = migrationBlobs(head);
const lost = [...migrationBlobs(base)].filter(([blob]) => !headBlobs.has(blob)).map(([, file]) => file);
if (lost.length > 0) fail(`Migrations on the base branch are missing or changed in this pull request: ${lost.join(', ')}`);

console.log(`Upstream release sync (${tag}): diff-based policy checks measure from ${commit}.`);
appendFileSync(output, `base=${commit}\napplied=${base}\n`);
