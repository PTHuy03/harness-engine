import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';

export const readJson = filePath => JSON.parse(fs.readFileSync(filePath, 'utf8'));

export const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

export const formatJson = obj => `${JSON.stringify(obj, null, 2)}\n`;

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Creates a new JSON file exclusively (fails if file already exists).
 */
export function createJsonExclusive(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, formatJson(value), { flag: 'wx', encoding: 'utf8' });
}

/**
 * Atomically writes or replaces a JSON file via temp exclusive write + rename.
 */
export function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, formatJson(value), { flag: 'wx', encoding: 'utf8' });
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
}

/**
 * Atomically updates an existing JSON record with optimistic concurrency checking.
 */
export function atomicUpdateJson(filePath, updateFn, validateFn = null) {
  if (!fs.existsSync(filePath)) throw new Error(`Unknown record: ${filePath}`);
  const original = fs.readFileSync(filePath, 'utf8');
  const updated = updateFn(JSON.parse(original));
  if (validateFn) validateFn(updated);
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, formatJson(updated), { flag: 'wx', encoding: 'utf8' });
    if (fs.readFileSync(filePath, 'utf8') !== original) {
      throw new Error(`Concurrent record change detected: ${filePath}`);
    }
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
  return updated;
}

/**
 * Best-effort directory cleanup resilient to transient Windows EBUSY/EPERM handle locks.
 */
export function safeRemoveDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    if (error && ['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) return;
    throw error;
  }
}

function processState(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error.code === 'ESRCH') return 'dead';
    if (error.code === 'EPERM') return 'unverifiable';
    return 'unknown';
  }
}

/**
 * Acquires a directory-based lock recording the owner PID and returns a release callback.
 */
export function acquireDirLock(lockDir) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    fs.mkdirSync(lockDir);
  } catch (error) {
    if (error.code === 'EEXIST') {
      let detail = 'owner could not be verified';
      try {
        const owner = readJson(path.join(lockDir, 'owner.json'));
        const state = processState(owner.pid);
        detail = state === 'dead'
          ? `PID ${owner.pid} is not running; use recover-lock after inspection`
          : `PID ${owner.pid} is ${state}`;
      } catch {}
      throw new Error(`Orchestrator locked. ${detail}.`);
    }
    throw error;
  }
  try {
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })
    );
  } catch (error) {
    fs.rmdirSync(lockDir);
    throw error;
  }
  return () => {
    try { fs.unlinkSync(path.join(lockDir, 'owner.json')); } catch {}
    try { fs.rmdirSync(lockDir); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  };
}

/**
 * Archives a stale directory lock after verifying its owner PID has stopped.
 */
export function recoverDirLock(lockDir, archiveDir, baseDir, confirmedStopped) {
  if (!confirmedStopped) throw new Error('Lock recovery requires --confirmed-stopped and process inspection');
  if (!fs.existsSync(lockDir)) return { recovered: false, reason: 'No lock exists' };
  const ownerFile = path.join(lockDir, 'owner.json');
  if (!fs.existsSync(ownerFile)) throw new Error('Lock has no owner record; preserve it and inspect manually');
  const ownerText = fs.readFileSync(ownerFile, 'utf8');
  let owner;
  try {
    owner = JSON.parse(ownerText);
  } catch {
    throw new Error('Lock owner record is malformed; preserve it and inspect manually');
  }
  const state = processState(owner.pid);
  if (state !== 'dead') throw new Error(`Cannot recover lock because PID state is ${state}`);
  if (fs.readFileSync(ownerFile, 'utf8') !== ownerText) throw new Error('Lock owner changed during inspection');
  fs.mkdirSync(archiveDir, { recursive: true });
  const archivePath = path.join(archiveDir, `stale-lock-${owner.pid}-${Date.now()}-${randomUUID()}`);
  fs.renameSync(lockDir, archivePath);
  return {
    recovered: true,
    stale_pid: owner.pid,
    archive_path: path.relative(baseDir, archivePath).replaceAll('\\', '/')
  };
}
