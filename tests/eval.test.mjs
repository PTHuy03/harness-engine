import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  aggregateOverallStatus,
  buildExecutedCaseResult,
  createBlockedCaseResult,
  createNotRunCaseResult,
  evaluateAssertion
} from '../src/modules/eval.mjs';

const CLI = path.resolve('bin', 'harness-engine.mjs');
const ENGINE_DATASET = path.resolve('datasets', 'memory-core-v1.json');
const DATASET_SCHEMA = path.resolve('schemas', 'eval-dataset.schema.json');
const RESULT_SCHEMA = path.resolve('schemas', 'eval-result.schema.json');

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));

function setupEvalRepo(t, dataset = readJson(ENGINE_DATASET)) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'he-eval-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.harness', 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'evals', 'datasets'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.harness', 'evals', 'results'), { recursive: true });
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
    memory_policy: { max_retrieved_records_per_task: 5 }
  }, null, 2));
  fs.writeFileSync(path.join(repo, '.harness', 'evals', 'datasets', 'memory-core-v1.json'), JSON.stringify(dataset, null, 2));
  return repo;
}

const runEvalCli = (repo, ...args) => JSON.parse(
  execFileSync(process.execPath, [CLI, 'eval', ...args, '--target', repo], { encoding: 'utf8' })
);

test('eval schemas and bundled dataset match expected contract', () => {
  const datasetSchema = readJson(DATASET_SCHEMA);
  const resultSchema = readJson(RESULT_SCHEMA);
  const dataset = readJson(ENGINE_DATASET);
  assert.equal(datasetSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.ok(dataset.cases.length === 6);
  const caseIds = dataset.cases.map(c => c.case_id);
  assert.equal(new Set(caseIds).size, caseIds.length);
  assert.ok(resultSchema.properties.overall_status.enum.includes('PARTIAL'));
});

test('eval CLI list, run and status execute memory-core-v1 on external --target repo', t => {
  const repo = setupEvalRepo(t);
  const listed = runEvalCli(repo, 'list');
  assert.equal(listed.datasets[0].alias, 'memory-core-v1');

  const result = runEvalCli(repo, 'run', '--dataset', 'memory-core-v1');
  assert.equal(result.overall_status, 'PASS');
  assert.equal(result.summary.passed_cases, 6);
  assert.equal(result.summary.failed_cases, 0);
  assert.equal(result.summary.blocked_cases, 0);
  for (const item of result.case_results) {
    assert.equal(item.status, 'PASS');
    const evidenceFile = path.join(repo, ...item.evidence_references[0].ref.split('/'));
    const evidence = readJson(evidenceFile);
    assert.equal(evidence.exit_code, 0);
    assert.deepEqual(JSON.parse(evidence.stdout), item.actual_outcome);
  }

  const status = runEvalCli(repo, 'status', '--id', result.evaluation_id);
  assert.equal(status.overall_status, 'PASS');
  assert.deepEqual(fs.readdirSync(path.join(repo, '.harness', 'tmp', 'evaluations')), []);
});

test('eval assertions, missing evidence blocking, and unknown operation blocking work cleanly', t => {
  const dataset = readJson(ENGINE_DATASET);
  const firstCase = dataset.cases[0];
  const ev = [{ kind: 'output', ref: '.harness/evals/results/eval-1/case.json', summary: 'ok' }];

  assert.equal(buildExecutedCaseResult(firstCase, { records: [{ id: 'lesson-eligible-lesson' }] }, ev).status, 'PASS');
  assert.equal(buildExecutedCaseResult(firstCase, { records: [] }, ev).status, 'FAIL');
  assert.equal(evaluateAssertion({ records: [] }, firstCase.expected_assertions[0]).status, 'FAIL');
  assert.equal(buildExecutedCaseResult(firstCase, { records: [{ id: 'lesson-eligible-lesson' }] }, []).status, 'BLOCKED');

  assert.equal(createBlockedCaseResult(firstCase, 'EXECUTION_FAILED', 'err').status, 'BLOCKED');
  assert.equal(createNotRunCaseResult(firstCase).status, 'NOT_RUN');
  assert.equal(aggregateOverallStatus([{ status: 'PASS' }, { status: 'BLOCKED' }]), 'PARTIAL');

  const unsafeDataset = structuredClone(dataset);
  unsafeDataset.cases[0].operation = { name: 'shell.execute', arguments: { cmd: 'echo' }, fixtures: [] };
  const repo = setupEvalRepo(t, unsafeDataset);
  const blockedRun = runEvalCli(repo, 'run', '--dataset', 'memory-core-v1');
  assert.equal(blockedRun.case_results[0].status, 'BLOCKED');
  assert.equal(blockedRun.case_results[0].failure_details.code, 'UNSUPPORTED_OPERATION');
});

test('static input cases pass across non-memory categories', t => {
  const categories = ['architecture', 'requirement', 'verification', 'safety', 'recovery'];
  const dataset = {
    schema_version: '1.0',
    dataset_id: 'architecture-static',
    version: '1.0.0',
    title: 'Architecture static',
    description: 'Static checks',
    cases: categories.map(category => ({
      case_id: `${category}-static-case`,
      category,
      description: `Checks ${category}`,
      input: { module: 'Crm', layers: ['Api', 'Application', 'Domain'] },
      expected_assertions: [
        { assertion_id: `${category}-mod`, path: '$.module', operator: 'equals', expected: 'Crm' },
        { assertion_id: `${category}-len`, path: '$.layers', operator: 'length_equals', expected: 3 }
      ],
      evidence_requirements: { minimum_references: 1, required_kinds: ['output'] }
    }))
  };
  const repo = setupEvalRepo(t, dataset);
  const res = runEvalCli(repo, 'run', '--dataset', 'memory-core-v1');
  assert.equal(res.overall_status, 'PASS');
  assert.equal(res.case_results.length, 5);
});
