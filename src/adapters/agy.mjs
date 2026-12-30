import { spawn } from 'node:child_process';
import {
  assertValidAdapterResponse,
  formatProcessFailure,
  registerAdapter,
  runProbe,
  runProcessWithFileStdio,
  sanitizeExtraArgs
} from './registry.mjs';

export function parseStreamOutput(stdout) {
  let initConversationId = null;
  let finalResult = null;
  const diagnostics = [];
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      diagnostics.push('agy emitted a malformed stream-json line');
      continue;
    }
    if (event.event === 'init' && typeof event.conversation_id === 'string') {
      initConversationId = event.conversation_id;
    }
    if (event.event === 'result' && event.result && typeof event.result === 'object') {
      finalResult = event.result;
    }
    if (event.event === 'error') {
      diagnostics.push(JSON.stringify(event).slice(0, 1000));
    }
  }
  if (!finalResult) {
    throw new Error(diagnostics.join('\n') || 'agy stream did not contain a result event');
  }
  return { ...finalResult, conversation_id: finalResult.conversation_id || initConversationId };
}

/**
 * Invokes the Antigravity CLI over file-backed stream-json stdio with workspaceRoot as cwd.
 */
export async function invokeAgy(
  { executable = 'agy', model, conversationId, prompt, timeoutSeconds = 900, workspaceRoot, tempRoot, adapterOptions },
  spawnProcess = spawn
) {
  const extraArgs = sanitizeExtraArgs(adapterOptions?.extra_args);
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', `${timeoutSeconds}s`];
  if (model) args.push('--model', model);
  if (conversationId) args.push('--conversation', conversationId);
  args.push(...extraArgs);

  const res = await runProcessWithFileStdio(
    {
      executable,
      args,
      cwd: workspaceRoot,
      stdinContent: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
      timeoutSeconds,
      tempRoot,
      label: 'agy'
    },
    spawnProcess
  );

  let parsed;
  try {
    parsed = parseStreamOutput(res.stdout);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
  if (res.code !== 0 || parsed.status !== 'SUCCESS' || typeof parsed.conversation_id !== 'string' || !parsed.conversation_id) {
    throw new Error(
      formatProcessFailure(
        `agy exited ${res.code} with status ${parsed.status || 'unknown'}${parsed.error ? `: ${parsed.error}` : ''}`,
        res.stderr
      )
    );
  }
  try {
    return assertValidAdapterResponse(parsed, conversationId);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
}

export async function probeAgy({ executable = 'agy', model, workspaceRoot, tempRoot, adapterOptions, timeoutSeconds = 20 }, spawnProcess = spawn) {
  const probeArgs = sanitizeExtraArgs(adapterOptions?.probe_args);
  const args = probeArgs.length ? probeArgs : ['models'];
  const probe = await runProbe({ executable, args, cwd: workspaceRoot, tempRoot, timeoutSeconds, label: 'agy' }, spawnProcess);
  if (!probe.ok) {
    return { ok: false, adapter: 'agy', executable, detail: probe.error };
  }
  const availableText = `${probe.stdout}\n${probe.stderr}`;
  if (model && !availableText.includes(model)) {
    return { ok: false, adapter: 'agy', executable, detail: `Configured model "${model}" was not listed by agy models` };
  }
  return { ok: true, adapter: 'agy', executable, detail: model ? `Model "${model}" available` : 'agy responsive' };
}

export const agyAdapter = {
  id: 'agy',
  requiresContextApproval: true,
  invoke: invokeAgy,
  probe: probeAgy
};

registerAdapter(agyAdapter);
