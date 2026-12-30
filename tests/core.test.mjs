import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createWorkspaceContext, DEFAULT_ENGINE_ROOT, resolveLocalHarnessPath } from '../src/core/context.mjs';
import { validateJsonSchema } from '../src/core/json-schema.mjs';
import { acquireDirLock, recoverDirLock } from '../src/core/fs-safe.mjs';
import { resolveEvidenceFile, sanitizeDiagnostic } from '../src/core/secret-guard.mjs';

test('workspace context separates engineRoot from external targetRoot', t => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'he-ctx-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const ctx = createWorkspaceContext({ targetRoot: target });
  assert.equal(ctx.engineRoot, DEFAULT_ENGINE_ROOT);
  assert.equal(ctx.workspaceRoot, path.resolve(target));
  assert.equal(ctx.schemasDir, path.join(DEFAULT_ENGINE_ROOT, 'schemas'));
  assert.equal(ctx.harnessDir, path.join(path.resolve(target), '.harness'));
  assert.throws(() => resolveLocalHarnessPath(ctx, '../outside', 'bad'), /Invalid local Harness path/);
});

test('schema validator applies local refs, oneOf, allOf, formats and numeric bounds', () => {
  const schema = {
    type: 'object',
    required: ['kind', 'score', 'created_at'],
    properties: {
      kind: { oneOf: [{ const: 'lesson' }, { const: 'knowledge' }] },
      score: { type: 'number', minimum: 0, maximum: 1 },
      created_at: { type: 'string', format: 'date-time' },
      evidence: { $ref: '#/$defs/evidence' }
    },
    allOf: [{ properties: { kind: { not: { const: 'unknown' } } } }],
    $defs: {
      evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }
    }
  };
  const valid = { kind: 'lesson', score: 1, created_at: '2026-12-30T04:00:00Z', evidence: ['test.log'] };
  assert.equal(validateJsonSchema(valid, schema), valid);
  assert.throws(() => validateJsonSchema({ ...valid, score: 1.1 }, schema), /above maximum/);
  assert.throws(() => validateJsonSchema({ ...valid, kind: 'unknown' }, schema), /must match exactly one/);
});

test('stale lock recovery requires confirmation and refuses live PID', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'he-lock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const lockDir = path.join(base, '.lock');
  const archiveDir = path.join(base, 'archive', 'locks');

  const release = acquireDirLock(lockDir);
  assert.throws(() => recoverDirLock(lockDir, archiveDir, base, true), /PID state is alive/);
  release();
  assert.equal(fs.existsSync(lockDir), false);

  fs.mkdirSync(lockDir);
  const stopped = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', windowsHide: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: stopped.pid, started_at: new Date().toISOString() }));
  assert.throws(() => recoverDirLock(lockDir, archiveDir, base, false), /requires --confirmed-stopped/);
  const recovered = recoverDirLock(lockDir, archiveDir, base, true);
  assert.equal(recovered.recovered, true);
  assert.equal(fs.existsSync(lockDir), false);
});

test('secret guard blocks sensitive files and redacts diagnostics', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'he-sec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# ok\n');
  assert.throws(() => resolveEvidenceFile(root, '.env'), /sensitive file/);
  assert.equal(resolveEvidenceFile(root, 'README.md'), 'README.md');
  assert.doesNotMatch(sanitizeDiagnostic('api_key=secret123 Bearer tok_abc'), /secret123|tok_abc/);
});
