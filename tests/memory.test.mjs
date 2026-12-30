import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function setupExternalRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-mem-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  fs.mkdirSync(path.join(repo, 'tests', 'Crm.UnitTests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'Crm.UnitTests', 'SampleTests.cs'), '// test\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');

  const cfgDir = path.join(repo, '.harness', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'harness.json'), JSON.stringify({
    schema_version: '1.0',
    integration_status: 'skill_driven_cli_v1',
    storage_mode: 'local_only',
    paths: {
      runs: '.harness/runs',
      checkpoints: '.harness/checkpoints',
      episodic_memory: '.harness/memory/episodic',
      semantic_memory: '.harness/memory/semantic',
      procedural_memory: '.harness/memory/procedural',
      lesson_candidates: '.harness/learning/candidates',
      lessons_approved: '.harness/learning/approved',
      eval_datasets: '.harness/evals/datasets',
      eval_results: '.harness/evals/results'
    },
    execution_policy: { max_corrective_attempts_per_distinct_failure: 2 },
    memory_policy: { max_retrieved_records_per_task: 5 }
  }, null, 2));
  return repo;
}

const runCli = (repo, ...args) => JSON.parse(
  execFileSync(process.execPath, [CLI, 'memory', ...args, '--target', repo], { encoding: 'utf8' })
);

function makeLesson(id, status, trigger, ref) {
  return {
    schema_version: '1.0',
    lesson_id: `lesson-${id}`,
    title: 'CRM Activity sorting fallback',
    status,
    category: 'testing',
    scope: { modules: ['Crm'], related_paths: ['tests/Crm.UnitTests/SampleTests.cs'], trigger_terms: [trigger] },
    observation: { problem: 'Missing fallback', recommendation: 'Check EndDate fallback', limitations: 'CRM only' },
    evidence: [{ kind: 'test', ref, summary: 'Verified test', verification_status: 'verified' }],
    verification: 'verified',
    created_at: new Date().toISOString(),
    approval: status === 'approved'
      ? { decision: 'approved', reviewer: 'human', reviewed_at: new Date().toISOString() }
      : { decision: 'pending', reviewer: null, reviewed_at: null }
  };
}

test('memory CLI operates against external --target repo with zero local scripts', t => {
  const repo = setupExternalRepo(t);
  fs.mkdirSync(path.join(repo, '.harness', 'learning', 'approved'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'learning', 'candidates'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.harness', 'learning', 'approved', 'lesson-a.json'),
    JSON.stringify(makeLesson('a', 'approved', 'EndDate', 'tests/Crm.UnitTests/SampleTests.cs'))
  );
  fs.writeFileSync(
    path.join(repo, '.harness', 'learning', 'approved', 'lesson-missing.json'),
    JSON.stringify(makeLesson('missing', 'approved', 'EndDate', 'tests/missing.cs'))
  );
  fs.writeFileSync(
    path.join(repo, '.harness', 'learning', 'candidates', 'lesson-c.json'),
    JSON.stringify(makeLesson('c', 'candidate', 'EndDate', 'tests/Crm.UnitTests/SampleTests.cs'))
  );

  const unrelated = runCli(repo, 'retrieve', '--task', 'Unrelated payroll calculation', '--module', 'Crm');
  assert.equal(unrelated.records.length, 0);

  const matched = runCli(repo, 'retrieve', '--task', 'Verify EndDate fallback', '--module', 'Crm');
  assert.equal(matched.records.length, 1);
  assert.equal(matched.records[0].id, 'lesson-a');
});

test('memory run lifecycle detects dirty file edits and handles -- values and reconcile', t => {
  const repo = setupExternalRepo(t);
  fs.writeFileSync(path.join(repo, 'README.md'), 'dirty before start\n');

  const started = runCli(repo, 'run-start', '--title', '--smoke-test', '--source', 'smoke_test', '--scope', 'Crm');
  assert.deepEqual(started.preexisting_changed_paths, ['README.md']);

  const cp1 = runCli(repo, 'run-checkpoint', '--id', started.run_id, '--phase', 'EXECUTE', '--next', 'Edit file');
  assert.deepEqual(cp1.changed_paths, []);

  fs.writeFileSync(path.join(repo, 'README.md'), 'edited after start\n');
  runCli(repo, 'run-check', '--id', started.run_id, '--name', 'Unit tests', '--status', 'PASS', '--summary', '--flag-summary', '--evidence', 'tests/Crm.UnitTests/SampleTests.cs');
  runCli(repo, 'run-review', '--id', started.run_id, '--decision', 'APPROVED', '--summary', 'Reviewed');
  const finished = runCli(repo, 'run-finish', '--id', started.run_id, '--status', 'COMPLETED', '--summary', 'Done');
  assert.deepEqual(finished.changed_paths, ['README.md']);

  const stale = runCli(repo, 'run-start', '--title', 'Stale run', '--source', 'smoke_test', '--scope', 'Crm');
  const reconciled = runCli(repo, 'run-reconcile', '--id', stale.run_id, '--before', '2099-01-01T00:00:00Z', '--reason', 'Interrupted');
  assert.equal(reconciled.status, 'BLOCKED');

  const status = runCli(repo, 'status');
  assert.equal(status.counts.runs, 2);
  assert.equal(status.counts.run_statuses.COMPLETED, 1);
  assert.equal(status.counts.run_statuses.BLOCKED, 1);
});
