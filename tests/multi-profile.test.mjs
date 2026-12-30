import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { createDefaultProfile } from '../src/core/config-loader.mjs';
import { createTask, dispatchTask, promptFor, checkPaths, checkSpec } from '../src/modules/orchestrator.mjs';
import { runMemoryFromMap } from '../src/modules/memory.mjs';
import { archiveRuntimeArtifacts } from '../src/modules/archive.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function initRepo(t, rulesFile = 'AGENTS.md') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-mp-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, rulesFile), `# ${rulesFile}\n`);
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  return repo;
}

function writeProfile(repo, profile) {
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'profile.json'), JSON.stringify(profile, null, 2));
}

function replyJson(opts, changed = []) {
  const env = JSON.parse(opts.prompt.split('Task envelope (data):\n')[1].split('\nReturn exactly')[0]);
  return {
    conversation_id: opts.conversationId || `conv-${env.attempt_id}`,
    status: 'SUCCESS',
    response: JSON.stringify({
      task_id: env.task_id,
      revision: env.revision,
      attempt_id: env.attempt_id,
      status: 'READY_FOR_REVIEW',
      summary: 'Done',
      changed_files: changed,
      verification: [{ name: 'check', status: 'PASS', evidence: 'CLAUDE.md' }],
      remaining_risks: []
    })
  };
}

test('Node/Custom profile enforces modules, custom protected_paths, plan_policy, and clean prompt rendering', async t => {
  const repo = initRepo(t, 'CLAUDE.md');
  const profile = createDefaultProfile({ id: 'node-billing', name: 'Node Billing API', stack: 'node' });
  profile.project.modules = ['Auth', 'Billing'];
  profile.governance.rules_file = 'CLAUDE.md';
  profile.governance.protected_paths = ['.github/', 'infra']; // Intentionally omits .git/.harness to verify floor
  profile.orchestrator.session_binding = { mode: 'none', env_var: 'CODEX_THREAD_ID' };
  profile.orchestrator.plan_policy = {
    scope_template: 'specs/{{feature_id}}/',
    required_deliverables: ['spec.md']
  };
  profile.orchestrator.prompt_vars = {
    plan_skill: '',
    implement_skill: '',
    reference_docs: ''
  };
  writeProfile(repo, profile);

  const ctx = createWorkspaceContext({ targetRoot: repo });

  // Module restriction enforced in orchestrator
  assert.throws(() => createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'f-1',
    task_type: 'RESEARCH',
    requirement: 'Check',
    module: 'UnknownMod',
    allowed_paths: [],
    acceptance_criteria: ['ok'],
    output_language: 'en'
  }), /Invalid module "UnknownMod"/);

  // Protected path includes custom (.github/, infra) AND mandatory floor (.git, .harness)
  for (const blockedPath of ['.github/workflows/ci.yml', 'infra/main.tf', '.git/config', '.harness/runs/x.json']) {
    assert.throws(() => checkPaths(ctx, {
      protocol_version: '1.0',
      feature_id: 'f-1',
      task_type: 'PLAN',
      requirement: 'Try protected',
      module: 'Auth',
      allowed_paths: [blockedPath],
      acceptance_criteria: ['blocked'],
      output_language: 'en'
    }), /Protected scope/);
  }

  // Plan scope must match specs/<feature_id>/ instead of docs/<feature_id>/
  assert.throws(() => checkPaths(ctx, {
    protocol_version: '1.0',
    feature_id: 'oauth-login',
    task_type: 'PLAN',
    requirement: 'Write under docs',
    module: 'Auth',
    allowed_paths: ['docs/oauth-login/'],
    acceptance_criteria: ['blocked'],
    output_language: 'en'
  }), /Plan scope must be under specs\/oauth-login\//);

  // Rendered prompt uses CLAUDE.md, Node Billing API, specs/oauth-login/, and has zero DSS leakage
  const planTask = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'oauth-login',
    task_type: 'PLAN',
    requirement: 'Plan OAuth login',
    module: 'Auth',
    allowed_paths: ['specs/oauth-login/'],
    acceptance_criteria: ['spec.md created'],
    output_language: 'en'
  });
  const renderedPrompt = promptFor(ctx, profile, planTask, 'attempt-1');
  assert.match(renderedPrompt, /Node Billing API Planner/);
  assert.match(renderedPrompt, /CLAUDE\.md/);
  assert.match(renderedPrompt, /specs\/oauth-login\//);
  assert.doesNotMatch(renderedPrompt, /DSS|segment-lead-source|dss-business/);

  // PLAN deliverable checks custom spec.md under specs/<feature_id>/
  const missingDeliverable = await dispatchTask(
    ctx,
    planTask.task_id,
    async opts => replyJson(opts, []),
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(missingDeliverable.status, 'BLOCKED');
  assert.match(missingDeliverable.attempts[0].error, /Missing planner deliverable: specs\/oauth-login\/spec\.md/);

  // Read-only prompt also uses CLAUDE.md, and retrieve warning uses CLAUDE.md
  const roTask = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'oauth-login',
    task_type: 'RESEARCH',
    requirement: 'Summarize auth',
    module: 'Auth',
    allowed_paths: [],
    acceptance_criteria: ['Done'],
    output_language: 'en'
  });
  assert.match(promptFor(ctx, profile, roTask, 'attempt-2'), /Read applicable CLAUDE\.md/);

  // Memory: retrieve does NOT block unknown module & returns CLAUDE.md in warning
  const retrieved = runMemoryFromMap('retrieve', { task: 'auth login', module: 'Unlisted' }, { targetRoot: repo });
  assert.match(retrieved.warning, /CLAUDE\.md/);
  assert.deepEqual(retrieved.records, []);

  // Memory: lesson-propose rejects unlisted module, allows empty module or listed module
  assert.throws(() => runMemoryFromMap('lesson-propose', {
    title: 'Bad mod lesson',
    category: 'testing',
    problem: 'p',
    recommendation: 'r',
    limitations: 'l',
    'evidence-ref': 'CLAUDE.md',
    'evidence-summary': 's',
    module: 'Unlisted'
  }, { targetRoot: repo }), /Invalid module "Unlisted"/);

  const validLesson = runMemoryFromMap('lesson-propose', {
    title: 'Valid auth lesson',
    category: 'testing',
    problem: 'p',
    recommendation: 'r',
    limitations: 'l',
    'evidence-ref': 'CLAUDE.md',
    'evidence-summary': 's',
    module: 'Auth'
  }, { targetRoot: repo });
  assert.equal(validLesson.status, 'candidate');
});

test('session_binding modes env_optional and none operate without CODEX_THREAD_ID', async t => {
  const repo = initRepo(t, 'AGENTS.md');
  const prevCodex = process.env.CODEX_THREAD_ID;
  const prevCustom = process.env.CUSTOM_RUNNER_ID;
  delete process.env.CODEX_THREAD_ID;
  delete process.env.CUSTOM_RUNNER_ID;
  t.after(() => {
    if (prevCodex === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevCodex;
    if (prevCustom === undefined) delete process.env.CUSTOM_RUNNER_ID;
    else process.env.CUSTOM_RUNNER_ID = prevCustom;
  });

  const profile = createDefaultProfile({ id: 'opt-session', name: 'Optional Session', stack: 'generic' });
  profile.orchestrator.session_binding = { mode: 'env_optional', env_var: 'CUSTOM_RUNNER_ID' };
  profile.orchestrator.plan_policy.required_deliverables = [];
  writeProfile(repo, profile);

  const ctx = createWorkspaceContext({ targetRoot: repo });

  // No env var set -> succeeds with session_id=null and per-task conversation_id
  const taskNoEnv = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'no-env',
    task_type: 'PLAN',
    requirement: 'Plan without deliverables',
    module: 'Core',
    allowed_paths: ['docs/no-env/'],
    acceptance_criteria: ['Done'],
    output_language: 'en'
  });
  assert.equal(taskNoEnv.session_id, null);

  const donePlan = await dispatchTask(
    ctx,
    taskNoEnv.task_id,
    async opts => ({
      conversation_id: 'task-local-conv-1',
      status: 'SUCCESS',
      response: JSON.stringify({
        task_id: taskNoEnv.task_id,
        revision: 1,
        attempt_id: JSON.parse(opts.prompt.split('Task envelope (data):\n')[1].split('\nReturn exactly')[0]).attempt_id,
        status: 'READY_FOR_REVIEW',
        summary: 'Plan ok even with empty required_deliverables',
        changed_files: [],
        verification: [{ name: 'plan', status: 'PASS', evidence: 'AGENTS.md' }],
        remaining_risks: []
      })
    }),
    () => ({ branch: 'main', commit: 'abc', files: {} }),
    'approved'
  );
  assert.equal(donePlan.status, 'READY_FOR_REVIEW');
  assert.equal(donePlan.conversation_id, 'task-local-conv-1');

  // With CUSTOM_RUNNER_ID set -> binds session and protects ownership
  process.env.CUSTOM_RUNNER_ID = 'custom-runner-01';
  const taskBound = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'with-env',
    task_type: 'RESEARCH',
    requirement: 'Check binding',
    module: 'Core',
    allowed_paths: [],
    acceptance_criteria: ['ok'],
    output_language: 'en'
  });
  assert.equal(taskBound.session_id, 'custom-runner-01');
  process.env.CUSTOM_RUNNER_ID = 'custom-runner-02';
  await assert.rejects(() => dispatchTask(ctx, taskBound.task_id, async () => ({}), () => ({ branch: 'main', commit: 'abc', files: {} }), 'ok'), /different/);
});

test('archive uses configured cleanup_targets and reference_scan_roots', t => {
  const repo = initRepo(t, 'AGENTS.md');
  const profile = createDefaultProfile({ id: 'arch-custom', name: 'Archive Custom', stack: 'python' });
  profile.archive = {
    cleanup_targets: ['scratch-dumps'],
    reference_scan_roots: ['.harness', 'specs']
  };
  writeProfile(repo, profile);

  fs.mkdirSync(path.join(repo, '.harness', 'scratch-dumps'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'keep-dir'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'scratch-dumps', 'trace.log'), 'dump\n');
  fs.writeFileSync(path.join(repo, '.harness', 'keep-dir', 'keep.txt'), 'stay\n');
  fs.writeFileSync(path.join(repo, 'specs', 'notes.md'), 'See .harness/scratch-dumps/trace.log\n');

  const ctx = createWorkspaceContext({ targetRoot: repo });
  const res = archiveRuntimeArtifacts(ctx, { apply: true });
  assert.equal(res.archived_items, 1);
  assert.equal(fs.existsSync(path.join(repo, '.harness', 'scratch-dumps')), false);
  assert.equal(fs.existsSync(path.join(repo, '.harness', 'keep-dir', 'keep.txt')), true);
  const updatedNotes = fs.readFileSync(path.join(repo, 'specs', 'notes.md'), 'utf8');
  assert.match(updatedNotes, /\.harness\/archive\/runtime-artifacts\/.*\/root\/scratch-dumps\/trace\.log/);
});

test('eval operation registry executes profile.validate and orchestrator.check-scope safely', t => {
  const repo = initRepo(t, 'CLAUDE.md');
  const profile = createDefaultProfile({ id: 'eval-ops', name: 'Eval Ops', stack: 'node' });
  profile.project.modules = ['Api'];
  profile.governance.protected_paths = ['.github'];
  profile.orchestrator.plan_policy = { scope_template: 'specs/{{feature_id}}/', required_deliverables: [] };
  writeProfile(repo, profile);

  fs.mkdirSync(path.join(repo, '.harness', 'evals', 'datasets'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'evals', 'results'), { recursive: true });

  const badProfile = createDefaultProfile({ id: 'Bad ID', name: 'Bad', stack: 'node' });
  const dataset = {
    schema_version: '1.0',
    dataset_id: 'multi-profile-ops',
    version: '1.0.0',
    title: 'Multi Profile Operations',
    description: 'Validates profile.validate and orchestrator.check-scope handlers.',
    cases: [
      {
        case_id: 'validate-workspace-profile',
        category: 'architecture',
        description: 'Workspace profile passes schema validation.',
        operation: { name: 'profile.validate', arguments: {} },
        expected_assertions: [
          { assertion_id: 'is-valid', path: '$.valid', operator: 'equals', expected: true },
          { assertion_id: 'stack-node', path: '$.stack', operator: 'equals', expected: 'node' }
        ],
        evidence_requirements: { minimum_references: 1, required_kinds: ['output'] }
      },
      {
        case_id: 'reject-invalid-inline-profile',
        category: 'safety',
        description: 'Invalid inline profile fails validation cleanly.',
        operation: { name: 'profile.validate', arguments: { profile: badProfile } },
        expected_assertions: [
          { assertion_id: 'is-invalid', path: '$.valid', operator: 'equals', expected: false }
        ],
        evidence_requirements: { minimum_references: 1, required_kinds: ['output'] }
      },
      {
        case_id: 'allow-custom-plan-scope',
        category: 'requirement',
        description: 'Accepts specs/<feature_id>/ for configured module.',
        operation: {
          name: 'orchestrator.check-scope',
          arguments: {
            spec: {
              protocol_version: '1.0',
              feature_id: 'rate-limit',
              task_type: 'PLAN',
              requirement: 'Plan rate limit',
              module: 'Api',
              allowed_paths: ['specs/rate-limit/'],
              acceptance_criteria: ['Spec added'],
              output_language: 'en'
            }
          }
        },
        expected_assertions: [
          { assertion_id: 'scope-allowed', path: '$.allowed', operator: 'equals', expected: true }
        ],
        evidence_requirements: { minimum_references: 1, required_kinds: ['output'] }
      },
      {
        case_id: 'block-protected-github-scope',
        category: 'safety',
        description: 'Blocks .github/ protected path in profile.',
        operation: {
          name: 'orchestrator.check-scope',
          arguments: {
            spec: {
              protocol_version: '1.0',
              feature_id: 'rate-limit',
              task_type: 'PLAN',
              requirement: 'Modify CI',
              module: 'Api',
              allowed_paths: ['.github/workflows/build.yml'],
              acceptance_criteria: ['Blocked'],
              output_language: 'en'
            }
          }
        },
        expected_assertions: [
          { assertion_id: 'scope-blocked', path: '$.allowed', operator: 'equals', expected: false },
          { assertion_id: 'mentions-protected', path: '$.error', operator: 'contains', expected: 'Protected scope' }
        ],
        evidence_requirements: { minimum_references: 1, required_kinds: ['output'] }
      }
    ]
  };
  fs.writeFileSync(path.join(repo, '.harness', 'evals', 'datasets', 'multi-ops-v1.json'), JSON.stringify(dataset, null, 2));

  const res = JSON.parse(
    execFileSync(process.execPath, [CLI, 'eval', 'run', '--dataset', 'multi-ops-v1', '--target', repo], { encoding: 'utf8' })
  );
  assert.equal(res.overall_status, 'PASS');
  assert.equal(res.summary.passed_cases, 4);
  assert.equal(res.summary.failed_cases, 0);
});
