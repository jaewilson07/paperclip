#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIRECTORY = 'packages/db/src/migrations/';
const MIGRATION_FILE_PATTERN = /^packages\/db\/src\/migrations\/(\d{4})_[^/]+\.sql$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function parseMigration(file) {
  const match = file.match(MIGRATION_FILE_PATTERN);
  return match ? { file, number: Number.parseInt(match[1], 10) } : null;
}

function formatMigrationNumber(number) {
  return String(number).padStart(4, '0');
}

export function checkMigrationOrder(baseMigrationFiles, prMigrationFiles) {
  const invalidFiles = [...baseMigrationFiles, ...prMigrationFiles]
    .filter((file) => !parseMigration(file));

  if (invalidFiles.length > 0) {
    return {
      passed: false,
      message: [
        'Migration SQL files must start with a 4-digit number:',
        ...invalidFiles.map((file) => `- ${file}`),
      ].join('\n'),
    };
  }

  if (prMigrationFiles.length === 0) {
    return { passed: true, message: 'No new migrations in this PR.' };
  }

  const baseMigrations = baseMigrationFiles.map(parseMigration);
  const prMigrations = prMigrationFiles.map(parseMigration);
  const latestBaseMigration = baseMigrations.reduce(
    (latest, migration) => migration.number > latest.number ? migration : latest,
    { file: '(none)', number: -1 },
  );
  const outOfOrder = prMigrations.filter(
    (migration) => migration.number <= latestBaseMigration.number,
  );

  if (outOfOrder.length === 0) {
    return {
      passed: true,
      message: `All new migrations follow ${latestBaseMigration.file}.`,
    };
  }

  const nextNumber = formatMigrationNumber(latestBaseMigration.number + 1);
  return {
    passed: false,
    message: [
      `The target branch already contains migrations through ${latestBaseMigration.file}.`,
      'This PR adds migration numbers that would be inserted into or collide with that history:',
      ...outOfOrder.map((migration) => `- ${migration.file}`),
      '',
      `Update from the target branch, then renumber this PR's migrations starting at ${nextNumber}`,
      'in their intended order. Keep each SQL filename, matching meta snapshot, and',
      'packages/db/src/migrations/meta/_journal.json entry aligned, then push again.',
      'Migration numbers are append-only and cannot reuse a number already present on the target branch.',
    ].join('\n'),
  };
}

/**
 * Judges whether the migrations a PR adds can be applied while the previous
 * release is still running. `unknown` or `requires_staging` without an
 * in-file override fails.
 */
export async function checkMigrationCompatibility(migrations, { priorMigrationSql, executorSource } = {}) {
  // Type-stripped by Node: the policy job runs before dependencies are installed.
  const { checkNewMigrationCompatibility, parseNonTransactionalMigrations } = await import(
    new URL('../../packages/db/src/migration-compatibility.ts', import.meta.url).href
  );
  // `executorSource` is the text of packages/db/src/client.ts. It names the
  // migrations that run outside a transaction, which CONCURRENTLY needs.
  const nonTransactionalMigrations = executorSource === undefined
    ? undefined
    : parseNonTransactionalMigrations(executorSource);
  if (nonTransactionalMigrations === null) {
    return {
      passed: false,
      errors: ['MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS was not found in packages/db/src/client.ts, so CONCURRENTLY migrations cannot be checked.'],
      notices: [],
    };
  }
  const { passed, errors, notices } = checkNewMigrationCompatibility(migrations, {
    priorMigrationSql,
    nonTransactionalMigrations,
  });
  return { passed, errors, notices };
}

function gitPaths(args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: REPO_ROOT })
    .split('\0')
    .filter(Boolean);
}

function gitTreeBlobs(ref) {
  const output = execFileSync(
    'git',
    ['ls-tree', '-r', '-z', ref, '--', MIGRATIONS_DIRECTORY],
    { encoding: 'utf8', cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 },
  );
  const blobs = new Map();
  for (const record of output.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const meta = record.slice(0, tab).split(' ');
    blobs.set(record.slice(tab + 1), meta[2]);
  }
  return blobs;
}

/**
 * During a fork sync the PR appears to add every upstream migration that the
 * old fork base did not have. Those migrations have already shipped upstream;
 * trust only files whose blob still matches the recorded upstream commit.
 */
function trustedUpstreamAdditions(headSha, prMigrationFiles) {
  const configPath = fileURLToPath(new URL('../upstream-sync.json', import.meta.url));
  let commit;
  try {
    commit = JSON.parse(readFileSync(configPath, 'utf8')).commit;
  } catch {
    return { commit: null, additions: [], baselineFiles: new Set(), headFiles: new Set() };
  }
  if (typeof commit !== 'string' || !SHA_PATTERN.test(commit)) {
    return { commit: null, additions: [], baselineFiles: new Set(), headFiles: new Set() };
  }
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, headSha], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
  } catch {
    return { commit: null, additions: [], baselineFiles: new Set(), headFiles: new Set() };
  }
  const baselineBlobs = gitTreeBlobs(commit);
  const headBlobs = gitTreeBlobs(headSha);
  const additions = prMigrationFiles.filter(
    (file) => baselineBlobs.has(file) && baselineBlobs.get(file) === headBlobs.get(file),
  );
  return {
    commit,
    additions,
    baselineFiles: new Set(baselineBlobs.keys()),
    headFiles: new Set(headBlobs.keys()),
  };
}

function escapeWorkflowCommand(message) {
  return message
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

async function main() {
  const [baseSha, headSha] = process.argv.slice(2);
  if (!SHA_PATTERN.test(baseSha ?? '') || !SHA_PATTERN.test(headSha ?? '')) {
    console.error('Usage: check-pr-migration-order.mjs <40-character base SHA> <40-character head SHA>');
    process.exit(2);
  }

  const baseMigrationFiles = gitPaths([
    'ls-tree', '-r', '--name-only', '-z', baseSha, '--', MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const prMigrationFiles = gitPaths([
    'diff', '--name-only', '--diff-filter=A', '-z', `${baseSha}...${headSha}`, '--',
    MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const trusted = prMigrationFiles.length > 0
    ? trustedUpstreamAdditions(headSha, prMigrationFiles)
    : { commit: null, additions: [], baselineFiles: new Set(), headFiles: new Set() };
  let orderBaseMigrationFiles = baseMigrationFiles;
  if (trusted.commit) {
    const trustedAdditionSet = new Set(trusted.additions);
    const trustedNumbers = new Set(
      prMigrationFiles
        .filter((file) => trustedAdditionSet.has(file))
        .map((file) => parseMigration(file)?.number)
        .filter((number) => number !== undefined),
    );
    const replacedForkMigrations = baseMigrationFiles.filter((file) => {
      const parsed = parseMigration(file);
      return parsed
        && !trusted.baselineFiles.has(file)
        && !trusted.headFiles.has(file)
        && trustedNumbers.has(parsed.number);
    });
    if (replacedForkMigrations.length > 0) {
      orderBaseMigrationFiles = baseMigrationFiles.filter(
        (file) => !replacedForkMigrations.includes(file),
      );
      console.log(
        `Allowing ${replacedForkMigrations.length} fork-local migration(s) replaced by ` +
          `same-numbered upstream migration(s) at ${trusted.commit.slice(0, 12)}.`,
      );
    }
  }
  const result = checkMigrationOrder(orderBaseMigrationFiles, prMigrationFiles);

  if (!result.passed) {
    console.error(
      `::error title=Migration numbers must follow the target branch::${escapeWorkflowCommand(result.message)}`,
    );
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);

  if (prMigrationFiles.length === 0) return;
  if (trusted.commit) {
    console.log(
      `Trusted upstream baseline ${trusted.commit.slice(0, 12)} accounts for ` +
        `${trusted.additions.length} of ${prMigrationFiles.length} added migration file(s).`,
    );
  }
  const compatibilityFiles = prMigrationFiles.filter((file) => !trusted.additions.includes(file));
  if (compatibilityFiles.length === 0) {
    console.log('Every new migration already ships at the trusted upstream baseline.');
    return;
  }

  const readAt = (ref, file) => execFileSync('git', ['show', `${ref}:${file}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const baseMigrationSet = new Set(baseMigrationFiles);
  const priorFiles = [...new Set([...baseMigrationFiles, ...trusted.additions])].sort();
  const priorMigrationSql = priorFiles.flatMap((file) => {
    const ref = baseMigrationSet.has(file) ? baseSha : headSha;
    try {
      return [readAt(ref, file)];
    } catch {
      return [];
    }
  });
  // The checkout is the merge of the PR into the target branch, so it holds
  // the target branch's migrations and the migrator source.
  const compatibility = await checkMigrationCompatibility(
    [...compatibilityFiles].sort().map((file) => ({
      fileName: file,
      sql: readAt(headSha, file),
    })),
    {
      priorMigrationSql,
      executorSource: readAt(headSha, 'packages/db/src/client.ts'),
    },
  );
  for (const notice of compatibility.notices) {
    console.log(`::notice title=Migration compatibility::${escapeWorkflowCommand(notice)}`);
    console.log(notice);
  }
  for (const error of compatibility.errors) {
    console.error(
      `::error title=Migration is not classified as safe under the running release::${escapeWorkflowCommand(error)}`,
    );
    console.error(error);
  }
  if (!compatibility.passed) process.exit(1);
  console.log('Every new migration is classified for application under the running release.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
