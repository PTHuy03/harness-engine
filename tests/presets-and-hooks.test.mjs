import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { validateProfileData } from '../src/core/config-loader.mjs';
import { END_MARKER, START_MARKER } from '../src/modules/hooks.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');
const PRESETS_DIR = path.resolve('presets');

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true });
}

function makeGitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-p6-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), '# Project\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

test('all 4 standard presets validate against profile.schema.json and pass init + doctor + eval', t => {
  const files = fs.readdirSync(PRESETS_DIR).filter(f => f.endsWith('.json')).sort();
  assert.deepEqual(files, ['dotnet-clean.json', 'generic.json', 'modular-dss.json', 'node-service.json']);

  const listed = JSON.parse(runCli(['preset', 'list']).stdout);
  assert.deepEqual(listed.presets.map(p => p.id), ['dotnet-clean', 'generic', 'modular-dss', 'node-service']);

  for (const file of files) {
    const presetId = file.slice(0, -5);
    const repo = makeGitRepo(t);
    const ctx = createWorkspaceContext({ targetRoot: repo });
    const rawPreset = JSON.parse(fs.readFileSync(path.join(PRESETS_DIR, file), 'utf8'));
    validateProfileData(ctx, rawPreset);

    const initRes = runCli(['init', '--target', repo, '--preset', presetId]);
    assert.equal(initRes.status, 0, `${presetId}: ${initRes.stderr}`);
    const docRes = runCli(['doctor', '--target', repo, '--skip-adapter-probe']);
    assert.equal(docRes.status, 0, `${presetId}: ${docRes.stdout}`);
    assert.equal(JSON.parse(docRes.stdout).status, 'PASS');
    const evalRes = runCli(['eval', 'run', '--dataset', 'memory-core-v1', '--target', repo]);
    assert.equal(evalRes.status, 0, `${presetId}: ${evalRes.stderr}`);
    assert.equal(JSON.parse(evalRes.stdout).overall_status, 'PASS');
  }

  const nodePreset = JSON.parse(fs.readFileSync(path.join(PRESETS_DIR, 'node-service.json'), 'utf8'));
  assert.equal(nodePreset.governance.rules_file, 'AGENTS.md');
  assert.equal(nodePreset.orchestrator.plan_policy.scope_template, 'specs/{{feature_id}}/');
});

test('hooks render and install update managed blocks idempotently without losing user content', t => {
  const repo = makeGitRepo(t);
  assert.equal(runCli(['init', '--target', repo, '--preset', 'node-service', '--model', 'gemini-4-neon-medium']).status, 0);

  // Render preview does not create AGENTS.md
  const rendered = JSON.parse(runCli(['hooks', 'render', '--target', repo]).stdout);
  assert.equal(rendered.format, 'agents');
  assert.equal(rendered.target_path, 'AGENTS.md');
  assert.match(rendered.content, /specs\/\{\{feature_id\}\}\//);
  assert.match(rendered.content, /gemini-4-neon-medium/);
  assert.equal(fs.existsSync(path.join(repo, 'AGENTS.md')), false);

  // Pre-populate AGENTS.md with user rules
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Project Rules\n\nKeep clean architecture.\n');

  // Dry-run does not modify AGENTS.md
  const dry = JSON.parse(runCli(['hooks', 'install', '--target', repo, '--dry-run']).stdout);
  assert.equal(dry.installed, false);
  assert.equal(dry.action, 'append');
  assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), '# Project Rules\n\nKeep clean architecture.\n');

  // First real install appends managed block
  const first = JSON.parse(runCli(['hooks', 'install', '--target', repo]).stdout);
  assert.equal(first.installed, true);
  assert.equal(first.action, 'append');
  const afterFirst = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.ok(afterFirst.startsWith('# Project Rules\n\nKeep clean architecture.\n'));
  assert.ok(afterFirst.includes(START_MARKER) && afterFirst.includes(END_MARKER));

  // Second install without config change is unchanged
  const same = JSON.parse(runCli(['hooks', 'install', '--target', repo]).stdout);
  assert.equal(same.action, 'unchanged');

  // Update model via config set, then re-install -> updates only inside markers
  assert.equal(runCli(['config', 'set', '--target', repo, 'orchestrator.model', 'sonnet']).status, 0);
  const updated = JSON.parse(runCli(['hooks', 'install', '--target', repo]).stdout);
  assert.equal(updated.action, 'update');
  const afterUpdate = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
  assert.ok(afterUpdate.startsWith('# Project Rules\n\nKeep clean architecture.\n'));
  assert.match(afterUpdate, /model=sonnet/);
  assert.equal(afterUpdate.split(START_MARKER).length, 2);

  // codex-skill format installs SKILL.md cleanly
  const skillInstall = JSON.parse(runCli(['hooks', 'install', '--target', repo, '--format', 'codex-skill']).stdout);
  assert.equal(skillInstall.target_path, '.agents/skills/harness-workflow/SKILL.md');
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-workflow', 'SKILL.md')));

  // codex-skills format installs all 3 specialized skills idempotently
  const skillsInstall = JSON.parse(runCli(['hooks', 'install', '--target', repo, '--format', 'codex-skills']).stdout);
  assert.equal(skillsInstall.installed, true);
  assert.equal(skillsInstall.target_path, '.agents/skills/');
  assert.equal(skillsInstall.files.length, 3);
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-plan', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-implement', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-orchestrator', 'SKILL.md')));
  assert.match(fs.readFileSync(path.join(repo, '.agents', 'skills', 'harness-orchestrator', 'SKILL.md'), 'utf8'), /orchestrator dispatch/);

  const skillsAgain = JSON.parse(runCli(['hooks', 'install', '--target', repo, '--format', 'codex-skills']).stdout);
  assert.equal(skillsAgain.action, 'unchanged');

  // Path traversal via --out fails closed
  const badOut = runCli(['hooks', 'install', '--target', repo, '--out', '../outside.md']);
  assert.equal(badOut.status, 1);
  assert.match(badOut.stderr, /Unsafe repo-relative path/);
});

test('init --with-hooks auto-detects claude format and installs CLAUDE.md hook cleanly', t => {
  const repo = makeGitRepo(t);
  const res = runCli([
    'init', '--target', repo,
    '--preset', 'generic',
    '--adapter', 'claude',
    '--model', 'sonnet',
    '--with-hooks'
  ]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hooks.format, 'claude');
  assert.equal(out.hooks.target_path, 'CLAUDE.md');
  assert.ok(fs.existsSync(path.join(repo, 'CLAUDE.md')));
  assert.match(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), /adapter=claude/);
});
