import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { loadHarnessConfig, loadProfile, resolveLocalHarnessPath, validateWithEngineSchema } from '../core/context.mjs';
import { readJson, createJsonExclusive, safeRemoveDir } from '../core/fs-safe.mjs';
import { checkPaths, checkSpec } from './orchestrator.mjs';

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EVALUATION_ID_PATTERN = /^eval-[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const FIXTURE_PROFILES = new Set(['approved_verified', 'candidate', 'approved_unverified']);
const FIXTURE_STORAGES = new Set(['learning/approved', 'learning/candidates']);
const OPERATORS = new Set([
  'equals', 'not_equals', 'contains', 'not_contains',
  'length_equals', 'length_at_least', 'exists', 'not_exists'
]);

export const EVAL_OPTIONS = {
  help: { values: ['target', 'root'], flags: [] },
  list: { values: ['target', 'root'], flags: [] },
  run: { values: ['dataset', 'target', 'root'], flags: [] },
  status: { values: ['id', 'target', 'root'], flags: [] }
};

function requireOption(options, name) {
  const value = options.get(name);
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing required --${name}`);
  return value.trim();
}

export function validateDataset(ctx, dataset) {
  validateWithEngineSchema(ctx, dataset, 'eval-dataset');
  const caseIds = new Set();
  for (const item of dataset.cases) {
    if (caseIds.has(item.case_id)) throw new Error(`Duplicate evaluation case ID: ${item.case_id}`);
    caseIds.add(item.case_id);
    const assertionIds = new Set();
    for (const assertion of item.expected_assertions) {
      if (!assertion.path.startsWith('$') || !OPERATORS.has(assertion.operator) || assertionIds.has(assertion.assertion_id)) {
        throw new Error(`${item.case_id} contains an invalid or duplicate assertion`);
      }
      assertionIds.add(assertion.assertion_id);
    }
  }
}

function loadDataset(ctx, cfg, alias) {
  if (!ID_PATTERN.test(alias)) throw new Error(`Invalid dataset name: ${alias}`);
  const directory = resolveLocalHarnessPath(ctx, cfg.paths.eval_datasets, 'eval_datasets');
  const filePath = path.join(directory, `${alias}.json`);
  const dataset = readJson(filePath);
  validateDataset(ctx, dataset);
  return { dataset, filePath, alias };
}

function allocateEvaluationPaths(ctx, cfg) {
  const resultsDirectory = resolveLocalHarnessPath(ctx, cfg.paths.eval_results, 'eval_results');
  fs.mkdirSync(resultsDirectory, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = `eval-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const resultPath = path.join(resultsDirectory, `${id}.json`);
    const evidenceDirectory = path.join(resultsDirectory, id);
    if (!fs.existsSync(resultPath) && !fs.existsSync(evidenceDirectory)) {
      fs.mkdirSync(evidenceDirectory, { recursive: false });
      return { id, resultPath, evidenceDirectory };
    }
  }
  throw new Error('Could not allocate a unique evaluation ID');
}

function makeFixtureRecord(fixture) {
  const isCandidate = fixture.record_profile === 'candidate';
  const evidenceVerified = fixture.record_profile !== 'approved_unverified';
  const timestamp = new Date().toISOString();
  return {
    schema_version: '1.0',
    lesson_id: `lesson-${fixture.fixture_id}`,
    title: `Evaluation fixture ${fixture.fixture_id}`,
    status: isCandidate ? 'candidate' : 'approved',
    category: 'testing',
    scope: {
      modules: fixture.scope_modules,
      related_paths: [],
      trigger_terms: fixture.trigger_terms
    },
    observation: {
      problem: 'Synthetic isolated evaluation fixture.',
      recommendation: 'Synthetic fixture record.',
      limitations: 'Exists only inside this evaluation temporary root.'
    },
    evidence: fixture.evidence_refs.map(ref => ({
      kind: 'test',
      ref,
      summary: 'Synthetic evidence reference supplied by the evaluation dataset.',
      verification_status: evidenceVerified ? 'verified' : 'unverified'
    })),
    verification: fixture.record_profile === 'approved_verified' ? 'verified' : 'unverified',
    created_at: timestamp,
    approval: {
      decision: isCandidate ? 'pending' : 'approved',
      reviewer: isCandidate ? null : 'evaluation-fixture',
      reviewed_at: isCandidate ? null : timestamp
    }
  };
}

function seedFixture(fixtureRoot, fixture) {
  if (
    !fixture ||
    !ID_PATTERN.test(fixture.fixture_id || '') ||
    !FIXTURE_STORAGES.has(fixture.storage) ||
    !FIXTURE_PROFILES.has(fixture.record_profile) ||
    !Array.isArray(fixture.scope_modules) ||
    !Array.isArray(fixture.trigger_terms) ||
    !Array.isArray(fixture.evidence_refs)
  ) {
    throw new Error('Unsupported or malformed memory fixture');
  }
  const filePath = path.join(fixtureRoot, '.harness', ...fixture.storage.split('/'), `${fixture.fixture_id}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  for (const reference of fixture.evidence_refs) {
    const canonical = String(reference).replaceAll('\\', '/');
    if (
      !canonical ||
      canonical.startsWith('/') ||
      /^[A-Za-z]:/.test(canonical) ||
      canonical.split('/').some(part => !part || part === '.' || part === '..')
    ) {
      throw new Error('Fixture evidence reference must be repository-relative');
    }
    const evidencePath = path.resolve(fixtureRoot, ...canonical.split('/'));
    if (!evidencePath.startsWith(`${path.resolve(fixtureRoot)}${path.sep}`)) {
      throw new Error('Fixture evidence path escapes its temporary root');
    }
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    if (!fs.existsSync(evidencePath)) {
      fs.writeFileSync(evidencePath, `Synthetic evaluation evidence for ${fixture.fixture_id}\n`, { flag: 'wx' });
    }
  }
  createJsonExclusive(filePath, makeFixtureRecord(fixture));
}

function createFixtureRoot(ctx, cfg, dataset, id) {
  const evalTmpDir = path.join(ctx.tempRoot, 'evaluations');
  fs.mkdirSync(evalTmpDir, { recursive: true });
  const fixtureRoot = fs.mkdtempSync(path.join(evalTmpDir, `${id}-fixtures-`));
  try {
    const isolatedPaths = {
      lessons_approved: '.harness/learning/approved',
      semantic_memory: '.harness/memory/semantic',
      procedural_memory: '.harness/memory/procedural'
    };
    const fixtureConfig = {
      schema_version: '1.0',
      storage_mode: 'local_only',
      paths: isolatedPaths,
      memory_policy: { max_retrieved_records_per_task: cfg.memory_policy?.max_retrieved_records_per_task ?? 5 }
    };
    createJsonExclusive(path.join(fixtureRoot, '.harness', 'config', 'harness.json'), fixtureConfig);
    for (const rel of Object.values(isolatedPaths)) fs.mkdirSync(path.join(fixtureRoot, rel), { recursive: true });

    const fixtureErrors = new Map();
    const fixtureOwners = new Map();
    for (const evaluationCase of dataset.cases) {
      for (const fixture of evaluationCase.operation?.fixtures ?? []) {
        try {
          if (fixtureOwners.has(fixture.fixture_id)) throw new Error(`Duplicate fixture ID: ${fixture.fixture_id}`);
          seedFixture(fixtureRoot, fixture);
          fixtureOwners.set(fixture.fixture_id, evaluationCase.case_id);
        } catch (error) {
          fixtureErrors.set(evaluationCase.case_id, error.message);
          const owner = fixtureOwners.get(fixture.fixture_id);
          if (owner) fixtureErrors.set(owner, error.message);
        }
      }
    }
    return { fixtureRoot, fixtureErrors };
  } catch (error) {
    safeRemoveDir(fixtureRoot);
    throw error;
  }
}

function findPathValue(rootValue, expression) {
  if (expression === '$') return { found: true, value: rootValue };
  if (!expression.startsWith('$')) return { found: false, value: undefined };
  const tokens = expression.slice(1).match(/(?:\.[A-Za-z0-9_]+|\[(?:\d+|\*)\])/g);
  if (!tokens || tokens.join('') !== expression.slice(1)) return { found: false, value: undefined };
  let values = [{ found: true, value: rootValue }];
  for (const token of tokens) {
    const next = [];
    for (const current of values) {
      if (!current.found) continue;
      if (current.emptyWildcard) {
        next.push(current);
        continue;
      }
      if (token.startsWith('.')) {
        const key = token.slice(1);
        if (current.value !== null && typeof current.value === 'object' && Object.hasOwn(current.value, key)) {
          next.push({ found: true, value: current.value[key] });
        }
      } else if (Array.isArray(current.value)) {
        const indexToken = token.slice(1, -1);
        if (indexToken === '*') {
          if (current.value.length === 0) next.push({ found: true, value: [], emptyWildcard: true });
          else for (const value of current.value) next.push({ found: true, value });
        } else {
          const index = Number(indexToken);
          if (index < current.value.length) next.push({ found: true, value: current.value[index] });
        }
      }
    }
    values = next;
  }
  if (values.length === 0) return { found: false, value: undefined };
  if (values.length === 1) return values[0];
  return { found: true, value: values.map(item => item.value) };
}

function compareAssertion(value, operator, expected, found) {
  if (operator === 'exists') return found;
  if (operator === 'not_exists') return !found;
  if (!found) return false;
  switch (operator) {
    case 'equals': return isDeepStrictEqual(value, expected);
    case 'not_equals': return !isDeepStrictEqual(value, expected);
    case 'contains':
      return Array.isArray(value)
        ? value.some(item => isDeepStrictEqual(item, expected))
        : typeof value === 'string' && typeof expected === 'string' && value.includes(expected);
    case 'not_contains':
      return Array.isArray(value)
        ? !value.some(item => isDeepStrictEqual(item, expected))
        : typeof value === 'string' && typeof expected === 'string' && !value.includes(expected);
    case 'length_equals': return (Array.isArray(value) || typeof value === 'string') && value.length === expected;
    case 'length_at_least': return (Array.isArray(value) || typeof value === 'string') && value.length >= expected;
    default: return false;
  }
}

export function evaluateAssertion(actualOutcome, assertion) {
  const resolved = findPathValue(actualOutcome, assertion.path);
  const passed = compareAssertion(resolved.value, assertion.operator, assertion.expected, resolved.found);
  return {
    assertion_id: assertion.assertion_id,
    status: passed ? 'PASS' : 'FAIL',
    expected: { operator: assertion.operator, value: assertion.expected },
    actual: resolved.found ? resolved.value : { exists: false },
    evidence_references: []
  };
}

export function createNotRunCaseResult(evaluationCase) {
  return {
    case_id: evaluationCase.case_id,
    status: 'NOT_RUN',
    actual_outcome: { execution: 'not_started' },
    assertion_results: (evaluationCase.expected_assertions ?? []).map(assertion => ({
      assertion_id: assertion.assertion_id,
      status: 'NOT_RUN',
      expected: { operator: assertion.operator, value: assertion.expected },
      actual: { execution: 'not_started' },
      evidence_references: []
    })),
    evidence_references: []
  };
}

export function createBlockedCaseResult(evaluationCase, code, message, actualOutcome = { execution: 'unavailable' }, evidenceReferences = []) {
  return {
    case_id: evaluationCase.case_id,
    status: 'BLOCKED',
    actual_outcome: actualOutcome,
    assertion_results: (evaluationCase.expected_assertions ?? []).map(assertion => ({
      assertion_id: assertion.assertion_id,
      status: 'BLOCKED',
      expected: { operator: assertion.operator, value: assertion.expected },
      actual: { execution: 'unavailable' },
      evidence_references: [...evidenceReferences]
    })),
    evidence_references: [...evidenceReferences],
    failure_details: { code, message }
  };
}

export function buildExecutedCaseResult(evaluationCase, actualOutcome, evidenceReferences) {
  const assertionResults = evaluationCase.expected_assertions.map(assertion => {
    const result = evaluateAssertion(actualOutcome, assertion);
    result.evidence_references = [...evidenceReferences];
    return result;
  });
  const failedAssertions = assertionResults.filter(assertion => assertion.status === 'FAIL');
  const caseResult = {
    case_id: evaluationCase.case_id,
    status: 'PASS',
    actual_outcome: actualOutcome,
    assertion_results: assertionResults,
    evidence_references: [...evidenceReferences]
  };
  if (failedAssertions.length > 0) {
    caseResult.status = 'FAIL';
    caseResult.failure_details = {
      code: 'ASSERTION_FAILED',
      message: `${failedAssertions.length} expected assertion(s) failed`,
      details: failedAssertions.map(assertion => assertion.assertion_id)
    };
    return caseResult;
  }
  const requirements = evaluationCase.evidence_requirements;
  const kinds = new Set(evidenceReferences.map(reference => reference.kind));
  const missingKinds = requirements.required_kinds.filter(kind => !kinds.has(kind));
  if (evidenceReferences.length < Math.max(1, requirements.minimum_references) || missingKinds.length > 0) {
    caseResult.status = 'BLOCKED';
    caseResult.failure_details = {
      code: 'MISSING_EVIDENCE',
      message: 'Required evidence was not available for this case',
      details: { minimum_references: requirements.minimum_references, missing_kinds: missingKinds }
    };
  }
  return caseResult;
}

export function aggregateOverallStatus(caseResults) {
  if (caseResults.length > 0 && caseResults.every(result => result.status === 'PASS')) return 'PASS';
  if (caseResults.some(result => result.status === 'FAIL')) return 'FAIL';
  if (caseResults.length > 0 && caseResults.every(result => result.status === 'NOT_RUN')) return 'NOT_RUN';
  if (caseResults.length > 0 && caseResults.every(result => result.status === 'BLOCKED')) return 'BLOCKED';
  return 'PARTIAL';
}

function validateMemoryRetrieveArgs(operation) {
  const argumentNames = Object.keys(operation.arguments);
  if (
    argumentNames.some(name => !['task', 'module'].includes(name)) ||
    typeof operation.arguments.task !== 'string' ||
    !operation.arguments.task.trim() ||
    (Object.hasOwn(operation.arguments, 'module') &&
      (typeof operation.arguments.module !== 'string' || !operation.arguments.module.trim()))
  ) {
    return 'memory-cli.retrieve requires a non-empty task and an optional string module';
  }
  if (!Array.isArray(operation.fixtures)) return 'memory-cli.retrieve requires a fixtures array';
  return null;
}

function validateProfileArgs(operation) {
  const argumentNames = Object.keys(operation.arguments);
  if (argumentNames.some(name => name !== 'profile')) {
    return 'profile.validate accepts only an optional profile object';
  }
  if (
    Object.hasOwn(operation.arguments, 'profile') &&
    (!operation.arguments.profile || typeof operation.arguments.profile !== 'object' || Array.isArray(operation.arguments.profile))
  ) {
    return 'profile.validate profile argument must be an object';
  }
  return null;
}

function validateScopeCheckArgs(operation) {
  const argumentNames = Object.keys(operation.arguments);
  if (
    argumentNames.some(name => !['spec', 'profile'].includes(name)) ||
    !operation.arguments.spec ||
    typeof operation.arguments.spec !== 'object' ||
    Array.isArray(operation.arguments.spec)
  ) {
    return 'orchestrator.check-scope requires a spec object and an optional profile object';
  }
  if (
    Object.hasOwn(operation.arguments, 'profile') &&
    (!operation.arguments.profile || typeof operation.arguments.profile !== 'object' || Array.isArray(operation.arguments.profile))
  ) {
    return 'orchestrator.check-scope profile argument must be an object';
  }
  return null;
}

function saveOperationJsonOutcome(ctx, evidenceDirectory, evaluationCase, outcome) {
  const filePath = path.join(evidenceDirectory, `${evaluationCase.case_id}.json`);
  createJsonExclusive(filePath, {
    exit_code: 0,
    signal: null,
    stdout: JSON.stringify(outcome),
    stderr: ''
  });
  return {
    actualOutcome: outcome,
    evidenceReferences: [{
      kind: 'output',
      ref: path.relative(ctx.workspaceRoot, filePath).replaceAll('\\', '/'),
      summary: `Captured ${evaluationCase.operation.name} output for ${evaluationCase.case_id}`
    }]
  };
}

function runMemoryRetrieveCase(ctx, fixtureRoot, evidenceDirectory, evaluationCase) {
  let execution;
  try {
    execution = runMemoryRetrieve(ctx, fixtureRoot, evaluationCase.operation);
  } catch (error) {
    return createBlockedCaseResult(evaluationCase, 'EXECUTION_FAILED', error.message);
  }
  let evidenceReferences;
  try {
    evidenceReferences = saveOutputEvidence(ctx, evidenceDirectory, evaluationCase, execution);
  } catch (error) {
    return createBlockedCaseResult(evaluationCase, 'EVIDENCE_WRITE_FAILED', error.message);
  }
  const result = execution.parsedOutput;
  const exitCode = execution.processResult?.status;
  const diagnostics = execution.processResult?.error?.message || execution.stderr.trim();
  if (execution.processResult?.error || execution.processResult?.signal || exitCode !== 0 || execution.parseError || diagnostics) {
    const message = execution.parseError || diagnostics || `Memory CLI exited with code ${exitCode}`;
    return createBlockedCaseResult(
      evaluationCase,
      'EXECUTION_UNRELIABLE',
      message,
      result ?? { exit_code: exitCode, signal: execution.processResult?.signal ?? null, stderr: execution.stderr || null },
      evidenceReferences
    );
  }
  return buildExecutedCaseResult(evaluationCase, result, evidenceReferences);
}

function runProfileValidateCase(ctx, _fixtureRoot, evidenceDirectory, evaluationCase) {
  let outcome;
  try {
    if (Object.hasOwn(evaluationCase.operation.arguments, 'profile')) {
      validateWithEngineSchema(ctx, evaluationCase.operation.arguments.profile, 'profile');
      const p = evaluationCase.operation.arguments.profile;
      outcome = {
        valid: true,
        source_format: 'v2',
        project_id: p.project.id,
        stack: p.project.stack,
        rules_file: p.governance.rules_file,
        modules: p.project.modules
      };
    } else {
      const loaded = loadProfile(ctx);
      outcome = {
        valid: true,
        source_format: loaded.source_format,
        project_id: loaded.project.id,
        stack: loaded.project.stack,
        rules_file: loaded.governance.rules_file,
        modules: loaded.project.modules
      };
    }
  } catch (error) {
    outcome = { valid: false, error: error.message };
  }
  let saved;
  try {
    saved = saveOperationJsonOutcome(ctx, evidenceDirectory, evaluationCase, outcome);
  } catch (error) {
    return createBlockedCaseResult(evaluationCase, 'EVIDENCE_WRITE_FAILED', error.message);
  }
  return buildExecutedCaseResult(evaluationCase, saved.actualOutcome, saved.evidenceReferences);
}

function runScopeCheckCase(ctx, _fixtureRoot, evidenceDirectory, evaluationCase) {
  const args = evaluationCase.operation.arguments;
  let outcome;
  try {
    let profile;
    if (Object.hasOwn(args, 'profile')) {
      validateWithEngineSchema(ctx, args.profile, 'profile');
      profile = args.profile;
    } else {
      profile = loadProfile(ctx);
    }
    checkSpec(ctx, args.spec, profile);
    checkPaths(ctx, args.spec, profile);
    outcome = {
      allowed: true,
      task_type: args.spec.task_type,
      module: args.spec.module,
      allowed_paths: args.spec.allowed_paths
    };
  } catch (error) {
    outcome = {
      allowed: false,
      error: error.message,
      task_type: args.spec?.task_type ?? null,
      module: args.spec?.module ?? null,
      allowed_paths: args.spec?.allowed_paths ?? []
    };
  }
  let saved;
  try {
    saved = saveOperationJsonOutcome(ctx, evidenceDirectory, evaluationCase, outcome);
  } catch (error) {
    return createBlockedCaseResult(evaluationCase, 'EVIDENCE_WRITE_FAILED', error.message);
  }
  return buildExecutedCaseResult(evaluationCase, saved.actualOutcome, saved.evidenceReferences);
}

export const OPERATION_HANDLERS = new Map([
  ['memory-cli.retrieve', { validate: validateMemoryRetrieveArgs, run: runMemoryRetrieveCase }],
  ['profile.validate', { validate: validateProfileArgs, run: runProfileValidateCase }],
  ['orchestrator.check-scope', { validate: validateScopeCheckArgs, run: runScopeCheckCase }]
]);

function validateOperation(evaluationCase) {
  if (Object.hasOwn(evaluationCase, 'input')) return null;
  const operation = evaluationCase.operation;
  const handler = operation && OPERATION_HANDLERS.get(operation.name);
  if (!handler) {
    return `Unsupported operation; supported operations: ${[...OPERATION_HANDLERS.keys()].join(', ')}`;
  }
  if (!operation.arguments || typeof operation.arguments !== 'object' || Array.isArray(operation.arguments)) {
    return 'Operation arguments must be an object';
  }
  return handler.validate(operation);
}

function runMemoryRetrieve(ctx, fixtureRoot, operation) {
  const cliPath = path.join(ctx.engineRoot, 'bin', 'harness-engine.mjs');
  const outputDirectory = path.join(fixtureRoot, 'stdio');
  fs.mkdirSync(outputDirectory, { recursive: true });
  const stdoutPath = path.join(outputDirectory, `${crypto.randomBytes(6).toString('hex')}.stdout`);
  const stderrPath = path.join(outputDirectory, `${crypto.randomBytes(6).toString('hex')}.stderr`);
  let stdoutFd;
  let stderrFd;
  let processResult;
  try {
    stdoutFd = fs.openSync(stdoutPath, 'wx');
    stderrFd = fs.openSync(stderrPath, 'wx');
    const cliArgs = [cliPath, 'memory', 'retrieve', '--task', operation.arguments.task];
    if (Object.hasOwn(operation.arguments, 'module')) cliArgs.push('--module', operation.arguments.module);
    cliArgs.push('--target', fixtureRoot);
    processResult = spawnSync(process.execPath, cliArgs, {
      cwd: fixtureRoot,
      stdio: ['ignore', stdoutFd, stderrFd],
      windowsHide: true,
      timeout: 15000
    });
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
  }
  const stdout = fs.readFileSync(stdoutPath, 'utf8');
  const stderr = fs.readFileSync(stderrPath, 'utf8');
  fs.rmSync(stdoutPath, { force: true });
  fs.rmSync(stderrPath, { force: true });
  let parsedOutput;
  let parseError;
  try {
    if (stdout.trim()) parsedOutput = JSON.parse(stdout);
    else parseError = 'Memory CLI produced no JSON output';
  } catch (error) {
    parseError = `Memory CLI output was not valid JSON: ${error.message}`;
  }
  return { processResult, stdout, stderr, parsedOutput, parseError };
}

function saveOutputEvidence(ctx, evidenceDirectory, evaluationCase, execution) {
  if (!execution.stdout && !execution.stderr) return [];
  const filePath = path.join(evidenceDirectory, `${evaluationCase.case_id}.json`);
  createJsonExclusive(filePath, {
    exit_code: execution.processResult?.status ?? null,
    signal: execution.processResult?.signal ?? null,
    stdout: execution.stdout,
    stderr: execution.stderr
  });
  return [{
    kind: 'output',
    ref: path.relative(ctx.workspaceRoot, filePath).replaceAll('\\', '/'),
    summary: `Captured Memory CLI output for ${evaluationCase.case_id}`
  }];
}

function runInputCase(ctx, evidenceDirectory, evaluationCase) {
  const filePath = path.join(evidenceDirectory, `${evaluationCase.case_id}.json`);
  const actualOutcome = evaluationCase.input;
  createJsonExclusive(filePath, { execution: 'static_input', actual_outcome: actualOutcome });
  return {
    actualOutcome,
    evidenceReferences: [{
      kind: 'output',
      ref: path.relative(ctx.workspaceRoot, filePath).replaceAll('\\', '/'),
      summary: `Captured static input for ${evaluationCase.case_id}`
    }]
  };
}

function executeCase(ctx, fixtureRoot, fixtureErrors, evidenceDirectory, evaluationCase) {
  const fixtureError = fixtureErrors.get(evaluationCase.case_id);
  if (fixtureError) return createBlockedCaseResult(evaluationCase, 'FIXTURE_SETUP_FAILED', fixtureError);
  const operationError = validateOperation(evaluationCase);
  if (operationError) return createBlockedCaseResult(evaluationCase, 'UNSUPPORTED_OPERATION', operationError);

  if (Object.hasOwn(evaluationCase, 'input')) {
    try {
      const executed = runInputCase(ctx, evidenceDirectory, evaluationCase);
      return buildExecutedCaseResult(evaluationCase, executed.actualOutcome, executed.evidenceReferences);
    } catch (error) {
      return createBlockedCaseResult(evaluationCase, 'EVIDENCE_WRITE_FAILED', error.message);
    }
  }

  const handler = OPERATION_HANDLERS.get(evaluationCase.operation.name);
  return handler.run(ctx, fixtureRoot, evidenceDirectory, evaluationCase);
}

export function runEvaluation(ctx, cfg, alias) {
  const { dataset } = loadDataset(ctx, cfg, alias);
  const startedAt = new Date().toISOString();
  const paths = allocateEvaluationPaths(ctx, cfg);
  let fixtureRoot;
  let fixtureErrors = new Map();
  let caseResults = dataset.cases.map(createNotRunCaseResult);
  let cleanupError;
  try {
    try {
      const fixtureSetup = createFixtureRoot(ctx, cfg, dataset, paths.id);
      fixtureRoot = fixtureSetup.fixtureRoot;
      fixtureErrors = fixtureSetup.fixtureErrors;
    } catch (error) {
      caseResults = dataset.cases.map(item => createBlockedCaseResult(item, 'FIXTURE_ROOT_FAILED', error.message));
    }
    for (let index = 0; index < dataset.cases.length; index += 1) {
      if (!fixtureRoot) break;
      try {
        caseResults[index] = executeCase(ctx, fixtureRoot, fixtureErrors, paths.evidenceDirectory, dataset.cases[index]);
      } catch (error) {
        caseResults[index] = createBlockedCaseResult(dataset.cases[index], 'RUNNER_ERROR', error.message);
      }
    }
  } finally {
    if (fixtureRoot && fs.existsSync(fixtureRoot)) {
      try {
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
      } catch (error) {
        cleanupError = error;
      }
    }
  }
  if (cleanupError) {
    caseResults = caseResults.map(result => {
      if (result.status !== 'PASS') return result;
      return {
        ...result,
        status: 'BLOCKED',
        failure_details: {
          code: 'FIXTURE_CLEANUP_FAILED',
          message: `Temporary fixture cleanup failed: ${cleanupError.message}`
        }
      };
    });
  }
  const result = {
    schema_version: '1.0',
    evaluation_id: paths.id,
    dataset_id: dataset.dataset_id,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    overall_status: aggregateOverallStatus(caseResults),
    case_results: caseResults,
    summary: {
      total_cases: caseResults.length,
      passed_cases: caseResults.filter(r => r.status === 'PASS').length,
      failed_cases: caseResults.filter(r => r.status === 'FAIL').length,
      blocked_cases: caseResults.filter(r => r.status === 'BLOCKED').length,
      not_run_cases: caseResults.filter(r => r.status === 'NOT_RUN').length,
      notes: `Dataset file: ${alias}.json; supported operations: ${[...OPERATION_HANDLERS.keys()].join(', ')}; static input cases are evaluated without executing commands.`
    }
  };
  validateWithEngineSchema(ctx, result, 'eval-result');
  try {
    createJsonExclusive(paths.resultPath, result);
    return result;
  } catch (error) {
    safeRemoveDir(paths.evidenceDirectory);
    throw error;
  }
}

export function listDatasets(ctx, cfg) {
  const directory = resolveLocalHarnessPath(ctx, cfg.paths.eval_datasets, 'eval_datasets');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort().flatMap(name => {
    try {
      const dataset = readJson(path.join(directory, name));
      return [{
        alias: name.slice(0, -5),
        dataset_id: dataset.dataset_id,
        version: dataset.version,
        title: dataset.title,
        cases: dataset.cases?.length ?? 0
      }];
    } catch (error) {
      process.stderr.write(`Skipping malformed evaluation dataset ${name}: ${error.message}\n`);
      return [];
    }
  });
}

export function getEvaluationStatus(ctx, cfg, id) {
  if (!EVALUATION_ID_PATTERN.test(id)) throw new Error(`Invalid evaluation ID: ${id}`);
  const directory = resolveLocalHarnessPath(ctx, cfg.paths.eval_results, 'eval_results');
  const resultPath = path.join(directory, `${id}.json`);
  if (!fs.existsSync(resultPath) || !fs.statSync(resultPath).isFile()) throw new Error(`Unknown evaluation: ${id}`);
  const result = readJson(resultPath);
  return {
    evaluation_id: result.evaluation_id,
    dataset_id: result.dataset_id,
    started_at: result.started_at,
    finished_at: result.finished_at,
    overall_status: result.overall_status,
    summary: result.summary,
    result_path: path.relative(ctx.workspaceRoot, resultPath).replaceAll('\\', '/')
  };
}

export function executeEvalCommand(command, options, ctx) {
  const cfg = loadHarnessConfig(ctx);
  switch (command) {
    case 'list': return { datasets: listDatasets(ctx, cfg) };
    case 'run': return runEvaluation(ctx, cfg, requireOption(options, 'dataset'));
    case 'status': return getEvaluationStatus(ctx, cfg, requireOption(options, 'id'));
    default: throw new Error(`Unknown eval command: ${command}`);
  }
}
