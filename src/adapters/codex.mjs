import { spawn } from 'node:child_process';
import {
  assertValidAdapterResponse,
  formatProcessFailure,
  registerAdapter,
  runProbe,
  runProcessWithFileStdio,
  sanitizeExtraArgs
} from './registry.mjs';

export function parseCodexOutput(stdout, extraOutput = null) {
  let threadId = null;
  let lastAgentText = null;
  const errors = [];

  for (const line of String(stdout || '').split(/\r?\n/).filter(Boolean)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event.thread_id === 'string' && event.thread_id) {
      threadId = event.thread_id;
    } else if (typeof event.session_id === 'string' && event.session_id) {
      threadId = event.session_id;
    } else if (event.thread && typeof event.thread.id === 'string' && event.thread.id) {
      threadId = event.thread.id;
    }

    if (event.type === 'error' || event.type === 'turn.failed') {
      errors.push(event.message || event.error?.message || JSON.stringify(event).slice(0, 500));
    }

    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      lastAgentText = event.item.text;
    } else if (typeof event.last_message === 'string') {
      lastAgentText = event.last_message;
    } else if (typeof event.response === 'string') {
      lastAgentText = event.response;
    }
  }

  const responseText = typeof extraOutput === 'string' && extraOutput.trim()
    ? extraOutput
    : lastAgentText;

  if (errors.length && typeof responseText !== 'string') {
    throw new Error(errors.join('\n'));
  }
  if (!threadId) {
    throw new Error('codex JSONL stream did not contain thread_id or session_id');
  }
  if (typeof responseText !== 'string') {
    throw new Error('codex output did not contain final agent response');
  }
  return {
    status: 'SUCCESS',
    conversation_id: threadId,
    response: responseText
  };
}

/**
 * Invokes OpenAI Codex CLI non-interactively via `codex exec` / `codex exec resume`
 * using JSONL stdout, `-o` output-last-message temp file, and stdin (`-`).
 */
export async function invokeCodex(
  { executable = 'codex', model, conversationId, prompt, timeoutSeconds = 900, workspaceRoot, tempRoot, adapterOptions },
  spawnProcess = spawn
) {
  const extraArgs = sanitizeExtraArgs(adapterOptions?.extra_args);
  const res = await runProcessWithFileStdio(
    {
      executable,
      extraOutputFilename: 'codex-last-message.txt',
      buildArgs: lastMsgPath => {
        const args = conversationId
          ? ['exec', 'resume', '--json']
          : ['exec', '--json', '-C', workspaceRoot];
        if (model) args.push('-m', model);
        args.push('-o', lastMsgPath, ...extraArgs);
        if (conversationId) args.push(conversationId);
        args.push('-');
        return args;
      },
      cwd: workspaceRoot,
      stdinContent: prompt,
      timeoutSeconds,
      tempRoot,
      label: 'codex'
    },
    spawnProcess
  );

  if (res.code !== 0) {
    throw new Error(formatProcessFailure(`codex exited ${res.code}`, res.stderr));
  }
  let parsed;
  try {
    parsed = parseCodexOutput(res.stdout, res.extraOutput);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
  try {
    return assertValidAdapterResponse(parsed, conversationId);
  } catch (error) {
    throw new Error(formatProcessFailure(error.message, res.stderr));
  }
}

export async function probeCodex({ executable = 'codex', workspaceRoot, tempRoot, adapterOptions, timeoutSeconds = 20 }, spawnProcess = spawn) {
  const probeArgs = sanitizeExtraArgs(adapterOptions?.probe_args);
  const args = probeArgs.length ? probeArgs : ['--version'];
  const probe = await runProbe({ executable, args, cwd: workspaceRoot, tempRoot, timeoutSeconds, label: 'codex' }, spawnProcess);
  return {
    ok: probe.ok,
    adapter: 'codex',
    executable,
    detail: probe.ok ? (probe.stdout || 'codex responsive') : probe.error
  };
}

export const codexAdapter = {
  id: 'codex',
  requiresContextApproval: true,
  invoke: invokeCodex,
  probe: probeCodex
};

registerAdapter(codexAdapter);
