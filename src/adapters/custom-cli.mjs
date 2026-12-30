import { spawn } from 'node:child_process';
import {
  assertValidAdapterResponse,
  formatProcessFailure,
  registerAdapter,
  runProbe,
  runProcessWithFileStdio,
  sanitizeExtraArgs
} from './registry.mjs';

export function parseCustomCliOutput(stdout) {
  let payload;
  try {
    payload = JSON.parse(String(stdout || '').trim());
  } catch {
    throw new Error('custom-cli output was not valid JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('custom-cli output must be a JSON object');
  }
  if (payload.status !== 'SUCCESS') {
    throw new Error(`custom-cli returned status ${payload.status || 'unknown'}${payload.error ? `: ${payload.error}` : ''}`);
  }
  return payload;
}

/**
 * Generic adapter for project-supplied wrapper CLIs reading JSON from stdin and writing JSON to stdout.
 */
export async function invokeCustomCli(
  { executable, model, conversationId, prompt, timeoutSeconds = 900, workspaceRoot, tempRoot, adapterOptions },
  spawnProcess = spawn
) {
  if (!executable) throw new Error('custom-cli adapter requires orchestrator.executable');
  const extraArgs = sanitizeExtraArgs(adapterOptions?.extra_args);
  const res = await runProcessWithFileStdio(
    {
      executable,
      args: extraArgs,
      cwd: workspaceRoot,
      stdinContent: `${JSON.stringify({
        prompt,
        model: model || null,
        conversation_id: conversationId || null,
        workspace_root: workspaceRoot
      })}\n`,
      timeoutSeconds,
      tempRoot,
      label: 'custom-cli'
    },
    spawnProcess
  );

  if (res.code !== 0) {
    throw new Error(formatProcessFailure(`custom-cli exited ${res.code}`, res.stderr));
  }
  let parsed;
  try {
    parsed = parseCustomCliOutput(res.stdout);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
  try {
    return assertValidAdapterResponse(parsed, conversationId);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
}

export async function probeCustomCli({ executable, workspaceRoot, tempRoot, adapterOptions, timeoutSeconds = 20 }, spawnProcess = spawn) {
  if (!executable) {
    return { ok: false, adapter: 'custom-cli', executable: '', detail: 'orchestrator.executable is empty' };
  }
  const probeArgs = sanitizeExtraArgs(adapterOptions?.probe_args);
  const args = probeArgs.length ? probeArgs : ['--version'];
  const probe = await runProbe({ executable, args, cwd: workspaceRoot, tempRoot, timeoutSeconds, label: 'custom-cli' }, spawnProcess);
  return {
    ok: probe.ok,
    adapter: 'custom-cli',
    executable,
    detail: probe.ok ? (probe.stdout || `${executable} responsive`) : probe.error
  };
}

export const customCliAdapter = {
  id: 'custom-cli',
  requiresContextApproval: true,
  invoke: invokeCustomCli,
  probe: probeCustomCli
};

registerAdapter(customCliAdapter);
