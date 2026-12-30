import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateWithEngineSchema } from '../core/context.mjs';
import { readJson, sha256, atomicWriteJson, acquireDirLock, recoverDirLock } from '../core/fs-safe.mjs';

export const newOrchestratorId = prefix => `${prefix}-${randomUUID()}`;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

export function taskFilePath(ctx, id) {
  if (!/^task-[a-f0-9-]{36}$/.test(id || '')) throw new Error('Invalid task ID');
  return path.join(ctx.orchestratorDir, 'tasks', `${id}.json`);
}

export function loadTask(ctx, id) {
  return validateWithEngineSchema(ctx, readJson(taskFilePath(ctx, id)), 'state');
}

export function saveTask(ctx, task) {
  validateWithEngineSchema(ctx, task, 'state');
  atomicWriteJson(taskFilePath(ctx, task.task_id), task);
}

/**
 * Resolves the caller session ID based on profile.orchestrator.session_binding policy.
 * Returns null when binding is disabled ("none") or absent under "env_optional".
 */
export function resolveSessionId(profile, env = process.env) {
  const policy = profile?.orchestrator?.session_binding || { mode: 'env_required', env_var: 'CODEX_THREAD_ID' };
  const mode = policy.mode || 'env_required';
  const envVar = policy.env_var || 'CODEX_THREAD_ID';
  if (mode === 'none') return null;

  const value = env[envVar];
  if (typeof value !== 'string' || !value) {
    if (mode === 'env_required') {
      throw new Error(`${envVar} is required for thread-bound orchestration`);
    }
    return null;
  }
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error(`${envVar} has invalid session format`);
  }
  return value;
}

export function taskOwnerSession(task) {
  return task?.session_id ?? task?.codex_thread_id ?? null;
}

export function conversationFilePath(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error('Invalid session ID for conversation binding');
  }
  return path.join(ctx.orchestratorDir, 'conversations', 'threads', `${sha256(sessionId)}.json`);
}

export function requireTaskOwner(task, profile) {
  const policy = profile?.orchestrator?.session_binding || { mode: 'env_required', env_var: 'CODEX_THREAD_ID' };
  const mode = policy.mode || 'env_required';
  if (mode === 'none') return null;

  const currentSession = resolveSessionId(profile);
  const owner = taskOwnerSession(task);
  if (mode === 'env_required') {
    if (!owner) throw new Error('Legacy task has no thread owner; use adopt after inspection');
    if (owner !== currentSession) throw new Error('Task belongs to a different Codex thread');
    return currentSession;
  }

  // env_optional
  if (owner && !currentSession) {
    throw new Error(`Task belongs to session ${owner}; set ${policy.env_var} or adopt after inspection`);
  }
  if (owner && currentSession && owner !== currentSession) {
    throw new Error('Task belongs to a different Codex thread');
  }
  return currentSession;
}

export function readThreadBinding(ctx, sessionId) {
  if (!sessionId) return null;
  const file = conversationFilePath(ctx, sessionId);
  if (!fs.existsSync(file)) return null;
  const binding = readJson(file);
  const boundId = binding.session_id ?? binding.codex_thread_id;
  if (boundId !== sessionId || !binding.conversation_id) {
    throw new Error('Invalid thread binding');
  }
  return binding;
}

export function bindThreadConversation(ctx, sessionId, conversationId) {
  if (!sessionId) return;
  const existing = readThreadBinding(ctx, sessionId);
  if (existing && existing.conversation_id !== conversationId) {
    throw new Error('Thread conversation mismatch');
  }
  const dir = path.dirname(conversationFilePath(ctx, sessionId));
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('.json'))) {
      const other = readJson(path.join(dir, name));
      const otherId = other.session_id ?? other.codex_thread_id;
      if (other.conversation_id === conversationId && otherId !== sessionId) {
        throw new Error('AGY conversation already bound to another thread');
      }
    }
  }
  atomicWriteJson(conversationFilePath(ctx, sessionId), {
    session_id: sessionId,
    codex_thread_id: sessionId,
    conversation_id: conversationId,
    updated_at: new Date().toISOString()
  });
}

export function acquireOrchestratorLock(ctx) {
  return acquireDirLock(path.join(ctx.orchestratorDir, '.lock'));
}

export function recoverOrchestratorLock(ctx, confirmedStopped) {
  return recoverDirLock(
    path.join(ctx.orchestratorDir, '.lock'),
    path.join(ctx.orchestratorDir, 'archive', 'locks'),
    ctx.orchestratorDir,
    confirmedStopped
  );
}
