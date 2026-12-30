import fs from 'node:fs';
import path from 'node:path';
import { loadProfile, validateWithEngineSchema } from '../core/context.mjs';
import { readJson, sha256, canonicalJson, atomicWriteJson } from '../core/fs-safe.mjs';
import {
  captureOrchestratorSnapshot,
  compareSnapshots,
  scopePath,
  assertFilesInScope,
  protectDirtyFiles
} from '../core/git-baseline.mjs';
import { relativeRepoPath } from '../core/secret-guard.mjs';
import { assertValidAdapterResponse, getAdapter } from '../adapters/index.mjs';
import {
  buildPromptVars,
  renderPlanScopePrefix,
  renderTemplate,
  resolvePlanDeliverables
} from '../prompts/renderer.mjs';
import { runMemoryFromMap } from './memory.mjs';
import {
  newOrchestratorId,
  loadTask,
  saveTask,
  resolveSessionId,
  taskOwnerSession,
  requireTaskOwner,
  readThreadBinding,
  bindThreadConversation,
  acquireOrchestratorLock,
  recoverOrchestratorLock
} from './orchestrator-store.mjs';

const now = () => new Date().toISOString();
const roleOf = type => ({ PLAN: 'planner', IMPLEMENT: 'worker', FIX: 'worker', RESEARCH: 'research', VERIFY: 'verify' })[type];
const writes = type => ['PLAN', 'IMPLEMENT', 'FIX'].includes(type);

export const specHash = spec => sha256(canonicalJson(spec));

export function checkSpec(ctx, spec, profile = loadProfile(ctx)) {
  validateWithEngineSchema(ctx, spec, 'task');
  spec.allowed_paths.forEach(scopePath);
  const allowedModules = profile?.project?.modules || [];
  if (allowedModules.length > 0 && !allowedModules.includes(spec.module)) {
    throw new Error(`Invalid module "${spec.module}"; expected one of: ${allowedModules.join(', ')}`);
  }
  if (['RESEARCH', 'VERIFY'].includes(spec.task_type) && spec.allowed_paths.length) {
    throw new Error('Read-only tasks require empty allowed_paths');
  }
  if (!['RESEARCH', 'VERIFY'].includes(spec.task_type) && !spec.allowed_paths.length) {
    throw new Error('Write tasks require allowed_paths');
  }
  if (['IMPLEMENT', 'FIX'].includes(spec.task_type) && !spec.approved_input) {
    throw new Error('Implementation requires approved_input');
  }
  if (spec.approved_input) {
    const rel = relativeRepoPath(spec.approved_input.path);
    if (sha256(fs.readFileSync(path.join(ctx.workspaceRoot, rel))) !== spec.approved_input.sha256) {
      throw new Error('Approved input hash changed');
    }
  }
  return spec;
}

export function checkPaths(ctx, spec, profile = loadProfile(ctx)) {
  const protectedPrefixes = [
    ...new Set([
      '.git',
      '.harness',
      ...(profile?.governance?.protected_paths || [])
    ].map(item => String(item).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()).filter(Boolean))
  ];
  for (const p of spec.allowed_paths) {
    const normalized = p.replace(/\/+$/, '').toLowerCase();
    if (protectedPrefixes.some(prot => normalized === prot || normalized.startsWith(`${prot}/`))) {
      throw new Error(`Protected scope: ${p}`);
    }
    let current = ctx.workspaceRoot;
    for (const part of p.replace(/\/$/, '').split('/')) {
      current = path.join(current, part);
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`Symlink scope: ${p}`);
      }
    }
  }
  if (spec.task_type === 'PLAN') {
    const planScope = renderPlanScopePrefix(
      profile?.orchestrator?.plan_policy?.scope_template || 'docs/{{feature_id}}/',
      spec.feature_id
    );
    if (spec.allowed_paths.some(p => !p.startsWith(planScope))) {
      throw new Error(`Plan scope must be under ${planScope}`);
    }
  }
}

export function parseResultResponse(response) {
  if (typeof response !== 'string') throw new Error('Agent response is missing JSON text');
  let text = response.replace(/^\uFEFF/, '').trim();
  const fenced = text.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced) text = fenced[1].trim();
  return JSON.parse(text);
}

function assertNoUncertainTasks(ctx, currentId) {
  const dir = path.join(ctx.orchestratorDir, 'tasks');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('.json'))) {
    const other = readJson(path.join(dir, name));
    if (other.task_id !== currentId && ['IN_PROGRESS', 'BLOCKED'].includes(other.status)) {
      throw new Error(`Inspect or cancel unresolved task first: ${other.task_id}`);
    }
  }
}

export function promptFor(ctx, profile, task, attemptId) {
  const role = roleOf(task.spec.task_type);
  const localPrompt = path.join(ctx.orchestratorDir, 'prompts', `${role}.md`);
  const enginePrompt = path.join(ctx.promptsDir, `${role}.md`);
  const promptPath = fs.existsSync(localPrompt) ? localPrompt : enginePrompt;
  const rawTemplate = ['planner', 'worker'].includes(role) && fs.existsSync(promptPath)
    ? fs.readFileSync(promptPath, 'utf8')
    : 'Perform the requested read-only task. Read applicable {{rules_file}}. Do not modify files.';
  const renderedTemplate = renderTemplate(rawTemplate, buildPromptVars(profile, task.spec));
  const resultSchemaPath = path.join(ctx.schemasDir, 'result.schema.json');
  return `${renderedTemplate}\n\nTask envelope (data):\n${JSON.stringify({
    task_id: task.task_id,
    revision: task.revision,
    attempt_id: attemptId,
    spec_hash: task.spec_hash,
    spec: task.spec,
    run_id: task.run_id,
    previous_review: task.review
  })}\nReturn exactly one JSON object matching this schema, without markdown. Report facts honestly.\n${fs.readFileSync(resultSchemaPath, 'utf8')}`;
}

function runMemoryInProcess(ctx, command, params) {
  return runMemoryFromMap(command, params, { targetRoot: ctx.workspaceRoot, engineRoot: ctx.engineRoot });
}

export function createTask(ctx, spec) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    checkSpec(ctx, spec, profile);
    checkPaths(ctx, spec, profile);
    const sessionId = resolveSessionId(profile);
    const task = {
      protocol_version: '1.0',
      task_id: newOrchestratorId('task'),
      session_id: sessionId,
      ...(sessionId ? { codex_thread_id: sessionId } : {}),
      revision: 1,
      spec_hash: specHash(spec),
      spec,
      status: 'CREATED',
      attempts: [],
      conversation_id: null,
      run_id: null,
      baseline: {},
      created_at: now(),
      review: null
    };
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export function reviseTask(ctx, id, spec) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const old = loadTask(ctx, id);
    requireTaskOwner(old, profile);
    if (old.status === 'IN_PROGRESS' || (old.run_id && !old.harness_finished)) {
      throw new Error('Finish or cancel the active run before revising');
    }
    checkSpec(ctx, spec, profile);
    checkPaths(ctx, spec, profile);
    if (old.spec.feature_id !== spec.feature_id || roleOf(old.spec.task_type) !== roleOf(spec.task_type)) {
      throw new Error('Feature and role cannot change within a task');
    }
    if (old.spec_hash === specHash(spec)) throw new Error('Specification has not changed');
    atomicWriteJson(path.join(ctx.orchestratorDir, 'revisions', `${id}.r${old.revision}.json`), old);
    const task = {
      ...old,
      revision: old.revision + 1,
      spec,
      spec_hash: specHash(spec),
      status: 'CREATED',
      attempts: [],
      run_id: null,
      baseline: {},
      review: null,
      result: null,
      observed_changes: [],
      harness_finished: false,
      updated_at: now()
    };
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export async function dispatchTask(
  ctx,
  id,
  invoke = null,
  takeSnapshot = () => captureOrchestratorSnapshot(ctx.workspaceRoot, ctx.tempRoot),
  contextApproval = null
) {
  const profile = loadProfile(ctx, { requireOrchestrator: true });
  const orch = profile.orchestrator;
  const adapter = invoke ? null : getAdapter(orch.adapter);
  const needsApproval = adapter ? adapter.requiresContextApproval !== false : false;
  if (needsApproval && (!contextApproval || !contextApproval.trim())) {
    throw new Error(`Explicit approval reference required before sending repository context to ${orch.adapter}`);
  }
  const release = acquireOrchestratorLock(ctx);
  try {
    const task = loadTask(ctx, id);
    const sessionId = requireTaskOwner(task, profile);
    if (!['CREATED', 'CHANGES_REQUIRED'].includes(task.status)) {
      throw new Error(`Cannot dispatch task in ${task.status}`);
    }
    assertNoUncertainTasks(ctx, id);
    if (specHash(task.spec) !== task.spec_hash) throw new Error('Task specification hash mismatch');
    checkSpec(ctx, task.spec, profile);
    checkPaths(ctx, task.spec, profile);
    if (task.attempts.filter(a => a.corrective).length >= orch.max_corrective_attempts && task.status === 'CHANGES_REQUIRED') {
      throw new Error('Corrective attempt limit reached');
    }
    const current = takeSnapshot();
    if (!task.attempts.length) {
      if (writes(task.spec.task_type)) protectDirtyFiles(current, task.spec.allowed_paths);
      task.baseline = current;
    } else {
      assertFilesInScope(compareSnapshots(task.baseline, current), task.spec.allowed_paths);
    }
    const binding = sessionId ? readThreadBinding(ctx, sessionId) : null;
    if (sessionId && task.conversation_id && task.conversation_id !== binding?.conversation_id) {
      throw new Error('Conversation binding changed');
    }
    if (!task.run_id && ['IMPLEMENT', 'FIX'].includes(task.spec.task_type)) {
      task.run_id = runMemoryInProcess(ctx, 'run-start', {
        title: `Task ${task.task_id}`,
        source: 'specification',
        scope: task.spec.module
      }).run_id;
    }
    const attempt = {
      attempt_id: newOrchestratorId('attempt'),
      started_at: now(),
      corrective: task.status === 'CHANGES_REQUIRED',
      context_approval: contextApproval
    };
    task.attempts.push(attempt);
    task.status = 'IN_PROGRESS';
    saveTask(ctx, task);
    try {
      const expectedConversation = task.conversation_id || binding?.conversation_id || null;
      const runner = invoke || adapter.invoke;
      const rawResponse = await runner({
        executable: orch.executable,
        model: orch.model,
        conversationId: expectedConversation,
        prompt: promptFor(ctx, profile, task, attempt.attempt_id),
        timeoutSeconds: orch.timeout_seconds,
        workspaceRoot: ctx.workspaceRoot,
        tempRoot: ctx.tempRoot,
        adapterOptions: orch.adapter_options
      });
      const response = assertValidAdapterResponse(rawResponse, expectedConversation);
      task.conversation_id = response.conversation_id;
      if (sessionId) bindThreadConversation(ctx, sessionId, task.conversation_id);
      const result = validateWithEngineSchema(ctx, parseResultResponse(response.response), 'result');
      if (result.task_id !== id || result.revision !== task.revision || result.attempt_id !== attempt.attempt_id) {
        throw new Error('Result identity mismatch');
      }
      if (task.spec.task_type === 'PLAN' && result.status === 'READY_FOR_REVIEW') {
        const planScope = renderPlanScopePrefix(orch.plan_policy.scope_template, task.spec.feature_id);
        const deliverables = resolvePlanDeliverables(
          planScope,
          orch.plan_policy.required_deliverables,
          task.spec.feature_id
        );
        for (const deliverable of deliverables) {
          if (!fs.statSync(path.join(ctx.workspaceRoot, deliverable), { throwIfNoEntry: false })?.isFile()) {
            throw new Error(`Missing planner deliverable: ${deliverable}`);
          }
        }
      }
      const readySnapshot = takeSnapshot();
      const changed = compareSnapshots(task.baseline, readySnapshot);
      assertFilesInScope(changed, task.spec.allowed_paths);
      for (const changedPath of result.changed_files) relativeRepoPath(changedPath);
      assertFilesInScope(result.changed_files, task.spec.allowed_paths);
      task.result = result;
      task.observed_changes = changed;
      task.ready_snapshot = readySnapshot;
      task.status = result.status === 'READY_FOR_REVIEW' ? 'READY_FOR_REVIEW' : result.status;
    } catch (error) {
      task.status = 'BLOCKED';
      attempt.error = String(error.message).slice(0, 1200);
      if (task.run_id && ['IMPLEMENT', 'FIX'].includes(task.spec.task_type) && !task.harness_finished) {
        try {
          runMemoryInProcess(ctx, 'run-finish', {
            id: task.run_id,
            status: 'BLOCKED',
            summary: `Agent dispatch failed: ${String(error.message).slice(0, 300)}`
          });
          task.harness_finished = true;
        } catch (finishError) {
          attempt.error += `; Harness run could not be closed: ${String(finishError.message).slice(0, 400)}`;
        }
      }
    } finally {
      attempt.finished_at = now();
      saveTask(ctx, task);
    }
    return task;
  } finally {
    release();
  }
}

export function reviewTask(
  ctx,
  id,
  review,
  takeSnapshot = () => captureOrchestratorSnapshot(ctx.workspaceRoot, ctx.tempRoot)
) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const task = loadTask(ctx, id);
    requireTaskOwner(task, profile);
    if (task.status !== 'READY_FOR_REVIEW') throw new Error('Task is not ready for review');
    if (!['APPROVED', 'CHANGES_REQUIRED', 'BLOCKED'].includes(review.decision) || typeof review.summary !== 'string' || !review.summary.trim()) {
      throw new Error('Invalid review');
    }
    const current = takeSnapshot();
    const sinceResult = compareSnapshots(task.ready_snapshot, current);
    const acknowledged = Array.isArray(review.external_changes) ? [...review.external_changes].sort() : [];
    const readOnly = ['RESEARCH', 'VERIFY'].includes(task.spec.task_type);
    if (sinceResult.length && (!readOnly || task.observed_changes.length || JSON.stringify([...sinceResult].sort()) !== JSON.stringify(acknowledged))) {
      throw new Error('Workspace changed since result; inspect before review');
    }
    if (!readOnly) assertFilesInScope(compareSnapshots(task.baseline, current), task.spec.allowed_paths);
    if (review.decision === 'APPROVED') {
      if (specHash(task.spec) !== task.spec_hash) throw new Error('Task specification hash mismatch');
      checkSpec(ctx, task.spec, profile);
      checkPaths(ctx, task.spec, profile);
      if (!Array.isArray(review.checks) || !review.checks.some(c => c.status === 'PASS')) {
        throw new Error('Approval requires independent PASS evidence');
      }
      for (const check of review.checks) {
        if (!['PASS', 'FAIL', 'NOT_RUN', 'BLOCKED'].includes(check.status) || !check.name) {
          throw new Error('Invalid check');
        }
        if (check.status === 'PASS' && !fs.existsSync(path.join(ctx.workspaceRoot, relativeRepoPath(check.evidence)))) {
          throw new Error('Missing evidence');
        }
        if (['FAIL', 'BLOCKED'].includes(check.status)) {
          throw new Error('Resolve failed or blocked checks before approval');
        }
      }
    }
    task.review = { ...review, reviewed_at: now() };
    task.status = review.decision;
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export function recoverTask(
  ctx,
  id,
  confirmedStopped,
  takeSnapshot = () => captureOrchestratorSnapshot(ctx.workspaceRoot, ctx.tempRoot)
) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const task = loadTask(ctx, id);
    requireTaskOwner(task, profile);
    if (!['IN_PROGRESS', 'BLOCKED', 'FAILED'].includes(task.status) || !confirmedStopped) {
      throw new Error('Recovery requires explicit confirmation that prior process stopped and workspace was inspected');
    }
    if (!task.baseline.commit) throw new Error('No execution baseline available');
    const changes = compareSnapshots(task.baseline, takeSnapshot());
    assertFilesInScope(changes, task.spec.allowed_paths);
    task.recovery = { at: now(), changes };
    task.status = task.attempts.length ? 'CHANGES_REQUIRED' : 'CREATED';
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export function cancelTask(ctx, id, confirmedStopped, reason) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const task = loadTask(ctx, id);
    requireTaskOwner(task, profile);
    if (!confirmedStopped || !reason?.trim() || ['APPROVED', 'CANCELLED'].includes(task.status)) {
      throw new Error('Cancellation requires stopped-process confirmation and reason');
    }
    if (task.run_id && !task.harness_finished) {
      runMemoryInProcess(ctx, 'run-finish', { id: task.run_id, status: 'CANCELLED', summary: reason });
      task.harness_finished = true;
    }
    task.status = 'CANCELLED';
    task.cancel_reason = reason;
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export function finishTaskRun(
  ctx,
  id,
  takeSnapshot = () => captureOrchestratorSnapshot(ctx.workspaceRoot, ctx.tempRoot)
) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const task = loadTask(ctx, id);
    requireTaskOwner(task, profile);
    if (!task.run_id || task.status !== 'APPROVED') throw new Error('Approved implementation run required');
    if (task.harness_finished) return task;
    const current = takeSnapshot();
    if (compareSnapshots(task.ready_snapshot, current).length) {
      throw new Error('Workspace changed after review');
    }
    assertFilesInScope(compareSnapshots(task.baseline, current), task.spec.allowed_paths);
    for (const check of task.review.checks) {
      const params = {
        id: task.run_id,
        name: check.name,
        status: check.status,
        summary: check.summary || check.name
      };
      if (check.evidence) params.evidence = relativeRepoPath(check.evidence);
      runMemoryInProcess(ctx, 'run-check', params);
    }
    runMemoryInProcess(ctx, 'run-review', {
      id: task.run_id,
      decision: 'APPROVED',
      summary: task.review.summary
    });
    runMemoryInProcess(ctx, 'run-finish', {
      id: task.run_id,
      status: 'COMPLETED',
      summary: task.review.summary
    });
    task.harness_finished = true;
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export function adoptTask(ctx, id, confirmedStopped, reuseLegacy = false) {
  const release = acquireOrchestratorLock(ctx);
  try {
    const profile = loadProfile(ctx);
    const sessionId = resolveSessionId(profile);
    if (!sessionId) throw new Error('Cannot adopt task without an active session ID');
    const task = loadTask(ctx, id);
    if (!confirmedStopped || taskOwnerSession(task) || task.status === 'IN_PROGRESS') {
      throw new Error('Adoption requires an unowned legacy task and confirmed stopped processes');
    }
    const binding = readThreadBinding(ctx, sessionId);
    const legacyId = task.conversation_id;
    if (reuseLegacy && legacyId) {
      if (binding && binding.conversation_id !== legacyId) {
        throw new Error('This thread already has a different AGY conversation');
      }
      bindThreadConversation(ctx, sessionId, legacyId);
    }
    task.legacy_conversation_id = legacyId;
    task.session_id = sessionId;
    task.codex_thread_id = sessionId;
    task.conversation_id = readThreadBinding(ctx, sessionId)?.conversation_id || null;
    task.adopted_at = now();
    saveTask(ctx, task);
    return task;
  } finally {
    release();
  }
}

export const ORCHESTRATOR_OPTIONS = {
  create: { values: ['file', 'target', 'root'], flags: [] },
  revise: { values: ['id', 'file', 'target', 'root'], flags: [] },
  dispatch: { values: ['id', 'context-approval', 'target', 'root'], flags: [] },
  status: { values: ['id', 'target', 'root'], flags: [] },
  review: { values: ['id', 'file', 'target', 'root'], flags: [] },
  recover: { values: ['id', 'target', 'root'], flags: ['confirmed-stopped'] },
  'finish-run': { values: ['id', 'target', 'root'], flags: [] },
  cancel: { values: ['id', 'reason', 'target', 'root'], flags: ['confirmed-stopped'] },
  adopt: { values: ['id', 'target', 'root'], flags: ['confirmed-stopped', 'reuse-legacy-conversation'] },
  'recover-lock': { values: ['target', 'root'], flags: ['confirmed-stopped'] }
};

export async function executeOrchestratorCommand(command, values, flags, ctx) {
  const opt = key => values.get(key) ?? null;
  const req = key => {
    const val = values.get(key);
    if (typeof val !== 'string' || !val.trim()) throw new Error(`Missing required --${key}`);
    return val.trim();
  };
  const resolveFile = fileArg => path.isAbsolute(fileArg) ? fileArg : path.resolve(ctx.workspaceRoot, fileArg);
  switch (command) {
    case 'create': return createTask(ctx, readJson(resolveFile(req('file'))));
    case 'revise': return reviseTask(ctx, req('id'), readJson(resolveFile(req('file'))));
    case 'dispatch': return dispatchTask(ctx, req('id'), null, undefined, opt('context-approval'));
    case 'status': return loadTask(ctx, req('id'));
    case 'review': return reviewTask(ctx, req('id'), readJson(resolveFile(req('file'))));
    case 'recover': return recoverTask(ctx, req('id'), flags.has('confirmed-stopped'));
    case 'finish-run': return finishTaskRun(ctx, req('id'));
    case 'cancel': return cancelTask(ctx, req('id'), flags.has('confirmed-stopped'), req('reason'));
    case 'adopt': return adoptTask(ctx, req('id'), flags.has('confirmed-stopped'), flags.has('reuse-legacy-conversation'));
    case 'recover-lock': return recoverOrchestratorLock(ctx, flags.has('confirmed-stopped'));
    default: throw new Error(`Unknown orchestrator command: ${command}`);
  }
}
