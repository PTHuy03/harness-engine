import { spawn } from 'node:child_process';
import { probeExecutable, runProcessWithFileStdio } from './process-runner.mjs';

const BLOCKED_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox'
]);

const BUILTIN_ADAPTERS = new Map();

export function sanitizeExtraArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args)) throw new Error('adapter_options.extra_args must be an array of strings');
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg.trim()) {
      throw new Error('adapter_options entries must be non-empty strings');
    }
    if (BLOCKED_FLAGS.has(arg.split('=')[0].trim())) {
      throw new Error(`Forbidden unsafe adapter flag: ${arg}`);
    }
  }
  return args;
}

export function formatProcessFailure(message, stderr) {
  return [message, stderr].filter(Boolean).join('\n');
}

export function assertValidAdapterResponse(result, expectedConversationId = null) {
  if (!result || typeof result !== 'object') throw new Error('Adapter returned invalid result object');
  if (result.status !== 'SUCCESS') {
    throw new Error(`Adapter returned non-success status: ${result.status || 'unknown'}`);
  }
  if (typeof result.conversation_id !== 'string' || !result.conversation_id.trim()) {
    throw new Error('Adapter response is missing conversation_id');
  }
  if (expectedConversationId && result.conversation_id !== expectedConversationId) {
    throw new Error('Adapter conversation mismatch');
  }
  if (typeof result.response !== 'string') {
    throw new Error('Adapter response text must be a string');
  }
  return result;
}

export function registerAdapter(adapter) {
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
    throw new Error('Adapter must define a non-empty id');
  }
  if (typeof adapter.invoke !== 'function' || typeof adapter.probe !== 'function') {
    throw new Error(`Adapter ${adapter.id} must implement invoke() and probe()`);
  }
  BUILTIN_ADAPTERS.set(adapter.id, adapter);
}

export function getAdapter(id) {
  const adapter = BUILTIN_ADAPTERS.get(id);
  if (!adapter) {
    throw new Error(`Unknown orchestrator adapter: ${id}; registered adapters: ${listAdapters().join(', ') || '(none)'}`);
  }
  return adapter;
}

export function listAdapters() {
  return [...BUILTIN_ADAPTERS.keys()].sort();
}

export async function runProbe({ executable, args, cwd, tempRoot, timeoutSeconds = 20, label }, spawnProcess = spawn) {
  return probeExecutable({ executable, args, cwd, tempRoot, timeoutSeconds, label }, spawnProcess);
}

export { runProcessWithFileStdio };
