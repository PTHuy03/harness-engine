import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { safeRemoveDir } from '../core/fs-safe.mjs';
import { sanitizeDiagnostic } from '../core/secret-guard.mjs';

const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 8 * 1024 * 1024;

/**
 * Executes a CLI process using file-backed stdin/stdout/stderr inside tempRoot while keeping cwd fixed.
 * Supports an optional extra output file inside the isolated temp workDir (for flags like codex -o).
 */
export function runProcessWithFileStdio(
  {
    executable,
    args = [],
    buildArgs = null,
    extraOutputFilename = null,
    cwd,
    stdinContent = null,
    timeoutSeconds = 900,
    tempRoot,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    label = executable || 'cli'
  },
  spawnProcess = spawn
) {
  if (!executable) throw new Error('executable is required');
  if (!cwd) throw new Error(`workspaceRoot is required for ${label}`);

  const stdioParent = tempRoot || path.join(cwd, '.harness', 'tmp');
  return new Promise((resolve, reject) => {
    fs.mkdirSync(stdioParent, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(stdioParent, 'adapter-stdio-'));
    const inputPath = path.join(workDir, 'stdin.txt');
    const stdoutPath = path.join(workDir, 'stdout.txt');
    const stderrPath = path.join(workDir, 'stderr.txt');
    const extraOutputPath = extraOutputFilename ? path.join(workDir, extraOutputFilename) : null;

    let inputFd;
    let stdoutFd;
    let stderrFd;
    let child;
    let settled = false;
    let sizeTimer;
    let killGraceTimer;
    let timeoutTimer;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearInterval(sizeTimer);
      clearTimeout(killGraceTimer);
      for (const fd of [inputFd, stdoutFd, stderrFd]) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      safeRemoveDir(workDir);
    };

    const fail = error => {
      if (settled) return;
      settled = true;
      let finalized = false;
      const finalize = () => {
        if (finalized) return;
        finalized = true;
        const stderr = fs.existsSync(stderrPath) ? sanitizeDiagnostic(fs.readFileSync(stderrPath, 'utf8')) : '';
        const detail = sanitizeDiagnostic(error.message);
        cleanup();
        reject(new Error([detail, stderr].filter(Boolean).join('\n')));
      };
      if (child && child.exitCode === null) {
        child.once('close', finalize);
        try { child.kill(); } catch {}
        killGraceTimer = setTimeout(finalize, 5000);
      } else {
        finalize();
      }
    };

    try {
      if (stdinContent !== null && stdinContent !== undefined) {
        fs.writeFileSync(inputPath, String(stdinContent), 'utf8');
        inputFd = fs.openSync(inputPath, 'r');
      }
      stdoutFd = fs.openSync(stdoutPath, 'w');
      stderrFd = fs.openSync(stderrPath, 'w');
    } catch (error) {
      cleanup();
      reject(new Error(`Cannot prepare stdio for ${label}: ${sanitizeDiagnostic(error.message)}`));
      return;
    }

    const finalArgs = typeof buildArgs === 'function' ? buildArgs(extraOutputPath) : args;
    timeoutTimer = setTimeout(
      () => fail(new Error(`${label} timeout; execution outcome uncertain, inspect workspace before retry`)),
      timeoutSeconds * 1000 + 1000
    );

    try {
      child = spawnProcess(executable, finalArgs, {
        cwd,
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: [inputFd ?? 'ignore', stdoutFd, stderrFd]
      });
    } catch (error) {
      fail(new Error(`Cannot start ${label}: ${error.code || error.message}`));
      return;
    }

    sizeTimer = setInterval(() => {
      try {
        if (fs.statSync(stdoutPath).size > maxStdoutBytes || fs.statSync(stderrPath).size > maxStderrBytes) {
          fail(new Error(`${label} output limit exceeded; execution outcome uncertain, inspect workspace before retry`));
        }
      } catch (error) {
        fail(new Error(`Cannot inspect ${label} output: ${error.message}`));
      }
    }, 250);

    child.on('error', error => fail(new Error(`Cannot start ${label}: ${error.code || error.message}`)));
    child.on('close', code => {
      if (settled) return;
      settled = true;
      try {
        const stdout = fs.readFileSync(stdoutPath, 'utf8');
        const stderr = sanitizeDiagnostic(fs.readFileSync(stderrPath, 'utf8'));
        const extraOutput = extraOutputPath && fs.existsSync(extraOutputPath)
          ? fs.readFileSync(extraOutputPath, 'utf8')
          : null;
        cleanup();
        resolve({ code, stdout, stderr, extraOutput });
      } catch (error) {
        settled = false;
        fail(new Error(error.message));
      }
    });
  });
}

/**
 * Runs a lightweight CLI probe for doctor/health checks without starting an AI session.
 */
export async function probeExecutable(
  { executable, args = ['--version'], cwd, timeoutSeconds = 20, tempRoot, label = executable },
  spawnProcess = spawn
) {
  try {
    const res = await runProcessWithFileStdio(
      { executable, args, cwd, timeoutSeconds, tempRoot, label },
      spawnProcess
    );
    return {
      ok: res.code === 0,
      code: res.code,
      stdout: res.stdout.trim(),
      stderr: res.stderr,
      error: res.code === 0 ? null : `${label} probe exited ${res.code}${res.stderr ? `: ${res.stderr}` : ''}`
    };
  } catch (error) {
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: '',
      error: sanitizeDiagnostic(error.message)
    };
  }
}
