import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { countTerminalRows, createPrompter, runWithProgress } from '../src/core/prompter.mjs';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { runInteractiveSetup } from '../src/modules/wizard.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function makeGitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-wiz-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

test('prompter supports multi-select comma lists, all/none, defaults, and validation retries', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = '';
  output.on('data', chunk => { captured += chunk.toString(); });

  const prompter = createPrompter({ input, output, plain: true });
  input.end([
    '99',     // invalid selectOne -> retries
    '2',      // valid selectOne -> b
    'bad',    // invalid multiSelect -> retries
    'none',   // below minSelected=1 -> retries
    '1,3',    // valid multiSelect -> a,c
    'all',    // multiSelect all
    '',       // default text
    'n'       // confirm false
  ].join('\n') + '\n');

  const single = await prompter.selectOne('Pick one', ['a', 'b'], 'a');
  assert.equal(single, 'b');

  const multi = await prompter.multiSelect('Pick many', ['a', 'b', 'c'], ['a'], { minSelected: 1 });
  assert.deepEqual(multi, ['a', 'c']);

  const allPicked = await prompter.multiSelect('Pick all', ['x', 'y'], []);
  assert.deepEqual(allPicked, ['x', 'y']);

  const txt = await prompter.textInput('Project', 'default-proj');
  assert.equal(txt, 'default-proj');

  const ok = await prompter.confirm('Continue?', true);
  assert.equal(ok, false);

  prompter.close();
  assert.match(captured, /Invalid selection/);
  assert.match(captured, /at least 1/);
});

test('hooks install merges .claude/settings.local.json safely and supports multi-format install', t => {
  const repo = makeGitRepo(t);
  assert.equal(spawnSync(process.execPath, [CLI, 'init', '--target', repo, '--preset', 'node-service']).status, 0);

  // Pre-seed user settings to verify non-destructive merge
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({
    customKey: 'keep-me',
    permissions: {
      allow: ['Bash(npm test)'],
      deny: ['Read(.env)']
    }
  }, null, 2));

  const res = spawnSync(
    process.execPath,
    [CLI, 'hooks', 'install', '--target', repo, '--format', 'agents,claude-combined,claude-settings,claude-commands,cursor'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(res.status, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.installed, true);
  assert.equal(json.results.length, 5);

  const claudeMd = fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8');
  assert.match(claudeMd, /@AGENTS\.md/);
  assert.match(claudeMd, /HARNESS-ENGINE:START/);

  const settings = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.equal(settings.customKey, 'keep-me');
  assert.ok(settings.permissions.allow.includes('Bash(npm test)'));
  assert.ok(settings.permissions.allow.includes('Bash(harness-engine *)'));
  assert.ok(settings.permissions.deny.includes('Read(.env)'));
  assert.ok(settings.permissions.deny.includes('Edit(.harness/learning/approved/**)'));

  assert.ok(fs.existsSync(path.join(repo, '.claude', 'commands', 'harness-plan.md')));
  assert.ok(fs.existsSync(path.join(repo, '.claude', 'commands', 'harness-implement.md')));
  assert.ok(fs.existsSync(path.join(repo, '.claude', 'commands', 'harness-verify.md')));
  assert.ok(fs.existsSync(path.join(repo, '.cursor', 'rules', 'harness.mdc')));
});

test('interactive setup wizard configures Codex + Agy + Claude combined rules via multi-select', async t => {
  const repo = makeGitRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const input = new PassThrough();
  const output = new PassThrough();

  // Answers matching prompt order:
  // 1) preset: 2 (node-service)
  // 2) project id: billing-api
  // 3) project name: Billing API
  // 4) modules: Auth, Billing
  // 5) agents multiSelect: 1,2,3 (codex, agy, claude)
  // 6) primary adapter: 1 (codex) or 2 (agy) -> 2 (agy)
  // 7) model: '' (Enter -> null, use agy's active default model)
  // 8) session binding: 1 (env_optional)
  // 9) claude rule strategy: 1 (combined @AGENTS.md)
  // 10) .claude/ artifacts multiSelect: '' (default claude-settings, claude-commands)
  // 11) protected paths multiSelect: '' (defaults incl .claude, claude.md, .github/)
  // 12) hooks multiSelect: '' (defaults: agents, claude-combined, claude-settings, claude-commands)
  // 13) exclude mode: 1 (info_exclude)
  // 14) exclude hooks: n (default)
  // 15) confirm apply: y
  input.end([
    '2',
    'billing-api',
    'Billing API',
    'Auth, Billing',
    '1,2,3',
    '2',
    '',
    '1',
    '1',
    '',
    '',
    '',
    '1',
    'n',
    'y'
  ].join('\n') + '\n');

  const result = await runInteractiveSetup(ctx, {
    flags: new Set(['skip-adapter-probe']),
    input,
    output,
    plain: true
  });

  assert.equal(result.initialized, true);
  assert.deepEqual(result.agents, ['codex', 'agy', 'claude']);
  assert.equal(result.profile.project.id, 'billing-api');
  assert.deepEqual(result.profile.project.modules, ['Auth', 'Billing']);
  assert.equal(result.profile.orchestrator.adapter, 'agy');
  assert.equal(result.profile.orchestrator.model, null);
  assert.equal(result.profile.orchestrator.session_binding.mode, 'env_optional');
  assert.equal(result.profile.governance.rules_file, 'AGENTS.md');
  assert.ok(result.profile.governance.protected_paths.includes('.claude'));
  assert.equal(result.doctor.status, 'PASS');

  assert.match(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), /model=agent-default/);
  assert.match(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md/);
  assert.ok(fs.existsSync(path.join(repo, '.claude', 'settings.local.json')));
  assert.ok(fs.existsSync(path.join(repo, '.claude', 'commands', 'harness-implement.md')));
});

test('interactive CLI init --interactive supports Claude-only setup and clean cancel', t => {
  // 1) Claude-only setup via CLI subprocess piped stdin
  const repo = makeGitRepo(t);
  const res = spawnSync(
    process.execPath,
    [CLI, 'init', '--interactive', '--plain-prompt', '--skip-doctor', '--target', repo],
    {
      encoding: 'utf8',
      windowsHide: true,
      input: [
        '3',        // generic
        'claudex',  // id
        'Claudex',  // name
        '',         // modules unrestricted
        '3',        // agents: 3 (claude only)
        'sonnet',   // model
        '1',        // session binding: env_optional
        '1',        // claude rule strategy: standalone CLAUDE.md
        '',         // .claude artifacts defaults
        '',         // protected paths defaults
        '',         // hooks defaults (claude, claude-settings, claude-commands)
        '1',        // info_exclude
        'n',        // exclude hooks
        'y'         // apply
      ].join('\n') + '\n'
    }
  );
  assert.equal(res.status, 0, res.stderr);
  const profile = JSON.parse(fs.readFileSync(path.join(repo, '.harness', 'config', 'profile.json'), 'utf8'));
  assert.equal(profile.orchestrator.adapter, 'claude');
  assert.equal(profile.orchestrator.executable, 'claude');
  assert.equal(profile.orchestrator.model, 'sonnet');
  assert.equal(profile.governance.rules_file, 'CLAUDE.md');
  assert.ok(fs.existsSync(path.join(repo, 'CLAUDE.md')));
  assert.equal(fs.existsSync(path.join(repo, 'AGENTS.md')), false);

  // 2) Cancel at preview leaves repo completely untouched
  const repoCancel = makeGitRepo(t);
  const cancelled = spawnSync(
    process.execPath,
    [CLI, 'setup', '--plain-prompt', '--skip-doctor', '--target', repoCancel],
    {
      encoding: 'utf8',
      windowsHide: true,
      input: ['1', '', '', '', '1', '', '1', '', '', '1', 'n', 'n'].join('\n') + '\n'
    }
  );
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(fs.existsSync(path.join(repoCancel, '.harness')), false);
});

test('tty prompter tracks wrapped physical rows, respects default cursor, rejects Ctrl+C, and emits progress', async () => {
  assert.equal(countTerminalRows('short', 40), 1);
  assert.equal(countTerminalRows('1234567890'.repeat(5), 40), 2);
  assert.equal(countTerminalRows('\x1b[32mgreen\x1b[0m', 10), 1);

  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  output.isTTY = true;
  output.columns = 40;

  let rawOut = '';
  output.on('data', chunk => { rawOut += chunk.toString(); });

  const prompter = createPrompter({ input, output });
  const longTitle = 'Choose primary orchestrator adapter for automated multi-agent dispatch:';
  const pickPromise = prompter.selectOne(longTitle, [
    { value: 'codex', label: 'codex' },
    { value: 'agy', label: 'agy' }
  ], 'agy');

  // Wait a tick for initial render, move Up (from default agy -> codex), then Enter
  await new Promise(r => setImmediate(r));
  input.write('\x1b[A');
  await new Promise(r => setImmediate(r));
  input.write('\r');

  const picked = await pickPromise;
  assert.equal(picked, 'codex');

  // First render had 1 title (2 rows at width 40) + 1 hint (1 row) + 2 choices (2 rows) = 5 physical rows
  assert.match(rawOut, /\x1b\[5A\r\x1b\[J/);
  assert.match(rawOut, /-> Selected: codex/);

  // Verify Ctrl+C rejects cleanly without throwing uncaught exception
  const ctrlCPromise = prompter.selectOne('Cancel check:', ['a', 'b'], 'a');
  await new Promise(r => setImmediate(r));
  input.write('\x03');
  await assert.rejects(ctrlCPromise, /Setup cancelled by user/);

  // Verify runWithProgress emits TTY spinner frames and elapsed completion
  let spinnerOut = '';
  const spinnerStream = new PassThrough();
  spinnerStream.on('data', c => { spinnerOut += c.toString(); });
  const val = await runWithProgress(
    spinnerStream,
    'Probing adapter',
    async () => {
      await new Promise(r => setTimeout(r, 30));
      return 42;
    },
    { isTty: true, intervalMs: 10 }
  );
  assert.equal(val, 42);
  assert.match(spinnerOut, /\[ok\] Probing adapter/);

  // Verify tty textInput passes prompt through readline.question so _refreshLine never erases it
  let ttyLineBuffer = '';
  const ttyInput = new PassThrough();
  const ttyOutput = new PassThrough();
  ttyInput.isTTY = true;
  ttyInput.setRawMode = () => {};
  ttyOutput.isTTY = true;
  ttyOutput.columns = 80;
  ttyOutput.cursorTo = x => { if (x === 0) ttyLineBuffer = ''; };
  ttyOutput.clearScreenDown = () => { ttyLineBuffer = ''; };
  ttyOutput.on('data', chunk => {
    const s = chunk.toString();
    ttyLineBuffer += s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  });

  const ttyPrompter = createPrompter({ input: ttyInput, output: ttyOutput });
  const textPromise = ttyPrompter.textInput('  Project ID (slug: a-z, 0-9, -)', 'blog');
  await new Promise(r => setImmediate(r));
  assert.match(ttyLineBuffer, /Project ID \(slug: a-z, 0-9, -\) \[blog\]: $/);
  ttyInput.write('my-blog\n');
  assert.equal(await textPromise, 'my-blog');
  ttyPrompter.close();

  prompter.close();
});

test('interactive wizard outputs step-by-step progress markers during apply', async t => {
  const repo = makeGitRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = '';
  output.on('data', chunk => { captured += chunk.toString(); });

  input.end([
    '1', '', '', '', '1', '', '1', '', '', '1', 'n', 'y'
  ].join('\n') + '\n');

  const result = await runInteractiveSetup(ctx, {
    flags: new Set(['skip-adapter-probe']),
    input,
    output,
    plain: true
  });

  assert.equal(result.initialized, true);
  assert.match(captured, /Step 2\/6 — Project Settings \(press Enter to keep \[default\]\):/);
  assert.doesNotMatch(captured, /\(Enter = keep\)/);
  assert.match(captured, /\(Enter = unrestricted\)/);
  assert.match(captured, /\[1\/4\] Initializing \.harness workspace & profile/);
  assert.match(captured, /\[ok\] \[1\/4\]/);
  assert.match(captured, /\[2\/4\] Installing governance hooks/);
  assert.match(captured, /\[3\/4\] Checking Git, runtime state & memory evidence/);
  assert.match(captured, /\[4\/4\] Skipping adapter CLI probe/);
});

test('wizard excludes generated hook files from Git when local-only option is confirmed', async t => {
  const repo = makeGitRepo(t);
  const ctx = createWorkspaceContext({ targetRoot: repo });
  const input = new PassThrough();
  const output = new PassThrough();

  // dotnet-clean, defaults, codex+agy, codex, active model, none session, protected defaults,
  // hooks (1,2 = agents + codex-skills), info_exclude, exclude hooks = y, apply = y
  input.end([
    '1', '', '', '', '', '1', '', '3', '', '1,2', '1', 'y', 'y'
  ].join('\n') + '\n');

  const result = await runInteractiveSetup(ctx, {
    flags: new Set(['skip-adapter-probe']),
    input,
    output,
    plain: true
  });

  assert.equal(result.initialized, true);
  assert.ok(fs.existsSync(path.join(repo, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-plan', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-implement', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'harness-orchestrator', 'SKILL.md')));

  const excludeText = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.match(excludeText, /\/\.harness\//);
  assert.match(excludeText, /\/AGENTS\.md/);
  assert.match(excludeText, /\/\.agents\/skills\/harness-plan\//);
  assert.match(excludeText, /\/\.agents\/skills\/harness-implement\//);
  assert.match(excludeText, /\/\.agents\/skills\/harness-orchestrator\//);

  const porcelain = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  assert.equal(porcelain, '');
});
