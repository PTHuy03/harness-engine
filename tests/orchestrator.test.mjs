import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { sha256 } from '../src/core/fs-safe.mjs';
import {
  createTask,
  dispatchTask,
  reviewTask,
  recoverTask,
  cancelTask,
  finishTaskRun,
  reviseTask,
  adoptTask
} from '../src/modules/orchestrator.mjs';
import { getMemoryStatus, runMemoryFromMap } from '../src/modules/memory.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function setupTargetRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-orch-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n');
  fs.mkdirSync(path.join(repo, 'src', 'Crm'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'Crm', 'Service.cs'), 'class Service {}\n');
  fs.mkdirSync(path.join(repo, 'docs', 'feat-a'), { recursive: true });
  const specDoc = '# Approved Spec\n';
  fs.writeFileSync(path.join(repo, 'docs', 'feat-a', 'spec.md'), specDoc);
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');

  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'orchestrator'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'harness.json'), JSON.stringify({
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
  fs.writeFileSync(path.join(repo, '.harness', 'orchestrator', 'config.json'), JSON.stringify({
    protocol_version: '1.0',
    agy_executable: 'agy',
    thread_model: 'gemini-4-neon-high',
    timeout_seconds: 900,
    max_corrective_attempts: 2
  }, null, 2));

  return { repo, specHash: sha256(Buffer.from(specDoc, 'utf8')) };
}

function makeReply(opts, changed = [], status = 'READY_FOR_REVIEW') {
  const env = JSON.parse(opts.prompt.split('Task envelope (data):\n')[1].split('\nReturn exactly')[0]);
  return {
    conversation_id: opts.conversationId || 'agy-conv-1',
    status: 'SUCCESS',
    response: JSON.stringify({
      task_id: env.task_id,
      revision: env.revision,
      attempt_id: env.attempt_id,
      status,
      summary: 'Completed scoped work',
      changed_files: changed,
      verification: [{ name: 'unit', status: 'PASS', evidence: 'AGENTS.md' }],
      remaining_risks: []
    })
  };
}

test('orchestrator operates cleanly on external repo without local scripts and updates memory in-process', async t => {
  const { repo, specHash } = setupTargetRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const prevThread = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = 'thread-external-01';
  t.after(() => {
    if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThread;
  });

  const task = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'feat-a',
    task_type: 'IMPLEMENT',
    requirement: 'Implement scoped feature',
    module: 'Crm',
    allowed_paths: ['src/Crm/'],
    acceptance_criteria: ['Scoped file updated'],
    output_language: 'vi',
    approved_input: { path: 'docs/feat-a/spec.md', sha256: specHash, approval_ref: 'user-approved' }
  });

  let snaps = 0;
  const takeSnap = () => {
    snaps += 1;
    return snaps === 1
      ? { branch: 'main', commit: 'abc', files: {} }
      : { branch: 'main', commit: 'abc', files: { 'src/Crm/Service.cs': 'h2' } };
  };

  const dispatched = await dispatchTask(
    ctx,
    task.task_id,
    async opts => {
      assert.equal(opts.workspaceRoot, path.resolve(repo));
      return makeReply(opts, ['src/Crm/Service.cs']);
    },
    takeSnap,
    'approved-context'
  );
  assert.equal(dispatched.status, 'READY_FOR_REVIEW');
  assert.ok(dispatched.run_id);

  const reviewed = reviewTask(
    ctx,
    task.task_id,
    {
      decision: 'APPROVED',
      summary: 'Verified implementation',
      checks: [{ name: 'Build check', status: 'PASS', evidence: 'AGENTS.md', summary: 'Checked' }]
    },
    () => ({ branch: 'main', commit: 'abc', files: { 'src/Crm/Service.cs': 'h2' } })
  );
  assert.equal(reviewed.status, 'APPROVED');

  const finished = finishTaskRun(
    ctx,
    task.task_id,
    () => ({ branch: 'main', commit: 'abc', files: { 'src/Crm/Service.cs': 'h2' } })
  );
  assert.equal(finished.harness_finished, true);

  const status = runMemoryFromMap('status', {}, { targetRoot: repo });
  assert.equal(status.counts.run_statuses.COMPLETED, 1);
});

test('orchestrator handles fenced JSON, dispatch failure closing run_id, revise and CLI create/status', async t => {
  const { repo, specHash } = setupTargetRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const prevThread = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = 'thread-external-02';
  t.after(() => {
    if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThread;
  });

  const specFile = path.join(repo, '.harness', 'req.json');
  fs.writeFileSync(specFile, JSON.stringify({
    protocol_version: '1.0',
    feature_id: 'feat-a',
    task_type: 'RESEARCH',
    requirement: 'Inspect rules',
    module: 'Crm',
    allowed_paths: [],
    acceptance_criteria: ['Summary returned'],
    output_language: 'vi'
  }));

  const createdCli = JSON.parse(
    execFileSync(process.execPath, [CLI, 'orchestrator', 'create', '--file', specFile, '--target', repo], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_THREAD_ID: 'thread-external-02' }
    })
  );
  const loadedCli = JSON.parse(
    execFileSync(process.execPath, [CLI, 'orchestrator', 'status', '--id', createdCli.task_id, '--target', repo], {
      encoding: 'utf8'
    })
  );
  assert.equal(loadedCli.task_id, createdCli.task_id);

  // Dispatch fenced JSON on RESEARCH task
  const ok = await dispatchTask(
    ctx,
    createdCli.task_id,
    async opts => {
      const r = makeReply(opts);
      return { ...r, response: '```json\n' + r.response + '\n```' };
    },
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(ok.status, 'READY_FOR_REVIEW');

  // Revise task and verify history saved
  const revised = reviseTask(ctx, createdCli.task_id, {
    protocol_version: '1.0',
    feature_id: 'feat-a',
    task_type: 'RESEARCH',
    requirement: 'Inspect rules v2',
    module: 'Crm',
    allowed_paths: [],
    acceptance_criteria: ['Summary v2'],
    output_language: 'vi'
  });
  assert.equal(revised.revision, 2);

  // Dispatch IMPLEMENT failure closes run_id as BLOCKED
  const impl = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'feat-a',
    task_type: 'IMPLEMENT',
    requirement: 'Fail cleanly',
    module: 'Crm',
    allowed_paths: ['src/Crm/'],
    acceptance_criteria: ['Closed cleanly'],
    output_language: 'vi',
    approved_input: { path: 'docs/feat-a/spec.md', sha256: specHash, approval_ref: 'user-approved' }
  });
  const blocked = await dispatchTask(
    ctx,
    impl.task_id,
    async () => { throw new Error('agy simulated error'); },
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.harness_finished, true);
  assert.equal(getMemoryStatus(ctx, JSON.parse(fs.readFileSync(path.join(repo, '.harness', 'config', 'harness.json'), 'utf8'))).counts.run_statuses.BLOCKED, 1);

  // Adopting with conflicting conversation on same thread fails; fresh thread succeeds
  const legacyFile = path.join(repo, '.harness', 'orchestrator', 'tasks', `${revised.task_id}.json`);
  const legacyData = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  delete legacyData.codex_thread_id;
  delete legacyData.session_id;
  legacyData.conversation_id = 'legacy-conv-1';
  fs.writeFileSync(legacyFile, JSON.stringify(legacyData, null, 2));
  assert.throws(() => adoptTask(ctx, revised.task_id, true, true), /different AGY conversation/);

  process.env.CODEX_THREAD_ID = 'thread-external-03';
  const adopted = adoptTask(ctx, revised.task_id, true, true);
  assert.equal(adopted.codex_thread_id, 'thread-external-03');
  assert.equal(adopted.conversation_id, 'legacy-conv-1');
});

test('orchestrator validates PLAN deliverables, recover, cancel, CLI recover-lock and BLOCKED exit code', async t => {
  const { repo, specHash } = setupTargetRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const prevThread = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = 'thread-external-04';
  t.after(() => {
    if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThread;
  });

  const planMissing = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'plan-b',
    task_type: 'PLAN',
    requirement: 'Plan feature B',
    module: 'Crm',
    allowed_paths: ['docs/plan-b/'],
    acceptance_criteria: ['Two markdown files'],
    output_language: 'vi'
  });
  const missingResult = await dispatchTask(
    ctx,
    planMissing.task_id,
    async opts => makeReply(opts, []),
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(missingResult.status, 'BLOCKED');
  assert.match(missingResult.attempts[0].error, /Missing planner deliverable/);

  const recovered = recoverTask(ctx, planMissing.task_id, true, () => ({ branch: 'main', commit: 'abc', files: {} }));
  assert.equal(recovered.status, 'CHANGES_REQUIRED');

  fs.mkdirSync(path.join(repo, 'docs', 'plan-b'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'plan-b', 'plan-b.md'), '# Plan B\n');
  fs.writeFileSync(path.join(repo, 'docs', 'plan-b', 'plan-b-schema.md'), '# Schema B\n');
  const planDone = await dispatchTask(
    ctx,
    planMissing.task_id,
    async opts => makeReply(opts, ['docs/plan-b/plan-b.md', 'docs/plan-b/plan-b-schema.md']),
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(planDone.status, 'READY_FOR_REVIEW');

  const cliSpec = path.join(repo, '.harness', 'cli-impl.json');
  fs.writeFileSync(cliSpec, JSON.stringify({
    protocol_version: '1.0',
    feature_id: 'feat-a',
    task_type: 'IMPLEMENT',
    requirement: 'Trigger CLI blocked exit',
    module: 'Crm',
    allowed_paths: ['src/Crm/'],
    acceptance_criteria: ['Handles agy error'],
    output_language: 'vi',
    approved_input: { path: 'docs/feat-a/spec.md', sha256: specHash, approval_ref: 'user-approved' }
  }));
  const orchConfigPath = path.join(repo, '.harness', 'orchestrator', 'config.json');
  const orchConfig = JSON.parse(fs.readFileSync(orchConfigPath, 'utf8'));
  orchConfig.agy_executable = 'nonexistent-agy-binary-xyz';
  fs.writeFileSync(orchConfigPath, JSON.stringify(orchConfig, null, 2));

  const created = JSON.parse(execFileSync(process.execPath, [CLI, 'orchestrator', 'create', '--file', cliSpec, '--target', repo], {
    encoding: 'utf8',
    env: { ...process.env, CODEX_THREAD_ID: 'thread-external-04' }
  }));
  const cliDispatch = spawnSync(
    process.execPath,
    [CLI, 'orchestrator', 'dispatch', '--id', created.task_id, '--context-approval', 'approved', '--target', repo],
    { encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: 'thread-external-04' }, windowsHide: true }
  );
  assert.equal(cliDispatch.status, 1);
  assert.equal(JSON.parse(cliDispatch.stdout).status, 'BLOCKED');

  const recImpl = recoverTask(ctx, created.task_id, true);
  assert.equal(recImpl.status, 'CHANGES_REQUIRED');
  const cancelled = cancelTask(ctx, created.task_id, true, 'Cancelled after inspection');
  assert.equal(cancelled.status, 'CANCELLED');

  const lockDir = path.join(repo, '.harness', 'orchestrator', '.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  const deadProc = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', windowsHide: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: deadProc.pid, started_at: new Date().toISOString() }));
  const recLock = JSON.parse(execFileSync(
    process.execPath,
    [CLI, 'orchestrator', 'recover-lock', '--confirmed-stopped', '--target', repo],
    { encoding: 'utf8' }
  ));
  assert.equal(recLock.recovered, true);
  assert.equal(fs.existsSync(lockDir), false);
});
