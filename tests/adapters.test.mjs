import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import {
  assertValidAdapterResponse,
  getAdapter,
  listAdapters,
  sanitizeExtraArgs
} from '../src/adapters/index.mjs';
import { runProcessWithFileStdio } from '../src/adapters/process-runner.mjs';
import { probeAgy } from '../src/adapters/agy.mjs';
import { invokeClaude, parseClaudeOutput, probeClaude } from '../src/adapters/claude.mjs';
import { invokeCodex, parseCodexOutput, probeCodex } from '../src/adapters/codex.mjs';
import { createWorkspaceContext } from '../src/core/context.mjs';
import { createDefaultProfile } from '../src/core/config-loader.mjs';
import { createTask, dispatchTask } from '../src/modules/orchestrator.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');

function makeTempDirs(t) {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'he-adp-ws-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'he-adp-tmp-'));
  t.after(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  return { workspaceRoot, tempRoot };
}

test('AdapterRegistry lists built-in adapters, fails closed on unknown ID, and enforces response & arg safety', () => {
  assert.deepEqual(listAdapters(), ['agy', 'claude', 'codex', 'custom-cli']);
  assert.throws(() => getAdapter('unknown-runner'), /Unknown orchestrator adapter/);
  assert.throws(() => assertValidAdapterResponse({ status: 'FAILED', conversation_id: 'c1', response: '{}' }), /non-success/);
  assert.throws(() => assertValidAdapterResponse({ status: 'SUCCESS', conversation_id: '', response: '{}' }), /missing conversation_id/);
  assert.throws(() => assertValidAdapterResponse({ status: 'SUCCESS', conversation_id: 'c2', response: '{}' }, 'c1'), /mismatch/);
  assert.throws(() => assertValidAdapterResponse({ status: 'SUCCESS', conversation_id: 'c1', response: {} }), /must be a string/);
  assert.throws(() => sanitizeExtraArgs(['--dangerously-skip-permissions']), /Forbidden unsafe adapter flag/);
  assert.throws(() => sanitizeExtraArgs(['--dangerously-bypass-approvals-and-sandbox=true']), /Forbidden unsafe adapter flag/);
});

test('process-runner enforces output size caps, timeouts, redacts stderr, and cleans temp stdio', async t => {
  const { workspaceRoot, tempRoot } = makeTempDirs(t);

  await assert.rejects(() => runProcessWithFileStdio({
    executable: 'fake',
    cwd: workspaceRoot,
    tempRoot,
    maxStdoutBytes: 10
  }, (_exe, _args, opts) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 1; setImmediate(() => child.emit('close', 1)); };
    fs.writeSync(opts.stdio[1], '0123456789ABCDEF');
    fs.writeSync(opts.stdio[2], 'secret=my_top_secret');
    return child;
  }), error => {
    assert.match(error.message, /output limit exceeded/);
    assert.match(error.message, /\[REDACTED\]/);
    assert.doesNotMatch(error.message, /my_top_secret/);
    return true;
  });
  assert.equal(fs.readdirSync(tempRoot).length, 0);
});

test('claude adapter invokes -p --output-format json --resume via stdin and supports probe', async t => {
  const { workspaceRoot, tempRoot } = makeTempDirs(t);
  let capturedArgs;
  let capturedStdin;
  const fakeSpawn = (_exe, args, opts) => {
    capturedArgs = args;
    capturedStdin = fs.readFileSync(opts.stdio[0], 'utf8');
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], JSON.stringify({
      type: 'result',
      is_error: false,
      session_id: 'claude-sess-1',
      result: '{"ok":true}'
    }));
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  };

  const res = await invokeClaude({
    executable: 'claude',
    model: 'sonnet',
    conversationId: 'claude-sess-1',
    prompt: 'hello claude',
    workspaceRoot,
    tempRoot,
    adapterOptions: { extra_args: ['--allowedTools', 'Read'] }
  }, fakeSpawn);
  assert.ok(capturedArgs.includes('-p'));
  assert.ok(capturedArgs.includes('--output-format'));
  assert.ok(capturedArgs.includes('--resume'));
  assert.ok(capturedArgs.includes('claude-sess-1'));
  assert.equal(capturedStdin, 'hello claude');
  assert.equal(res.conversation_id, 'claude-sess-1');
  assert.equal(res.response, '{"ok":true}');

  assert.throws(() => parseClaudeOutput(JSON.stringify({ is_error: true, result: 'rate limit' })), /rate limit/);

  const probed = await probeClaude({ executable: 'claude', workspaceRoot, tempRoot }, (_e, args, opts) => {
    assert.deepEqual(args, ['--version']);
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], '2.1.0 (Claude Code)\n');
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  });
  assert.equal(probed.ok, true);
});

test('codex adapter uses exec / exec resume with -o last message file and supports probe', async t => {
  const { workspaceRoot, tempRoot } = makeTempDirs(t);

  // Fresh turn: uses exec -C <workspaceRoot> ... -o <file> -
  let freshArgs;
  const fresh = await invokeCodex({
    executable: 'codex',
    model: 'gpt-5-codex',
    prompt: 'hello codex',
    workspaceRoot,
    tempRoot
  }, (_exe, args, opts) => {
    freshArgs = args;
    const outIdx = args.indexOf('-o');
    fs.writeFileSync(args[outIdx + 1], '{"fresh":true}', 'utf8');
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }) + '\n');
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  });
  assert.equal(freshArgs[0], 'exec');
  assert.ok(freshArgs.includes('-C'));
  assert.equal(freshArgs.at(-1), '-');
  assert.equal(fresh.conversation_id, 'codex-thread-1');
  assert.equal(fresh.response, '{"fresh":true}');

  // Resume turn: uses exec resume (without -C!) and reads thread_id + fallback JSONL text
  let resumeArgs;
  const resumed = await invokeCodex({
    executable: 'codex',
    model: 'gpt-5-codex',
    conversationId: 'codex-thread-1',
    prompt: 'follow up',
    workspaceRoot,
    tempRoot
  }, (_exe, args, opts) => {
    resumeArgs = args;
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"resumed":true}' } })
    ].join('\n'));
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  });
  assert.equal(resumeArgs[0], 'exec');
  assert.equal(resumeArgs[1], 'resume');
  assert.equal(resumeArgs.includes('-C'), false);
  assert.ok(resumeArgs.includes('codex-thread-1'));
  assert.equal(resumed.response, '{"resumed":true}');

  assert.throws(() => parseCodexOutput('{"type":"error","message":"boom"}'), /boom/);

  const probed = await probeCodex({ executable: 'codex', workspaceRoot, tempRoot }, (_e, args, opts) => {
    assert.deepEqual(args, ['--version']);
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], 'codex-cli 0.1.0\n');
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  });
  assert.equal(probed.ok, true);
});

test('agy probe verifies configured model availability from agy models output', async t => {
  const { workspaceRoot, tempRoot } = makeTempDirs(t);
  const spawnWithModels = (_e, args, opts) => {
    assert.deepEqual(args, ['models']);
    const child = new EventEmitter();
    child.exitCode = null;
    fs.writeSync(opts.stdio[1], 'gemini-4-neon-high\tGemini Neon (High)\n');
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  };
  const okProbe = await probeAgy({ executable: 'agy', model: 'gemini-4-neon-high', workspaceRoot, tempRoot }, spawnWithModels);
  assert.equal(okProbe.ok, true);
  const missingModel = await probeAgy({ executable: 'agy', model: 'nonexistent-model', workspaceRoot, tempRoot }, spawnWithModels);
  assert.equal(missingModel.ok, false);
  assert.match(missingModel.detail, /not listed/);
});

test('orchestrator CLI dispatches real custom-cli adapter from profile.json end-to-end', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-custom-e2e-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n');
  const wrapperPath = path.join(repo, 'mock-agent.mjs');
  fs.writeFileSync(wrapperPath, [
    "import fs from 'node:fs';",
    "const stdin = fs.readFileSync(0, 'utf8');",
    'const req = JSON.parse(stdin);',
    "const env = JSON.parse(req.prompt.split('Task envelope (data):\\n')[1].split('\\nReturn exactly')[0]);",
    'process.stdout.write(JSON.stringify({',
    "  status: 'SUCCESS',",
    "  conversation_id: req.conversation_id || 'custom-conv-1',",
    '  response: JSON.stringify({',
    '    task_id: env.task_id,',
    '    revision: env.revision,',
    '    attempt_id: env.attempt_id,',
    "    status: 'READY_FOR_REVIEW',",
    "    summary: 'Executed by custom-cli',",
    '    changed_files: [],',
    "    verification: [{ name: 'cli', status: 'PASS', evidence: 'AGENTS.md' }],",
    '    remaining_risks: []',
    '  })',
    '}));'
  ].join('\n'));
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.harness/\n');

  const profile = createDefaultProfile({ id: 'custom-e2e', name: 'Custom CLI E2E', stack: 'node' });
  profile.orchestrator.adapter = 'custom-cli';
  profile.orchestrator.executable = `"${process.execPath}" "${wrapperPath}"`;
  profile.orchestrator.session_binding = { mode: 'none', env_var: 'CODEX_THREAD_ID' };
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.harness', 'config', 'profile.json'), JSON.stringify(profile, null, 2));

  const ctx = createWorkspaceContext({ targetRoot: repo });
  const task = createTask(ctx, {
    protocol_version: '1.0',
    feature_id: 'custom-dispatch',
    task_type: 'RESEARCH',
    requirement: 'Verify real custom-cli dispatch',
    module: 'Core',
    allowed_paths: [],
    acceptance_criteria: ['Executed'],
    output_language: 'en'
  });

  // Missing --context-approval must fail closed for registered adapter
  await assert.rejects(() => dispatchTask(ctx, task.task_id), /Explicit approval reference required/);

  const dispatched = JSON.parse(execFileSync(
    process.execPath,
    [CLI, 'orchestrator', 'dispatch', '--id', task.task_id, '--context-approval', 'user-ok', '--target', repo],
    { encoding: 'utf8' }
  ));
  assert.equal(dispatched.status, 'READY_FOR_REVIEW');
  assert.equal(dispatched.conversation_id, 'custom-conv-1');
  assert.equal(dispatched.result.summary, 'Executed by custom-cli');
});
