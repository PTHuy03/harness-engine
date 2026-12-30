import { spawn } from 'node:child_process';
import {
  assertValidAdapterResponse,
  formatProcessFailure,
  registerAdapter,
  runProbe,
  runProcessWithFileStdio,
  sanitizeExtraArgs
} from './registry.mjs';

export function parseClaudeOutput(stdout) {
  let payload;
  try {
    payload = JSON.parse(String(stdout || '').trim());
  } catch {
    throw new Error('claude output was not valid JSON');
  }
  const resultEntry = Array.isArray(payload)
    ? [...payload].reverse().find(item => item && item.type === 'result') || payload.at(-1)
    : payload;
  if (!resultEntry || typeof resultEntry !== 'object') {
    throw new Error('claude output did not contain a result object');
  }
  if (resultEntry.is_error) {
    throw new Error(`claude returned error: ${resultEntry.result || resultEntry.error || 'unknown error'}`);
  }
  if (typeof resultEntry.session_id !== 'string' || !resultEntry.session_id) {
    throw new Error('claude output is missing session_id');
  }
  if (typeof resultEntry.result !== 'string') {
    throw new Error('claude output is missing result text');
  }
  return {
    status: 'SUCCESS',
    conversation_id: resultEntry.session_id,
    response: resultEntry.result
  };
}

/**
 * Invokes Claude Code CLI non-interactively (-p --output-format json) using file-backed stdin.
 */
export async function invokeClaude(
  { executable = 'claude', model, conversationId, prompt, timeoutSeconds = 900, workspaceRoot, tempRoot, adapterOptions },
  spawnProcess = spawn
) {
  const extraArgs = sanitizeExtraArgs(adapterOptions?.extra_args);
  const args = ['-p', '--output-format', 'json'];
  if (model) args.push('--model', model);
  if (conversationId) args.push('--resume', conversationId);
  args.push(...extraArgs);

  const res = await runProcessWithFileStdio(
    {
      executable,
      args,
      cwd: workspaceRoot,
      stdinContent: prompt,
      timeoutSeconds,
      tempRoot,
      label: 'claude'
    },
    spawnProcess
  );

  if (res.code !== 0) {
    throw new Error(formatProcessFailure(`claude exited ${res.code}`, res.stderr));
  }
  let parsed;
  try {
    parsed = parseClaudeOutput(res.stdout);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
  try {
    return assertValidAdapterResponse(parsed, conversationId);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
}

export async function probeClaude({ executable = 'claude', workspaceRoot, tempRoot, adapterOptions, timeoutSeconds = 20 }, spawnProcess = spawn) {
  const probeArgs = sanitizeExtraArgs(adapterOptions?.probe_args);
  const args = probeArgs.length ? probeArgs : ['--version'];
  const probe = await runProbe({ executable, args, cwd: workspaceRoot, tempRoot, timeoutSeconds, label: 'claude' }, spawnProcess);
  return {
    ok: probe.ok,
    adapter: 'claude',
    executable,
    detail: probe.ok ? (probe.stdout || 'claude responsive') : probe.error
  };
}

export const claudeAdapter = {
  id: 'claude',
  requiresContextApproval: true,
  invoke: invokeClaude,
  probe: probeClaude
};

registerAdapter(claudeAdapter);
