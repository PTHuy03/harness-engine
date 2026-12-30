import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { doctorWorkspace } from '../src/modules/configurator.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true });
}

function makeEmptyGitRepo(t, withCommit = true) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-cfg-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  if (withCommit) {
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  }
  return repo;
}

test('init initializes clean .harness tree, updates exclude idempotently, and supports unborn git flag', t => {
  const unbornRepo = makeEmptyGitRepo(t, false);
  const failUnborn = runCli(['init', '--target', unbornRepo]);
  assert.equal(failUnborn.status, 1);
  assert.match(failUnborn.stderr, /--allow-unborn-git/);

  const okUnborn = runCli(['init', '--target', unbornRepo, '--allow-unborn-git', '--id', 'unborn-app']);
  assert.equal(okUnborn.status, 0, okUnborn.stderr);
  assert.equal(JSON.parse(okUnborn.stdout).profile.project.id, 'unborn-app');

  const repo = makeEmptyGitRepo(t, true);
  const initialized = runCli([
    'init', '--target', repo,
    '--preset', 'generic',
    '--id', 'billing-api',
    '--name', 'Billing API',
    '--stack', 'node',
    '--adapter', 'claude',
    '--model', 'sonnet',
    '--exclude', 'gitignore'
  ]);
  assert.equal(initialized.status, 0, initialized.stderr);
  const initJson = JSON.parse(initialized.stdout);
  assert.equal(initJson.initialized, true);
  assert.equal(initJson.eval_dataset_seeded, true);
  assert.equal(initJson.profile.orchestrator.adapter, 'claude');
  assert.equal(initJson.profile.orchestrator.executable, 'claude');
  assert.match(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), /\/\.harness\//);
  assert.deepEqual(fs.readdirSync(path.join(repo, '.harness', 'learning', 'approved')), []);

  // Re-init without --force fails closed
  const dupInit = runCli(['init', '--target', repo]);
  assert.equal(dupInit.status, 1);
  assert.match(dupInit.stderr, /already initialized/);

  // Seeded memory-core-v1 runs cleanly immediately after init
  const evalRun = runCli(['eval', 'run', '--dataset', 'memory-core-v1', '--target', repo]);
  assert.equal(evalRun.status, 0, evalRun.stderr);
  assert.equal(JSON.parse(evalRun.stdout).overall_status, 'PASS');
});

test('config list/get/set/add/remove enforces schema and validates paths atomically', t => {
  const repo = makeEmptyGitRepo(t, true);
  assert.equal(runCli(['init', '--target', repo]).status, 0);

  const setModel = runCli(['config', 'set', '--target', repo, 'orchestrator.model', 'gemini-4-neon-medium']);
  assert.equal(setModel.status, 0, setModel.stderr);
  assert.equal(JSON.parse(setModel.stdout).value, 'gemini-4-neon-medium');

  const getModel = runCli(['config', 'get', '--target', repo, 'orchestrator.model']);
  assert.equal(JSON.parse(getModel.stdout).value, 'gemini-4-neon-medium');

  const clearModel = runCli(['config', 'set', '--target', repo, 'orchestrator.model', 'null']);
  assert.equal(clearModel.status, 0, clearModel.stderr);
  assert.equal(JSON.parse(clearModel.stdout).value, null);

  const addProtected = runCli(['config', 'add', '--target', repo, 'governance.protected_paths', '.github/']);
  assert.equal(addProtected.status, 0, addProtected.stderr);
  assert.ok(JSON.parse(addProtected.stdout).value.includes('.github/'));

  // Supports -- prefixed value via --value flag
  const addFlagArg = runCli([
    'config', 'add', '--target', repo,
    '--path', 'orchestrator.adapter_options.extra_args',
    '--value', '--verbose'
  ]);
  assert.equal(addFlagArg.status, 0, addFlagArg.stderr);
  assert.deepEqual(JSON.parse(addFlagArg.stdout).value, ['--verbose']);

  const remProtected = runCli(['config', 'remove', '--target', repo, 'governance.protected_paths', '.github/']);
  assert.equal(remProtected.status, 0, remProtected.stderr);
  assert.equal(JSON.parse(remProtected.stdout).value.includes('.github/'), false);

  // Invalid enum or path traversal fails closed and leaves profile intact
  const badStack = runCli(['config', 'set', '--target', repo, 'project.stack', 'rust']);
  assert.equal(badStack.status, 1);
  const badPath = runCli(['config', 'set', '--target', repo, 'memory.paths.runs', '.harness/../escape']);
  assert.equal(badPath.status, 1);
  const listAfter = JSON.parse(runCli(['config', 'list', '--target', repo]).stdout);
  assert.equal(listAfter.memory.paths.runs, '.harness/runs');
});

test('preset list/show/export/apply preserves project identity and runtime history', t => {
  const repo = makeEmptyGitRepo(t, true);
  assert.equal(runCli(['init', '--target', repo, '--id', 'keep-id', '--name', 'Keep Name']).status, 0);

  const listed = JSON.parse(runCli(['preset', 'list']).stdout);
  assert.ok(listed.presets.some(p => p.id === 'generic'));

  const shown = JSON.parse(runCli(['preset', 'show', 'generic']).stdout);
  assert.equal(shown.schema_version, '2.0');

  const exportFile = path.join(repo, 'exported-preset.json');
  const exported = runCli(['preset', 'export', '--target', repo, '--out', exportFile]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.ok(fs.existsSync(exportFile));

  fs.writeFileSync(path.join(repo, '.harness', 'runs', 'run-keep-1.json'), '{"keep":true}\n');
  const applied = JSON.parse(runCli(['preset', 'apply', '--target', repo, '--preset', 'generic']).stdout);
  assert.equal(applied.project.id, 'keep-id');
  assert.equal(applied.project.name, 'Keep Name');
  assert.ok(fs.existsSync(path.join(repo, '.harness', 'runs', 'run-keep-1.json')));
});

test('doctor reports PASS, WARN (--strict -> 1), and FAIL on broken evidence/locks/adapters', async t => {
  const repo = makeEmptyGitRepo(t, true);
  assert.equal(runCli(['init', '--target', repo]).status, 0);

  const healthyCli = runCli(['doctor', '--target', repo, '--skip-adapter-probe']);
  assert.equal(healthyCli.status, 0, healthyCli.stderr);
  assert.equal(JSON.parse(healthyCli.stdout).status, 'PASS');

  // Inject broken candidate evidence -> WARN (exit 0 normally, exit 1 with --strict)
  fs.writeFileSync(path.join(repo, '.harness', 'learning', 'candidates', 'lesson-bad.json'), JSON.stringify({
    evidence: [{ ref: 'missing/file.cs' }]
  }));
  const warnRun = runCli(['doctor', '--target', repo, '--skip-adapter-probe']);
  assert.equal(warnRun.status, 0);
  assert.equal(JSON.parse(warnRun.stdout).status, 'WARN');

  const strictRun = runCli(['doctor', '--target', repo, '--skip-adapter-probe', '--strict']);
  assert.equal(strictRun.status, 1);

  // Inject stale lock -> FAIL (exit 1)
  fs.mkdirSync(path.join(repo, '.harness', 'orchestrator', '.lock'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'orchestrator', '.lock', 'owner.json'), JSON.stringify({ pid: 999999 }));
  const failRun = runCli(['doctor', '--target', repo, '--skip-adapter-probe']);
  assert.equal(failRun.status, 1);
  assert.equal(JSON.parse(failRun.stdout).status, 'FAIL');
  fs.rmSync(path.join(repo, '.harness', 'orchestrator', '.lock'), { recursive: true, force: true });

  // Doctor adapter_probe works through AdapterRegistry
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const docWithMissingExe = await doctorWorkspace(ctx, {
    spawnProcess: () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); }
  });
  assert.equal(docWithMissingExe.status, 'FAIL');
  assert.equal(docWithMissingExe.checks.find(c => c.name === 'adapter_probe').status, 'FAIL');
});

test('upgrade migrates v1 repo with backup while preserving runs and v1 compatibility', t => {
  const repo = makeEmptyGitRepo(t, true);
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'orchestrator'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'runs', 'run-v1-old.json'), '{"id":"old"}\n');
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
    memory_policy: { max_retrieved_records_per_task: 8 }
  }, null, 2));
  fs.writeFileSync(path.join(repo, '.harness', 'orchestrator', 'config.json'), JSON.stringify({
    protocol_version: '1.0',
    agy_executable: 'agy',
    thread_model: 'gemini-4-neon-high',
    timeout_seconds: 750,
    max_corrective_attempts: 2
  }, null, 2));

  const withoutFlag = JSON.parse(runCli(['upgrade', '--target', repo]).stdout);
  assert.equal(withoutFlag.upgraded, false);

  const dry = JSON.parse(runCli(['upgrade', '--target', repo, '--to-v2', '--dry-run']).stdout);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(fs.existsSync(path.join(repo, '.harness', 'config', 'profile.json')), false);

  const upgraded = JSON.parse(runCli(['upgrade', '--target', repo, '--to-v2']).stdout);
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.migrated_from, 'v1');
  assert.ok(fs.existsSync(path.join(repo, '.harness', 'config', 'profile.json')));
  assert.ok(fs.existsSync(path.join(repo, '.harness', 'config', 'harness.json')));
  assert.ok(fs.existsSync(path.join(repo, upgraded.backup_directory, 'harness.json')));
  assert.ok(fs.existsSync(path.join(repo, '.harness', 'runs', 'run-v1-old.json')));

  const afterConfigGet = JSON.parse(runCli(['config', 'get', '--target', repo, 'orchestrator.timeout_seconds']).stdout);
  assert.equal(afterConfigGet.value, 750);
});

test('uninstall dry-run previews safely, preserves user content, blocks on lock, and cleans excludes on --apply', t => {
  const repo = makeEmptyGitRepo(t, true);
  assert.equal(runCli(['init', '--target', repo, '--preset', 'node-service']).status, 0);

  // Seed user rules & unrelated skill + Claude settings before installing managed artifacts
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Team Rules\n\nKeep clean boundaries.\n');
  fs.mkdirSync(path.join(repo, '.agents', 'skills', 'team-skill'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'team-skill', 'SKILL.md'), '# Team Skill\n');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({
    keepFlag: true,
    permissions: { allow: ['Bash(npm test)'], deny: ['Read(.env)'] }
  }, null, 2));

  assert.equal(
    runCli(['hooks', 'install', '--target', repo, '--format', 'agents,codex-skills,claude-combined,claude-settings,claude-commands']).status,
    0
  );

  // Seed hook exclude entries alongside a user exclude entry
  const excludePath = path.join(repo, '.git', 'info', 'exclude');
  const existingExclude = fs.readFileSync(excludePath, 'utf8');
  fs.writeFileSync(excludePath, `${existingExclude}/custom-local.log\n/AGENTS.md\n/.agents/skills/harness-plan/\n`);

  // Dry-run does not modify anything
  const dry = JSON.parse(runCli(['uninstall', '--target', repo]).stdout);
  assert.equal(dry.mode, 'dry-run');
  assert.equal(dry.harness_dir.action, 'would_delete');
  assert.ok(fs.existsSync(path.join(repo, '.harness')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-plan', 'SKILL.md')));

  // Refuse deleting .harness while orchestrator lock exists
  fs.mkdirSync(path.join(repo, '.harness', 'orchestrator', '.lock'), { recursive: true });
  const blocked = runCli(['uninstall', '--target', repo, '--apply']);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /orchestrator lock/);

  // --keep-harness succeeds even with lock and strips managed blocks cleanly
  const keepHarnessRes = JSON.parse(runCli(['uninstall', '--target', repo, '--apply', '--keep-harness', '--keep-exclude']).stdout);
  assert.equal(keepHarnessRes.mode, 'apply');
  assert.equal(keepHarnessRes.harness_dir.action, 'kept');
  assert.ok(fs.existsSync(path.join(repo, '.harness')));
  assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), '# Team Rules\n\nKeep clean boundaries.\n');
  assert.equal(fs.existsSync(path.join(repo, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-plan')), false);
  assert.equal(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-implement')), false);
  assert.equal(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-orchestrator')), false);
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'team-skill', 'SKILL.md')));
  const settingsAfter = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(settingsAfter.keepFlag, true);
  assert.deepEqual(settingsAfter.permissions.allow, ['Bash(npm test)']);
  assert.deepEqual(settingsAfter.permissions.deny, ['Read(.env)']);

  // Remove lock and run full uninstall -> removes .harness and Harness exclude lines while preserving /custom-local.log
  fs.rmSync(path.join(repo, '.harness', 'orchestrator', '.lock'), { recursive: true, force: true });
  const fullRes = JSON.parse(runCli(['uninstall', '--target', repo, '--apply']).stdout);
  assert.equal(fullRes.harness_dir.removed, true);
  assert.equal(fs.existsSync(path.join(repo, '.harness')), false);
  const excludeAfter = fs.readFileSync(excludePath, 'utf8');
  assert.match(excludeAfter, /\/custom-local\.log/);
  assert.doesNotMatch(excludeAfter, /\/\.harness\//);
  assert.doesNotMatch(excludeAfter, /\/AGENTS\.md/);
  assert.doesNotMatch(excludeAfter, /\/\.agents\/skills\/harness-plan\//);
});
