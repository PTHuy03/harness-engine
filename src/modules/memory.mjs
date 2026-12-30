import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createWorkspaceContext,
  loadHarnessConfig,
  loadProfile,
  resolveLocalHarnessPath,
  validateWithEngineSchema
} from '../core/context.mjs';
import { readJson, createJsonExclusive, atomicUpdateJson } from '../core/fs-safe.mjs';
import { captureMemoryBaseline, changedSinceMemoryBaseline, ensureSameGitState } from '../core/git-baseline.mjs';
import { assertNoObviousSecrets, resolveEvidenceFile, safeEvidenceRef } from '../core/secret-guard.mjs';

const now = () => new Date().toISOString();
const makeId = prefix => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;

function onlyId(prefix, value) {
  if (!new RegExp(`^${prefix}-[a-zA-Z0-9][a-zA-Z0-9_-]*$`).test(value)) {
    throw new Error(`Invalid ${prefix} id`);
  }
  return value;
}

function requireOneOf(name, value, choices) {
  if (!choices.includes(value)) throw new Error(`Invalid ${name}: ${value}; expected ${choices.join(', ')}`);
  return value;
}

function opt(options, key, fallback) {
  return options.has(key) ? options.get(key) : fallback;
}

function need(options, key) {
  const value = opt(options, key, '');
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing required --${key}`);
  return value.trim();
}

function runFilePath(ctx, cfg, rid) {
  return path.join(resolveLocalHarnessPath(ctx, cfg.paths.runs, 'runs'), `${onlyId('run', rid)}.json`);
}

function checkpointFilePath(ctx, cfg, rid) {
  return path.join(resolveLocalHarnessPath(ctx, cfg.paths.checkpoints, 'checkpoints'), `checkpoint-${onlyId('run', rid)}.json`);
}

function assertEvidencePaths(ctx, records) {
  for (const record of records) {
    for (const ref of record.evidence_paths || []) resolveEvidenceFile(ctx.workspaceRoot, ref);
  }
}

export const MEMORY_OPTIONS = {
  help: ['target', 'root'],
  status: ['target', 'root'],
  retrieve: ['task', 'module', 'target', 'root'],
  'run-start': ['title', 'source', 'scope', 'target', 'root'],
  'run-checkpoint': ['id', 'phase', 'next', 'completed', 'pending', 'status', 'target', 'root'],
  'run-failure': ['id', 'description', 'classification', 'attempts', 'disposition', 'evidence', 'target', 'root'],
  'run-check': ['id', 'name', 'status', 'summary', 'evidence', 'target', 'root'],
  'run-review': ['id', 'decision', 'summary', 'target', 'root'],
  'run-finish': ['id', 'status', 'summary', 'target', 'root'],
  'run-reconcile': ['id', 'before', 'reason', 'target', 'root'],
  'lesson-propose': [
    'title', 'category', 'problem', 'recommendation', 'limitations',
    'evidence-ref', 'evidence-summary', 'verification', 'module',
    'related-path', 'trigger', 'evidence-kind', 'target', 'root'
  ]
};

export function retrieveMemory(ctx, cfg, options, warn = msg => process.stderr.write(`${msg}\n`), profile = null) {
  const rawTask = need(options, 'task');
  const task = rawTask.toLowerCase();
  const mod = opt(options, 'module', '').toLowerCase();
  const terms = new Set(task.split(/[^\p{L}\p{N}_]+/u).filter(segment => segment.length >= 3));
  const sources = [
    [resolveLocalHarnessPath(ctx, cfg.paths.lessons_approved, 'lessons_approved'), 'lesson'],
    [resolveLocalHarnessPath(ctx, cfg.paths.semantic_memory, 'semantic_memory'), 'knowledge'],
    [resolveLocalHarnessPath(ctx, cfg.paths.procedural_memory, 'procedural_memory'), 'knowledge']
  ];
  const selected = [];
  for (const [dir, kind] of sources) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('.json')).sort()) {
      const filename = path.join(dir, name);
      if (!fs.statSync(filename).isFile()) continue;
      let data;
      try {
        data = readJson(filename);
        validateWithEngineSchema(ctx, data, kind === 'lesson' ? 'lesson' : 'knowledge');
      } catch {
        warn(`Skipping malformed memory record: ${name}`);
        continue;
      }
      if (data.schema_version !== '1.0' || data.status !== 'approved' || data.verification !== 'verified') continue;
      if (kind === 'lesson' && (
        !String(data.lesson_id || '').startsWith('lesson-') ||
        data.approval?.decision !== 'approved' ||
        !data.approval?.reviewer ||
        !data.approval?.reviewed_at
      )) continue;
      if (kind === 'knowledge' && !String(data.knowledge_id || '').startsWith('knowledge-')) continue;
      if (!Array.isArray(data.evidence) || data.evidence.length === 0) continue;
      const verifiedEvidence = data.evidence.filter(ev => ev?.ref && ev?.summary && ev.verification_status === 'verified');
      const existingEvidence = verifiedEvidence.filter(ev => {
        try {
          resolveEvidenceFile(ctx.workspaceRoot, ev.ref);
          return true;
        } catch {
          return false;
        }
      });
      if (!existingEvidence.length) continue;
      const scope = data.scope || {};
      const modules = (scope.modules || []).map(item => String(item).toLowerCase());
      if (mod && modules.length && !modules.includes(mod)) continue;
      const tags = [
        ...(scope.trigger_terms || []),
        ...(scope.related_paths || []),
        data.title || '',
        data.observation?.problem || '',
        data.statement || ''
      ].join(' ').toLowerCase();
      const termMatches = [...terms].reduce((count, term) => count + (tags.includes(term) ? 1 : 0), 0);
      if (termMatches === 0) continue;
      const score = termMatches + (mod && modules.includes(mod) ? 3 : 0);
      selected.push({
        type: kind,
        id: kind === 'lesson' ? data.lesson_id : data.knowledge_id,
        title: data.title,
        record_path: path.relative(ctx.workspaceRoot, filename).replaceAll('\\', '/'),
        score,
        summary: kind === 'lesson' ? data.observation?.recommendation : data.statement,
        evidence: existingEvidence.map(ev => ev.ref).slice(0, 3)
      });
    }
  }
  selected.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const cap = Math.min(Math.max(Number(cfg.memory_policy.max_retrieved_records_per_task) || 5, 1), 20);
  const rulesFile = profile?.governance?.rules_file || 'AGENTS.md';
  return {
    task: rawTask,
    module: opt(options, 'module', null),
    reused_as_facts: false,
    warning: `Guidance only. Revalidate against current code, requirements, and ${rulesFile} before applying.`,
    records: selected.slice(0, cap)
  };
}

export function startRun(ctx, cfg, options) {
  const title = assertNoObviousSecrets(need(options, 'title'), 'title');
  const source = requireOneOf('source', opt(options, 'source', 'direct_requirement'), [
    'direct_requirement', 'specification', 'smoke_test', 'other'
  ]);
  const scope = opt(options, 'scope', '').split(',').map(val => val.trim()).filter(Boolean);
  const rid = makeId('run');
  const baseline = captureMemoryBaseline(ctx.workspaceRoot, ctx.tempRoot);
  const run = {
    schema_version: '1.0',
    run_id: rid,
    task: { title, source, scope },
    started_at: now(),
    status: 'IN_PROGRESS',
    git_baseline: baseline,
    changed_paths: [],
    checks: [],
    summary: 'In progress; verification not yet completed.'
  };
  const checkpoint = {
    schema_version: '1.0',
    checkpoint_id: `checkpoint-${rid}`,
    run_id: rid,
    phase: 'ANALYZE',
    updated_at: now(),
    git_baseline: baseline,
    current_changed_paths: baseline.preexisting_changed_paths,
    completed_steps: [],
    pending_steps: ['PLAN', 'EXECUTE', 'VERIFY', 'REVIEW', 'RECORD'],
    next_safe_action: 'Recheck the Git working tree and verify task scope before editing.',
    status: 'active'
  };
  validateWithEngineSchema(ctx, run, 'run');
  validateWithEngineSchema(ctx, checkpoint, 'checkpoint');
  const rFile = runFilePath(ctx, cfg, rid);
  const cpFile = checkpointFilePath(ctx, cfg, rid);
  createJsonExclusive(rFile, run);
  createJsonExclusive(cpFile, checkpoint);
  return {
    run_id: rid,
    run_path: path.relative(ctx.workspaceRoot, rFile).replaceAll('\\', '/'),
    checkpoint_path: path.relative(ctx.workspaceRoot, cpFile).replaceAll('\\', '/'),
    preexisting_changed_paths: baseline.preexisting_changed_paths
  };
}

export function runCheckpoint(ctx, cfg, options) {
  const rid = need(options, 'id');
  const phase = requireOneOf('phase', need(options, 'phase'), ['ANALYZE', 'PLAN', 'EXECUTE', 'VERIFY', 'REVIEW', 'RETRY', 'RECORD']);
  const next = assertNoObviousSecrets(need(options, 'next'), 'next action');
  const cpFile = checkpointFilePath(ctx, cfg, rid);
  const current = changedSinceMemoryBaseline(ctx.workspaceRoot, ctx.tempRoot, readJson(cpFile).git_baseline);
  const updated = atomicUpdateJson(cpFile, cp => {
    if (cp.status === 'completed') throw new Error('Cannot update a completed checkpoint');
    ensureSameGitState(ctx.workspaceRoot, ctx.tempRoot, cp.git_baseline);
    cp.phase = phase;
    cp.updated_at = now();
    cp.current_changed_paths = current;
    cp.completed_steps = opt(options, 'completed', '').split(',').map(s => s.trim()).filter(Boolean);
    cp.pending_steps = opt(options, 'pending', '').split(',').map(s => s.trim()).filter(Boolean);
    cp.next_safe_action = next;
    cp.status = requireOneOf('status', opt(options, 'status', 'active'), ['active', 'blocked']);
    return cp;
  }, cp => validateWithEngineSchema(ctx, cp, 'checkpoint'));
  return {
    checkpoint_id: updated.checkpoint_id,
    phase,
    changed_paths: current,
    warning: 'Baseline hashes detect edits in files dirty at run start. Review ignored files and external changes manually before resuming.'
  };
}

export function runFailure(ctx, cfg, options) {
  const rid = need(options, 'id');
  const description = assertNoObviousSecrets(need(options, 'description'), 'failure description');
  const classification = requireOneOf('classification', need(options, 'classification'), [
    'implementation', 'test', 'environment', 'requirement', 'preexisting', 'unknown'
  ]);
  const disposition = requireOneOf('disposition', need(options, 'disposition'), [
    'resolved', 'unresolved', 'blocked', 'not_reproduced'
  ]);
  const attempts = Number(need(options, 'attempts'));
  if (
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    attempts > cfg.execution_policy.max_corrective_attempts_per_distinct_failure
  ) {
    throw new Error('Corrective attempts must be within the configured retry limit');
  }
  const evidence = opt(options, 'evidence', '').split(',').map(s => s.trim()).filter(Boolean)
    .map(ref => resolveEvidenceFile(ctx.workspaceRoot, ref));
  const failure = {
    description,
    classification,
    corrective_attempts: attempts,
    disposition,
    ...(evidence.length ? { evidence_paths: evidence } : {})
  };
  atomicUpdateJson(runFilePath(ctx, cfg, rid), run => {
    if (run.status !== 'IN_PROGRESS') throw new Error('Run is not IN_PROGRESS');
    (run.failures ??= []).push(failure);
    return run;
  }, run => validateWithEngineSchema(ctx, run, 'run'));
  return { run_id: rid, recorded_failure: failure };
}

export function runCheck(ctx, cfg, options) {
  const rid = need(options, 'id');
  const name = assertNoObviousSecrets(need(options, 'name'), 'check name');
  const status = requireOneOf('status', need(options, 'status'), ['PASS', 'FAIL', 'NOT_RUN', 'BLOCKED']);
  const summary = assertNoObviousSecrets(need(options, 'summary'), 'check summary');
  const evidence = opt(options, 'evidence', '').split(',').map(s => s.trim()).filter(Boolean)
    .map(ref => resolveEvidenceFile(ctx.workspaceRoot, ref));
  if (status === 'PASS' && !evidence.length) {
    throw new Error('PASS requires --evidence <repository-relative-evidence-path>');
  }
  const check = { name, status, summary, ...(evidence.length ? { evidence_paths: evidence } : {}) };
  atomicUpdateJson(runFilePath(ctx, cfg, rid), run => {
    if (run.status !== 'IN_PROGRESS') throw new Error('Run is not IN_PROGRESS');
    const existing = run.checks.find(item => item.name === name);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(check)) {
        throw new Error(`Check ${name} already exists with different content`);
      }
      return run;
    }
    run.checks.push(check);
    return run;
  }, run => validateWithEngineSchema(ctx, run, 'run'));
  return { run_id: rid, recorded_check: check, note: 'PASS is a user/agent assertion; verify with actual tool output.' };
}

export function runReview(ctx, cfg, options) {
  const rid = need(options, 'id');
  const decision = requireOneOf('decision', need(options, 'decision'), ['APPROVED', 'CHANGES_REQUIRED', 'BLOCKED', 'NOT_RUN']);
  const summary = assertNoObviousSecrets(need(options, 'summary'), 'review summary');
  atomicUpdateJson(runFilePath(ctx, cfg, rid), run => {
    if (run.status !== 'IN_PROGRESS') throw new Error('Run is not IN_PROGRESS');
    const review = { decision, summary };
    if (run.review && JSON.stringify(run.review) !== JSON.stringify(review)) {
      throw new Error('Run review already exists with different content');
    }
    run.review = review;
    return run;
  }, run => validateWithEngineSchema(ctx, run, 'run'));
  return { run_id: rid, review: { decision, summary } };
}

export function finishRun(ctx, cfg, options) {
  const rid = need(options, 'id');
  const status = requireOneOf('status', need(options, 'status'), ['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED']);
  const summary = assertNoObviousSecrets(need(options, 'summary'), 'run summary');
  const rFile = runFilePath(ctx, cfg, rid);
  const initial = readJson(rFile);
  const current = changedSinceMemoryBaseline(ctx.workspaceRoot, ctx.tempRoot, initial.git_baseline);
  const updated = atomicUpdateJson(rFile, run => {
    if (run.status !== 'IN_PROGRESS') {
      if (run.status === status && run.summary === summary) return run;
      throw new Error('Run is not IN_PROGRESS and does not match the requested final state');
    }
    ensureSameGitState(ctx.workspaceRoot, ctx.tempRoot, run.git_baseline);
    assertEvidencePaths(ctx, [...(run.checks || []), ...(run.failures || [])]);
    if (status === 'COMPLETED' && (!run.checks.some(c => c.status === 'PASS') || run.review?.decision !== 'APPROVED')) {
      throw new Error('Cannot mark COMPLETED without a PASS check and APPROVED review');
    }
    run.status = status;
    run.finished_at = now();
    run.changed_paths = current;
    run.summary = summary;
    return run;
  }, run => validateWithEngineSchema(ctx, run, 'run'));
  atomicUpdateJson(checkpointFilePath(ctx, cfg, rid), cp => {
    if (cp.status === 'completed' && status === 'COMPLETED') return cp;
    cp.updated_at = now();
    cp.current_changed_paths = current;
    cp.status = status === 'COMPLETED' ? 'completed' : 'blocked';
    cp.phase = 'RECORD';
    cp.next_safe_action = status === 'COMPLETED'
      ? 'Review run evidence and any lesson candidates.'
      : 'Review blocker before resuming; compare Git baseline.';
    return cp;
  }, cp => validateWithEngineSchema(ctx, cp, 'checkpoint'));
  return {
    run_id: rid,
    status: updated.status,
    changed_paths: updated.changed_paths,
    preexisting_changed_paths: updated.git_baseline.preexisting_changed_paths
  };
}

export function reconcileRun(ctx, cfg, options) {
  const rid = need(options, 'id');
  const before = need(options, 'before');
  const cutoff = Date.parse(before);
  if (!Number.isFinite(cutoff)) throw new Error('--before must be an ISO date or timestamp');
  const reason = assertNoObviousSecrets(need(options, 'reason'), 'reconciliation reason');
  const summary = `Reconciled as BLOCKED after cutoff ${before}. ${reason}`;
  const runPath = runFilePath(ctx, cfg, rid);
  const current = readJson(runPath);
  if (current.status !== 'IN_PROGRESS' && !(current.status === 'BLOCKED' && current.summary === summary)) {
    throw new Error('Only an IN_PROGRESS run can be reconciled');
  }
  const startedAt = Date.parse(current.started_at);
  if (!Number.isFinite(startedAt) || startedAt >= cutoff) {
    throw new Error('Run is newer than the reconciliation cutoff or has an invalid start time');
  }
  const lockPath = path.join(ctx.orchestratorDir, '.lock');
  if (fs.existsSync(lockPath)) throw new Error('Orchestrator lock exists; inspect its owner before reconciling runs');
  const taskDirectory = path.join(ctx.orchestratorDir, 'tasks');
  if (fs.existsSync(taskDirectory)) {
    for (const name of fs.readdirSync(taskDirectory).filter(entry => entry.endsWith('.json'))) {
      let task;
      try { task = readJson(path.join(taskDirectory, name)); } catch { continue; }
      if (task.run_id === rid && task.status === 'IN_PROGRESS') {
        throw new Error(`Active orchestrator task references this run: ${task.task_id}`);
      }
    }
  }
  const checkpointPath = checkpointFilePath(ctx, cfg, rid);
  let archiveDirectory = null;
  if (current.status === 'IN_PROGRESS') {
    archiveDirectory = path.join(ctx.harnessDir, 'archive', 'reconciled-runs');
    fs.mkdirSync(archiveDirectory, { recursive: true });
    fs.copyFileSync(runPath, path.join(archiveDirectory, `${rid}.json`), fs.constants.COPYFILE_EXCL);
    if (fs.existsSync(checkpointPath)) {
      fs.copyFileSync(checkpointPath, path.join(archiveDirectory, `checkpoint-${rid}.json`), fs.constants.COPYFILE_EXCL);
    }
    if (fs.readFileSync(path.join(archiveDirectory, `${rid}.json`), 'utf8') !== fs.readFileSync(runPath, 'utf8')) {
      throw new Error('Run archive verification failed');
    }
    if (
      fs.existsSync(checkpointPath) &&
      fs.readFileSync(path.join(archiveDirectory, `checkpoint-${rid}.json`), 'utf8') !== fs.readFileSync(checkpointPath, 'utf8')
    ) {
      throw new Error('Checkpoint archive verification failed');
    }
  }
  const updated = atomicUpdateJson(runPath, run => {
    if (run.status === 'IN_PROGRESS') {
      run.status = 'BLOCKED';
      run.finished_at = now();
      run.summary = summary;
      run.next_action = 'Inspect archived state before resuming this run.';
    } else if (run.status !== 'BLOCKED' || run.summary !== summary) {
      throw new Error('Run changed during reconciliation');
    }
    return run;
  }, run => validateWithEngineSchema(ctx, run, 'run'));
  if (fs.existsSync(checkpointPath)) {
    atomicUpdateJson(checkpointPath, cp => {
      cp.updated_at = now();
      cp.status = 'blocked';
      cp.phase = 'RECORD';
      cp.next_safe_action = 'Inspect archived run state before resuming.';
      return cp;
    }, cp => validateWithEngineSchema(ctx, cp, 'checkpoint'));
  }
  return {
    run_id: rid,
    status: updated.status,
    archive_directory: archiveDirectory ? path.relative(ctx.workspaceRoot, archiveDirectory).replaceAll('\\', '/') : null,
    reason: 'Execution was not marked complete. No active Harness task or orchestrator lock referenced this run.'
  };
}

export function proposeLesson(ctx, cfg, options, profile = null) {
  const title = assertNoObviousSecrets(need(options, 'title'), 'lesson title');
  const category = requireOneOf('category', need(options, 'category'), [
    'testing', 'architecture', 'security', 'business_rule', 'environment', 'workflow', 'performance', 'other'
  ]);
  const problem = assertNoObviousSecrets(need(options, 'problem'), 'problem');
  const recommendation = assertNoObviousSecrets(need(options, 'recommendation'), 'recommendation');
  const limitations = assertNoObviousSecrets(need(options, 'limitations'), 'limitations');
  const ref = resolveEvidenceFile(ctx.workspaceRoot, need(options, 'evidence-ref'));
  const evidenceSummary = assertNoObviousSecrets(need(options, 'evidence-summary'), 'evidence summary');
  const verification = requireOneOf('verification', opt(options, 'verification', 'partial'), ['unverified', 'partial', 'verified']);
  const modules = opt(options, 'module', '').split(',').map(s => s.trim()).filter(Boolean);
  const allowedModules = profile?.project?.modules || [];
  if (allowedModules.length > 0) {
    for (const mod of modules) {
      if (!allowedModules.includes(mod)) {
        throw new Error(`Invalid module "${mod}"; expected one of: ${allowedModules.join(', ')}`);
      }
    }
  }
  const lid = makeId('lesson');
  const lesson = {
    schema_version: '1.0',
    lesson_id: lid,
    title,
    status: 'candidate',
    category,
    scope: {
      modules,
      related_paths: opt(options, 'related-path', '').split(',').map(s => s.trim()).filter(Boolean).map(safeEvidenceRef),
      trigger_terms: opt(options, 'trigger', '').split(',').map(s => s.trim()).filter(Boolean)
    },
    observation: {
      problem,
      verified_cause: null,
      recommendation,
      limitations
    },
    evidence: [{
      kind: requireOneOf('evidence-kind', opt(options, 'evidence-kind', 'test'), [
        'run', 'test', 'source', 'diff', 'review', 'documentation'
      ]),
      ref,
      summary: evidenceSummary,
      verification_status: verification
    }],
    verification,
    created_at: now(),
    approval: { decision: 'pending', reviewer: null, reviewed_at: null }
  };
  validateWithEngineSchema(ctx, lesson, 'lesson');
  const file = path.join(resolveLocalHarnessPath(ctx, cfg.paths.lesson_candidates, 'lesson_candidates'), `${lid}.json`);
  createJsonExclusive(file, lesson);
  return {
    lesson_id: lid,
    status: 'candidate',
    record_path: path.relative(ctx.workspaceRoot, file).replaceAll('\\', '/'),
    note: 'Candidate only; manual human approval required. This CLI cannot approve/promote lessons.'
  };
}

export function getMemoryStatus(ctx, cfg) {
  const readRecords = key => {
    const dir = resolveLocalHarnessPath(ctx, cfg.paths[key], key);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try { return [readJson(path.join(dir, name))]; } catch { return []; }
    });
  };
  const runs = readRecords('runs');
  const runStatuses = Object.fromEntries(
    [...new Set(runs.map(run => run.status))].sort().map(state => [state, runs.filter(run => run.status === state).length])
  );
  const candidates = readRecords('lesson_candidates').filter(record => record.status === 'candidate');
  const approved = readRecords('lessons_approved').filter(record => record.status === 'approved' && record.verification === 'verified');
  const semantic = readRecords('semantic_memory').filter(record => record.kind === 'semantic' && record.status === 'approved' && record.verification === 'verified');
  const procedural = readRecords('procedural_memory').filter(record => record.kind === 'procedural' && record.status === 'approved' && record.verification === 'verified');
  return {
    schema_version: cfg.schema_version,
    integration_status: cfg.integration_status,
    storage_mode: cfg.storage_mode,
    retry_limit: cfg.execution_policy?.max_corrective_attempts_per_distinct_failure,
    counts: {
      runs: runs.length,
      run_statuses: runStatuses,
      checkpoints: readRecords('checkpoints').length,
      lesson_candidates: candidates.length,
      approved_lessons: approved.length,
      semantic: semantic.length,
      procedural: procedural.length
    }
  };
}

export function executeMemoryCommand(command, options, ctx, warn) {
  const profile = loadProfile(ctx);
  const cfg = loadHarnessConfig(ctx);
  switch (command) {
    case 'status': return getMemoryStatus(ctx, cfg);
    case 'retrieve': return retrieveMemory(ctx, cfg, options, warn, profile);
    case 'run-start': return startRun(ctx, cfg, options);
    case 'run-checkpoint': return runCheckpoint(ctx, cfg, options);
    case 'run-failure': return runFailure(ctx, cfg, options);
    case 'run-check': return runCheck(ctx, cfg, options);
    case 'run-review': return runReview(ctx, cfg, options);
    case 'run-finish': return finishRun(ctx, cfg, options);
    case 'run-reconcile': return reconcileRun(ctx, cfg, options);
    case 'lesson-propose': return proposeLesson(ctx, cfg, options, profile);
    default: throw new Error(`Unknown memory command: ${command}`);
  }
}

export function runMemoryFromMap(command, recordOrMap, ctxOpts = {}) {
  const options = recordOrMap instanceof Map
    ? recordOrMap
    : new Map(Object.entries(recordOrMap || {}).map(([k, v]) => [k, String(v)]));
  const ctx = createWorkspaceContext({
    targetRoot: ctxOpts.targetRoot ?? (options.get('target') || options.get('root') || process.cwd()),
    engineRoot: ctxOpts.engineRoot
  });
  return executeMemoryCommand(command, options, ctx);
}
