import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { sha256, safeRemoveDir } from './fs-safe.mjs';
import { relativeRepoPath } from './secret-guard.mjs';

function formatGitFailure(args, status, signal, error, stderr) {
  const errorDetail = error ? `${error.code || 'unknown'}: ${error.message}` : 'none';
  return `Git failed: ${args.join(' ')}: status=${status ?? 'null'}; signal=${signal ?? 'null'}; error=${errorDetail}; stderr=${stderr}`;
}

/**
 * Executes a Git command using OS-temp file-backed stdio to avoid Windows pipe errors
 * and prevent transient stdio files from appearing in workspace git status.
 */
export function runGit(workspaceRoot, _tempRoot, args) {
  const stdioRoot = path.join(os.tmpdir(), 'harness-engine-git-stdio');
  fs.mkdirSync(stdioRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(stdioRoot, 'run-'));
  const stdoutPath = path.join(workDir, 'stdout.txt');
  const stderrPath = path.join(workDir, 'stderr.txt');
  let stdoutFd;
  let stderrFd;
  try {
    stdoutFd = fs.openSync(stdoutPath, 'w');
    stderrFd = fs.openSync(stderrPath, 'w');
    const result = spawnSync('git', ['-C', workspaceRoot, ...args], {
      cwd: workspaceRoot,
      stdio: ['ignore', stdoutFd, stderrFd],
      windowsHide: true
    });
    fs.closeSync(stdoutFd); stdoutFd = undefined;
    fs.closeSync(stderrFd); stderrFd = undefined;
    const stdout = fs.readFileSync(stdoutPath, 'utf8');
    const stderr = fs.readFileSync(stderrPath, 'utf8').trim();
    if (result.error || result.status !== 0) {
      throw new Error(formatGitFailure(args, result.status, result.signal, result.error, stderr));
    }
    return stdout;
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
    safeRemoveDir(workDir);
  }
}

/**
 * Asynchronous counterpart of runGit so interactive TTY spinners remain responsive during Git checks.
 */
export function runGitAsync(workspaceRoot, _tempRoot, args) {
  const stdioRoot = path.join(os.tmpdir(), 'harness-engine-git-stdio');
  fs.mkdirSync(stdioRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(stdioRoot, 'run-'));
  const stdoutPath = path.join(workDir, 'stdout.txt');
  const stderrPath = path.join(workDir, 'stderr.txt');
  let stdoutFd;
  let stderrFd;
  const closeAndClean = () => {
    if (stdoutFd !== undefined) { try { fs.closeSync(stdoutFd); } catch {} stdoutFd = undefined; }
    if (stderrFd !== undefined) { try { fs.closeSync(stderrFd); } catch {} stderrFd = undefined; }
    safeRemoveDir(workDir);
  };

  return new Promise((resolve, reject) => {
    try {
      stdoutFd = fs.openSync(stdoutPath, 'w');
      stderrFd = fs.openSync(stderrPath, 'w');
      const child = spawn('git', ['-C', workspaceRoot, ...args], {
        cwd: workspaceRoot,
        stdio: ['ignore', stdoutFd, stderrFd],
        windowsHide: true
      });
      let settled = false;
      child.on('error', err => {
        if (settled) return;
        settled = true;
        const stderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8').trim() : '';
        closeAndClean();
        reject(new Error(formatGitFailure(args, null, null, err, stderr)));
      });
      child.on('close', (status, signal) => {
        if (settled) return;
        settled = true;
        try {
          const stdout = fs.readFileSync(stdoutPath, 'utf8');
          const stderr = fs.readFileSync(stderrPath, 'utf8').trim();
          closeAndClean();
          if (status !== 0) {
            reject(new Error(formatGitFailure(args, status, signal, null, stderr)));
            return;
          }
          resolve(stdout);
        } catch (err) {
          closeAndClean();
          reject(err);
        }
      });
    } catch (err) {
      closeAndClean();
      reject(err);
    }
  });
}

/**
 * Computes a deterministic digest for a repository-relative path while guarding against symlink ancestors.
 */
export function fileDigest(workspaceRoot, repoPath, missingToken = 'missing') {
  const safe = relativeRepoPath(repoPath);
  const parts = safe.split('/');
  let parent = workspaceRoot;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    try {
      const ancestor = fs.lstatSync(parent);
      if (ancestor.isSymbolicLink()) throw new Error(`Unsafe symlink ancestor in workspace path: ${safe}`);
      if (!ancestor.isDirectory()) return 'other';
    } catch (error) {
      if (error.code === 'ENOENT') return missingToken;
      throw error;
    }
  }
  const fullPath = path.join(parent, parts.at(-1));
  try {
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) return `link:${sha256(fs.readlinkSync(fullPath))}`;
    if (!stat.isFile()) return 'other';
    return sha256(fs.readFileSync(fullPath));
  } catch (error) {
    if (error.code === 'ENOENT') return missingToken;
    throw error;
  }
}

export function changedPaths(workspaceRoot, tempRoot) {
  const records = runGit(workspaceRoot, tempRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0');
  const all = new Set();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    const filename = record.slice(3).replaceAll('\\', '/');
    if (filename) all.add(filename);
    if (/[RC]/.test(status) && records[index + 1]) {
      all.add(records[++index].replaceAll('\\', '/'));
    }
  }
  return [...all].sort();
}

export function captureMemoryBaseline(workspaceRoot, tempRoot) {
  let gitState;
  try {
    gitState = runGit(workspaceRoot, tempRoot, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']).trim().split(/\r?\n/);
  } catch {
    gitState = [null, runGit(workspaceRoot, tempRoot, ['symbolic-ref', '--short', 'HEAD']).trim() || '(detached)'];
  }
  const changed = changedPaths(workspaceRoot, tempRoot);
  return {
    branch: gitState[1] || '(detached)',
    commit: gitState[0] || null,
    preexisting_changed_paths: changed,
    preexisting_changed_files: Object.fromEntries(changed.map(repoPath => [repoPath, fileDigest(workspaceRoot, repoPath, 'missing')]))
  };
}

export function changedSinceMemoryBaseline(workspaceRoot, tempRoot, baseline) {
  const current = changedPaths(workspaceRoot, tempRoot);
  const paths = new Set([...current, ...Object.keys(baseline.preexisting_changed_files || {})]);
  if (!baseline.preexisting_changed_files) {
    return [...paths].filter(repoPath => !baseline.preexisting_changed_paths.includes(repoPath)).sort();
  }
  return [...paths]
    .filter(repoPath => (baseline.preexisting_changed_files[repoPath] ?? 'clean') !== fileDigest(workspaceRoot, repoPath, 'missing'))
    .sort();
}

export function ensureSameGitState(workspaceRoot, tempRoot, baseline) {
  const currentBranch = runGit(workspaceRoot, tempRoot, ['branch', '--show-current']).trim() || '(detached)';
  let currentCommit = null;
  try {
    currentCommit = runGit(workspaceRoot, tempRoot, ['rev-parse', 'HEAD']).trim();
  } catch {}
  if (currentBranch !== baseline.branch || currentCommit !== baseline.commit) {
    throw new Error('Git branch or commit changed since the run baseline. Manually inspect before continuing.');
  }
}

export function captureOrchestratorSnapshot(workspaceRoot, tempRoot) {
  const split = output => output.split('\0').filter(Boolean);
  const files = new Set([
    ...split(runGit(workspaceRoot, tempRoot, ['diff', '--no-renames', '--name-only', '-z'])),
    ...split(runGit(workspaceRoot, tempRoot, ['diff', '--cached', '--no-renames', '--name-only', '-z'])),
    ...split(runGit(workspaceRoot, tempRoot, ['ls-files', '--others', '--exclude-standard', '-z']))
  ]);
  return {
    branch: runGit(workspaceRoot, tempRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
    commit: runGit(workspaceRoot, tempRoot, ['rev-parse', 'HEAD']).trim(),
    files: Object.fromEntries([...files].sort().map(file => [file, fileDigest(workspaceRoot, file, 'deleted')]))
  };
}

export function compareSnapshots(before, after) {
  if (before.branch !== after.branch || before.commit !== after.commit) {
    throw new Error('Git branch or HEAD changed');
  }
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter(file => (before.files[file] ?? 'clean') !== (after.files[file] ?? 'clean'))
    .sort();
}

export function scopePath(input) {
  return relativeRepoPath(input.endsWith('/') ? input.slice(0, -1) : input);
}

export function inScope(file, scopes) {
  const normalizedFile = relativeRepoPath(file).toLowerCase();
  return scopes.some(scope => {
    const prefix = scopePath(scope).toLowerCase();
    return normalizedFile === prefix || (scope.endsWith('/') && normalizedFile.startsWith(`${prefix}/`));
  });
}

export function assertFilesInScope(files, allowed) {
  const outside = files.filter(file => !inScope(file, allowed));
  if (outside.length) throw new Error(`Changes outside scope: ${outside.join(', ')}`);
}

export function protectDirtyFiles(snapshot, allowed) {
  const overlap = Object.keys(snapshot.files).filter(file => inScope(file, allowed));
  if (overlap.length) throw new Error(`Allowed scope overlaps existing changes: ${overlap.join(', ')}`);
}
