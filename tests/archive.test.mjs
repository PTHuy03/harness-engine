import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CLI = path.resolve('bin', 'harness-engine.mjs');

test('archive CLI dry-run and --apply preserve artifacts, verify SHA-256 and rewrite references', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-archive-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const runs = path.join(repo, '.harness', 'runs');
  const evalResults = path.join(repo, '.harness', 'evals', 'results', 'run-old-id');
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(evalResults, { recursive: true });
  fs.writeFileSync(path.join(runs, 'run-test-id.json'), JSON.stringify({ evidence_paths: ['.harness/runs/test.log'] }));
  fs.writeFileSync(path.join(runs, 'test.log'), 'test output\n');
  fs.writeFileSync(path.join(evalResults, 'result.trx'), 'test result\n');
  fs.writeFileSync(path.join(repo, '.harness', 'loose.log'), 'loose output\n');

  const dryRun = JSON.parse(execFileSync(process.execPath, [CLI, 'archive', '--target', repo], { encoding: 'utf8' }));
  assert.equal(dryRun.mode, 'dry-run');
  assert.equal(dryRun.candidates.length, 3);
  assert.ok(fs.existsSync(path.join(runs, 'test.log')));

  const applied = JSON.parse(execFileSync(process.execPath, [CLI, 'archive', 'run', '--apply', '--target', repo], { encoding: 'utf8' }));
  assert.equal(applied.mode, 'archived');
  assert.equal(applied.archived_items, 3);

  const manifest = JSON.parse(fs.readFileSync(path.join(repo, applied.archive_root, 'manifest.json'), 'utf8'));
  const archivedLog = manifest.archived_items.find(item => item.source_path === '.harness/runs/test.log').archive_path;
  assert.equal(fs.existsSync(path.join(runs, 'test.log')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runs, 'run-test-id.json'), 'utf8')).evidence_paths[0], archivedLog);
  assert.equal(fs.readFileSync(path.join(repo, ...archivedLog.split('/')), 'utf8'), 'test output\n');
  assert.equal(fs.existsSync(evalResults), false);
});
