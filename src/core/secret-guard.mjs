import fs from 'node:fs';
import path from 'node:path';

/**
 * Redacts common secret patterns and strips ANSI sequences from diagnostic text.
 */
export function sanitizeDiagnostic(value) {
  return String(value || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)(\s*[:=]\s*)[^\s"']+/gi, '$1$2[REDACTED]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_TOKEN]')
    .trim()
    .slice(0, 4000);
}

/**
 * Rejects text containing obvious inline secret patterns before persisting records.
 */
export function assertNoObviousSecrets(value, label = 'text') {
  if (
    /\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*\S+/i.test(value) ||
    /\bBearer\s+[a-z0-9._-]+/i.test(value) ||
    /\bsk-[a-zA-Z0-9_-]{12,}/.test(value)
  ) {
    throw new Error(`Potential secret in ${label}; redact it`);
  }
  return value;
}

/**
 * Validates that an input path is a safe repository-relative forward-slash path.
 */
export function relativeRepoPath(input) {
  if (
    typeof input !== 'string' ||
    !input ||
    /[\\:\0]/.test(input) ||
    input.startsWith('/') ||
    input.split('/').some(part => part === '..' || part === '.' || part === '')
  ) {
    throw new Error(`Unsafe repo-relative path: ${input}`);
  }
  return input;
}

/**
 * Validates an evidence reference path and blocks sensitive secret filenames.
 */
export function safeEvidenceRef(rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('Evidence reference cannot be empty');
  const canonical = rel.replaceAll('\\', '/');
  if (
    path.isAbsolute(rel) ||
    /^[A-Za-z]:/.test(rel) ||
    canonical.startsWith('/') ||
    canonical.split('/').includes('..') ||
    canonical.split('/').some(part => part === '.' || part === '')
  ) {
    throw new Error(`Evidence must be repository-relative: ${rel}`);
  }
  if (/(^|\/)(\.env(?:\..*)?|[^/]*\.(?:pfx|pem|key)|secrets?\.json)$/i.test(canonical)) {
    throw new Error('Evidence reference points to sensitive file');
  }
  return canonical;
}

/**
 * Resolves a repository-relative evidence file inside workspaceRoot without symlink escape.
 */
export function resolveEvidenceFile(workspaceRoot, rel) {
  const canonical = safeEvidenceRef(rel);
  const candidate = path.resolve(workspaceRoot, ...canonical.split('/'));
  const realRoot = fs.realpathSync(workspaceRoot);
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Evidence file does not exist: ${canonical}`);
    throw error;
  }
  const relative = path.relative(realRoot, realFile);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Evidence reference escapes repository root: ${canonical}`);
  }
  if (!fs.statSync(realFile).isFile()) throw new Error(`Evidence reference must point to a file: ${canonical}`);
  return canonical;
}
