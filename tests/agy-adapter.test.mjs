import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { invokeAgy, parseStreamOutput } from '../src/adapters/agy.mjs';
import { sanitizeDiagnostic } from '../src/core/secret-guard.mjs';

test('AGY stream-json selects terminal result and fallback init conversation_id', () => {
  const output = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-1' }),
    JSON.stringify({ event: 'step_update', step_update: { state: 'DONE' } }),
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"ok":true}' } })
  ].join('\n');
  assert.deepEqual(parseStreamOutput(output), {
    status: 'SUCCESS',
    response: '{"ok":true}',
    conversation_id: 'conv-1'
  });
});

test('AGY stream-json fails closed without terminal result', () => {
  assert.throws(() => parseStreamOutput('{"event":"init","conversation_id":"conv-1"}\n'), /did not contain a result/);
});

test('AGY sets cwd to workspaceRoot, keeps temp stdio isolated, and redacts diagnostics', async t => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'he-agy-ws-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'he-agy-tmp-'));
  t.after(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const prompt = 'large prompt payload';
  let observedCwd;
  let inputMessage;
  const fakeSpawn = (executable, args, options) => {
    observedCwd = options.cwd;
    assert.equal(executable, 'agy-test');
    assert.ok(args.includes('--input-format'));
    assert.equal(args.includes(prompt), false);
    inputMessage = JSON.parse(fs.readFileSync(options.stdio[0], 'utf8'));
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 1; };
    fs.writeSync(options.stdio[1], [
      JSON.stringify({ event: 'init', conversation_id: 'conv-2' }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"valid":true}', conversation_id: 'conv-2' } })
    ].join('\n'));
    setImmediate(() => { child.exitCode = 0; child.emit('close', 0); });
    return child;
  };
  const result = await invokeAgy({
    executable: 'agy-test',
    prompt,
    timeoutSeconds: 2,
    workspaceRoot,
    tempRoot
  }, fakeSpawn);
  assert.equal(observedCwd, workspaceRoot);
  assert.deepEqual(inputMessage, { event: 'user', message: { content: prompt } });
  assert.equal(result.response, '{"valid":true}');
  assert.equal(fs.readdirSync(tempRoot).length, 0);
  assert.match(sanitizeDiagnostic('access_token=mysecret'), /\[REDACTED\]/);
});
