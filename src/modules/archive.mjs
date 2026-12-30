import fs from 'node:fs';
import path from 'node:path';
import { sha256, formatJson } from '../core/fs-safe.mjs';
import { loadOptionalProfile } from '../core/config-loader.mjs';
import { relativeRepoPath } from '../core/secret-guard.mjs';

export const ARCHIVE_OPTIONS = {
  run: { values: ['target', 'root'], flags: ['apply'] }
};

function listFiles(directory, output = []) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, item.name);
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) listFiles(absolute, output);
    else if (item.isFile()) output.push(absolute);
  }
  return output;
}

function resolveSafeWorkspaceRoot(workspaceRoot, rel) {
  const normalized = String(rel || '').replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return workspaceRoot;
  relativeRepoPath(normalized);
  const candidate = path.resolve(workspaceRoot, ...normalized.split('/'));
  if (!fs.existsSync(candidate)) return null;
  const realRoot = fs.realpathSync(workspaceRoot);
  const realCandidate = fs.realpathSync(candidate);
  const relative = path.relative(realRoot, realCandidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Unsafe scan root escapes workspace: ${rel}`);
  }
  return realCandidate;
}

function collectCandidates(ctx, profile) {
  const candidates = [];
  const addCandidate = (absolute, archiveRelative) => {
    if (!fs.existsSync(absolute)) return;
    if (fs.lstatSync(absolute).isSymbolicLink()) return;
    candidates.push({ absolute, archiveRelative: archiveRelative.replaceAll('\\', '/') });
  };
  const runsDir = path.join(ctx.harnessDir, 'runs');
  if (fs.existsSync(runsDir)) {
    for (const item of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (item.isFile() && /^run-.*\.json$/i.test(item.name)) continue;
      addCandidate(path.join(runsDir, item.name), path.join('runs', item.name));
    }
  }
  const evaluationResults = path.join(ctx.harnessDir, 'evals', 'results');
  if (fs.existsSync(evaluationResults)) {
    for (const item of fs.readdirSync(evaluationResults, { withFileTypes: true })) {
      if (item.isDirectory() && /^run-/i.test(item.name)) {
        addCandidate(path.join(evaluationResults, item.name), path.join('evals', 'results', item.name));
      }
    }
  }
  for (const item of fs.readdirSync(ctx.harnessDir, { withFileTypes: true })) {
    if (item.isFile() && item.name !== 'README.md') {
      addCandidate(path.join(ctx.harnessDir, item.name), path.join('root', item.name));
    }
  }
  for (const name of profile?.archive?.cleanup_targets || []) {
    relativeRepoPath(String(name).replaceAll('\\', '/').replace(/\/+$/, ''));
    const target = path.resolve(ctx.harnessDir, ...String(name).replaceAll('\\', '/').split('/'));
    if (!target.startsWith(`${ctx.harnessDir}${path.sep}`)) {
      throw new Error(`Cleanup target escapes .harness/: ${name}`);
    }
    addCandidate(target, path.join('root', name));
  }
  return candidates;
}

export function archiveRuntimeArtifacts(ctx, { apply = false } = {}) {
  const profile = loadOptionalProfile(ctx);
  const archiveId = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const archiveRoot = path.join(ctx.harnessDir, 'archive', 'runtime-artifacts', archiveId);
  const candidates = collectCandidates(ctx, profile);

  const refMap = new Map();
  const inventory = [];
  for (const candidate of candidates) {
    const sourceRelative = path.relative(ctx.harnessDir, candidate.absolute).replaceAll('\\', '/');
    const archiveRelative = path.posix.join('archive/runtime-artifacts', archiveId, candidate.archiveRelative);
    const archiveAbsolute = path.resolve(ctx.workspaceRoot, '.harness', ...archiveRelative.split('/'));
    const harnessRelative = `.harness/${sourceRelative}`;
    const archiveHarnessRelative = `.harness/${archiveRelative}`;
    refMap.set(harnessRelative, archiveHarnessRelative);
    refMap.set(harnessRelative.replaceAll('/', '\\'), archiveHarnessRelative.replaceAll('/', '\\'));
    const stat = fs.lstatSync(candidate.absolute);
    const files = stat.isDirectory() ? listFiles(candidate.absolute) : [candidate.absolute];
    const fileRecords = files.map(file => ({
      source_path: path.relative(ctx.workspaceRoot, file).replaceAll('\\', '/'),
      archive_path: path.relative(
        ctx.workspaceRoot,
        path.join(archiveAbsolute, path.relative(candidate.absolute, file))
      ).replaceAll('\\', '/'),
      sha256: sha256(fs.readFileSync(file)),
      bytes: fs.statSync(file).size
    }));
    inventory.push({
      source_path: harnessRelative,
      archive_path: archiveHarnessRelative,
      directory: stat.isDirectory(),
      files: fileRecords
    });
    for (const file of files) {
      const fileSource = path.relative(ctx.harnessDir, file).replaceAll('\\', '/');
      const fileArchive = path.posix.join(archiveRelative, path.relative(candidate.absolute, file).replaceAll('\\', '/'));
      refMap.set(`.harness/${fileSource}`, `.harness/${fileArchive}`);
      refMap.set(`.harness/${fileSource}`.replaceAll('/', '\\'), `.harness/${fileArchive}`.replaceAll('/', '\\'));
    }
  }

  const allowedTextExtensions = new Set([
    '.json', '.md', '.txt', '.log', '.sql', '.diff', '.patch', '.ps1', '.py', '.mjs', '.js', '.cs', '.yml', '.yaml'
  ]);
  const scanRootSpecs = [...new Set(['.harness', ...(profile?.archive?.reference_scan_roots || [])])];
  const scanRoots = scanRootSpecs
    .map(rel => resolveSafeWorkspaceRoot(ctx.workspaceRoot, rel))
    .filter(Boolean);
  const textFiles = [];
  const scanText = directory => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      if (['.git', 'node_modules', 'tmp', 'worktrees', 'archive'].includes(item.name)) continue;
      const absolute = path.join(directory, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) scanText(absolute);
      else if (
        item.isFile() &&
        allowedTextExtensions.has(path.extname(item.name).toLowerCase()) &&
        fs.statSync(absolute).size < 8 * 1024 * 1024
      ) {
        textFiles.push(absolute);
      }
    }
  };
  for (const directory of scanRoots) scanText(directory);

  const plannedRewrites = [];
  const orderedRefs = [...refMap.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const file of [...new Set(textFiles)]) {
    const original = fs.readFileSync(file, 'utf8');
    let updated = original;
    for (const [before, after] of orderedRefs) updated = updated.replaceAll(before, after);
    if (updated !== original) {
      if (path.extname(file).toLowerCase() === '.json') JSON.parse(updated);
      plannedRewrites.push({ file, original, updated });
    }
  }

  if (!apply) {
    return {
      mode: 'dry-run',
      archive_root: path.relative(ctx.workspaceRoot, archiveRoot).replaceAll('\\', '/'),
      candidates: inventory.map(item => ({
        source_path: item.source_path,
        archive_path: item.archive_path,
        directory: item.directory,
        file_count: item.files.length
      })),
      reference_files_to_update: plannedRewrites.map(item => path.relative(ctx.workspaceRoot, item.file).replaceAll('\\', '/'))
    };
  }

  if (fs.existsSync(archiveRoot)) throw new Error(`Archive destination already exists: ${archiveRoot}`);
  fs.mkdirSync(archiveRoot, { recursive: true });
  const rewrittenBackups = [];
  try {
    for (const candidate of candidates) {
      const sourceRelative = path.relative(ctx.harnessDir, candidate.absolute).replaceAll('\\', '/');
      const archiveRelative = path.posix.join('archive/runtime-artifacts', archiveId, candidate.archiveRelative);
      const destination = path.resolve(ctx.workspaceRoot, '.harness', ...archiveRelative.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(candidate.absolute, destination, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      const originalFiles = inventory.find(record => record.source_path === `.harness/${sourceRelative}`).files;
      for (const record of originalFiles) {
        const archivedFile = path.resolve(ctx.workspaceRoot, ...record.archive_path.split('/'));
        if (sha256(fs.readFileSync(archivedFile)) !== record.sha256) {
          throw new Error(`Archive checksum mismatch: ${record.source_path}`);
        }
      }
    }
    for (const item of plannedRewrites) {
      const temp = `${item.file}.${process.pid}.archive.tmp`;
      fs.writeFileSync(temp, item.updated, { flag: 'wx', encoding: 'utf8' });
      if (fs.readFileSync(item.file, 'utf8') !== item.original) {
        throw new Error(`Concurrent reference update: ${item.file}`);
      }
      fs.renameSync(temp, item.file);
      rewrittenBackups.push(item);
      const relativeSource = path.relative(ctx.workspaceRoot, item.file).replaceAll('\\', '/');
      const archivedRecord = inventory.flatMap(record => record.files).find(record => record.source_path === relativeSource);
      if (archivedRecord) {
        fs.writeFileSync(path.resolve(ctx.workspaceRoot, ...archivedRecord.archive_path.split('/')), item.updated, 'utf8');
      }
    }
    const manifestItems = inventory.map(item => ({
      source_path: item.source_path,
      archive_path: item.archive_path,
      directory: item.directory,
      files: item.files.map(file => ({
        ...file,
        archived_sha256: sha256(fs.readFileSync(path.resolve(ctx.workspaceRoot, ...file.archive_path.split('/'))))
      }))
    }));
    fs.writeFileSync(
      path.join(archiveRoot, 'manifest.json'),
      formatJson({
        created_at: new Date().toISOString(),
        reference_rewrites_applied: plannedRewrites.length,
        archived_items: manifestItems
      }),
      { flag: 'wx', encoding: 'utf8' }
    );
    for (const candidate of candidates) fs.rmSync(candidate.absolute, { recursive: true, force: false });
    return {
      mode: 'archived',
      archive_root: path.relative(ctx.workspaceRoot, archiveRoot).replaceAll('\\', '/'),
      archived_items: candidates.length,
      updated_reference_files: plannedRewrites.length,
      checksums_verified: inventory.reduce((count, item) => count + item.files.length, 0)
    };
  } catch (error) {
    for (const candidate of candidates) {
      try {
        const archiveRelative = path.posix.join('archive/runtime-artifacts', archiveId, candidate.archiveRelative);
        const archived = path.resolve(ctx.workspaceRoot, '.harness', ...archiveRelative.split('/'));
        if (fs.existsSync(archived)) {
          fs.mkdirSync(path.dirname(candidate.absolute), { recursive: true });
          fs.cpSync(archived, candidate.absolute, { recursive: true, force: true, verbatimSymlinks: true });
        }
      } catch {}
    }
    for (const item of rewrittenBackups.reverse()) {
      try { fs.writeFileSync(item.file, item.original, 'utf8'); } catch {}
    }
    throw error;
  }
}
