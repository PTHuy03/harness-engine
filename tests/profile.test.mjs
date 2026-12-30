import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceContext, loadHarnessConfig, loadOrchestratorConfig } from '../src/core/context.mjs';
import { createDefaultProfile, loadOptionalProfile, loadProfile } from '../src/core/config-loader.mjs';
import { createTask, dispatchTask } from '../src/modules/orchestrator.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');
const DATASET = path.resolve('datasets', 'memory-core-v1.json');

function createGitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-profile-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');
  return repo;
}

test('v2 profile.json loads, validates against schema, and drives memory, eval, and orchestrator', async t => {
  const repo = createGitRepo(t);
  const profile = createDefaultProfile({ id: 'node-service', name: 'Node Service', stack: 'node' });
  profile.orchestrator.model = 'gemini-4-neon-medium';
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'evals', 'datasets'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'profile.json'), JSON.stringify(profile, null, 2));
  fs.copyFileSync(DATASET, path.join(repo, '.harness', 'evals', 'datasets', 'memory-core-v1.json'));

  const ctx = createWorkspaceContext({ targetRoot: repo });
  const loaded = loadProfile(ctx, { requireOrchestrator: true });
  assert.equal(loaded.source_format, 'v2');
  assert.equal(loaded.reported_schema_version, '2.0');
  assert.equal(loaded.project.stack, 'node');
  assert.equal(loaded.orchestrator.model, 'gemini-4-neon-medium');

  const status = JSON.parse(
    execFileSync(process.execPath, [CLI, 'memory', 'status', '--target', repo], { encoding: 'utf8' })
  );
  assert.equal(status.schema_version, '2.0');

  const evalRes = JSON.parse(
    execFileSync(process.execPath, [CLI, 'eval', 'run', '--dataset', 'memory-core-v1', '--target', repo], { encoding: 'utf8' })
  );
  assert.equal(evalRes.overall_status, 'PASS');

  const prevThread = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = 'thread-profile-v2';
  t.after(() => {
    if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThread;
  });

  const task = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'profile-v2-test',
    task_type: 'RESEARCH',
    requirement: 'Check v2 config dispatch model',
    module: 'Core',
    allowed_paths: [],
    acceptance_criteria: ['Model propagated'],
    output_language: 'vi'
  });

  let dispatchedModel;
  const done = await dispatchTask(
    ctx,
    task.task_id,
    async opts => {
      dispatchedModel = opts.model;
      const env = JSON.parse(opts.prompt.split('Task envelope (data):\n')[1].split('\nReturn exactly')[0]);
      return {
        conversation_id: 'conv-v2',
        status: 'SUCCESS',
        response: JSON.stringify({
          task_id: env.task_id,
          revision: env.revision,
          attempt_id: env.attempt_id,
          status: 'READY_FOR_REVIEW',
          summary: 'Done',
          changed_files: [],
          verification: [{ name: 'check', status: 'PASS', evidence: 'AGENTS.md' }],
          remaining_risks: []
        })
      };
    },
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(done.status, 'READY_FOR_REVIEW');
  assert.equal(dispatchedModel, 'gemini-4-neon-medium');
});

test('v1 fallback maps harness.json and orchestrator/config.json without touching v1 files', t => {
  const repo = createGitRepo(t);
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'orchestrator'), { recursive: true });
  const v1HarnessRaw = JSON.stringify({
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
    memory_policy: { max_retrieved_records_per_task: 7 }
  }, null, 2);
  const v1OrchRaw = JSON.stringify({
    protocol_version: '1.0',
    agy_executable: 'agy',
    thread_model: 'gemini-4-neon-high',
    timeout_seconds: 600,
    max_corrective_attempts: 3
  }, null, 2);
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'harness.json'), v1HarnessRaw);
  fs.writeFileSync(path.join(repo, '.harness', 'orchestrator', 'config.json'), v1OrchRaw);

  const ctx = createWorkspaceContext({ targetRoot: repo });
  const profile = loadProfile(ctx, { requireOrchestrator: true });
  assert.equal(profile.source_format, 'v1');
  assert.equal(profile.reported_schema_version, '1.0');
  assert.equal(profile.memory.memory_policy.max_retrieved_records_per_task, 7);
  assert.equal(profile.orchestrator.timeout_seconds, 600);
  assert.equal(profile.orchestrator.max_corrective_attempts, 3);
  assert.deepEqual(profile.archive.cleanup_targets, ['ai-check', 'legacy-designers', 'legacy-publish']);

  assert.equal(loadHarnessConfig(ctx).schema_version, '1.0');
  assert.equal(loadOrchestratorConfig(ctx).thread_model, 'gemini-4-neon-high');
  assert.equal(fs.existsSync(path.join(repo, '.harness', 'config', 'profile.json')), false);
  assert.equal(fs.readFileSync(path.join(repo, '.harness', 'config', 'harness.json'), 'utf8'), v1HarnessRaw);
});

test('invalid v2 profile.json fails closed and never falls back to v1; missing config suggests init', t => {
  const repo = createGitRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });

  assert.throws(() => loadProfile(ctx), /harness-engine init/);
  assert.equal(loadOptionalProfile(ctx).source_format, 'none');

  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'harness.json'), JSON.stringify({
    schema_version: '1.0',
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
    memory_policy: { max_retrieved_records_per_task: 5 }
  }));

  const badProfile = createDefaultProfile({ id: 'Invalid ID With Spaces', name: 'Bad', stack: 'generic' });
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'profile.json'), JSON.stringify(badProfile));
  assert.throws(() => loadProfile(ctx), /invalid pattern/);
  assert.throws(() => loadOptionalProfile(ctx), /invalid pattern/);

  const traversal = createDefaultProfile({ id: 'bad-path', name: 'Bad Path', stack: 'node' });
  traversal.memory.paths.runs = '.harness/../escape';
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'profile.json'), JSON.stringify(traversal));
  assert.throws(() => loadProfile(ctx), /Unsafe/);
});
