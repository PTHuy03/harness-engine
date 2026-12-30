import fs from 'node:fs';
import path from 'node:path';
import { resolveLocalHarnessPath, validateWithEngineSchema } from '../core/context.mjs';
import {
  createDefaultProfile,
  loadProfile,
  stripProfileMetadata,
  validateProfileData
} from '../core/config-loader.mjs';
import { atomicWriteJson, createJsonExclusive, readJson, safeRemoveDir } from '../core/fs-safe.mjs';
import { runGit, runGitAsync } from '../core/git-baseline.mjs';
import { resolveEvidenceFile } from '../core/secret-guard.mjs';
import { getAdapter } from '../adapters/index.mjs';
import {
  KNOWN_HOOK_EXCLUDE_PATTERNS,
  installHooks,
  removeManagedHooks,
  resolveHookFormat
} from './hooks.mjs';

const STANDARD_RUNTIME_DIRS = [
  '.harness/config',
  '.harness/runs',
  '.harness/checkpoints',
  '.harness/learning/candidates',
  '.harness/learning/approved',
  '.harness/learning/rejected',
  '.harness/memory/semantic',
  '.harness/memory/procedural',
  '.harness/memory/episodic',
  '.harness/evals/datasets',
  '.harness/evals/results',
  '.harness/orchestrator/tasks',
  '.harness/orchestrator/conversations/threads',
  '.harness/orchestrator/revisions',
  '.harness/orchestrator/requests',
  '.harness/orchestrator/evidence',
  '.harness/archive',
  '.harness/tmp'
];

const ADAPTER_DEFAULT_EXECUTABLES = {
  agy: 'agy',
  claude: 'claude',
  codex: 'codex',
  'custom-cli': ''
};

function sanitizeSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'workspace';
}

function ensureRepoDirs(ctx, extraPaths = {}) {
  const dirs = new Set(STANDARD_RUNTIME_DIRS);
  for (const rel of Object.values(extraPaths)) {
    if (typeof rel === 'string' && rel.replaceAll('\\', '/').startsWith('.harness/')) {
      dirs.add(rel.replaceAll('\\', '/'));
    }
  }
  const created = [];
  for (const rel of dirs) {
    const abs = path.resolve(ctx.workspaceRoot, ...rel.split('/'));
    if (!fs.existsSync(abs)) {
      fs.mkdirSync(abs, { recursive: true });
      created.push(rel);
    }
  }
  return created;
}

function normalizeExcludePattern(entry) {
  const trimmed = String(entry || '').trim().replaceAll('\\', '/');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function applyGitExclude(workspaceRoot, mode, extraEntries = []) {
  if (mode === 'none') return { updated: false, path: null, added_entries: [] };
  let excludePath;
  if (mode === 'info_exclude') {
    const gitDir = path.join(workspaceRoot, '.git');
    if (!fs.existsSync(gitDir)) {
      throw new Error('Cannot configure .git/info/exclude because .git directory is missing');
    }
    excludePath = path.join(gitDir, 'info', 'exclude');
  } else if (mode === 'gitignore') {
    excludePath = path.join(workspaceRoot, '.gitignore');
  } else {
    throw new Error(`Unsupported git_exclude_mode: ${mode}`);
  }
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = new Set(existing.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const candidates = ['/.harness/', ...extraEntries.map(normalizeExcludePattern).filter(Boolean)];
  const toAdd = [];
  for (const pattern of candidates) {
    const bare = pattern.slice(1);
    const bareNoSlash = bare.endsWith('/') ? bare.slice(0, -1) : bare;
    if (lines.has(pattern) || lines.has(bare) || lines.has(bareNoSlash) || lines.has(`/${bareNoSlash}`)) {
      continue;
    }
    lines.add(pattern);
    toAdd.push(pattern);
  }
  const relPath = path.relative(workspaceRoot, excludePath).replaceAll('\\', '/');
  if (!toAdd.length) {
    return { updated: false, path: relPath, added_entries: [] };
  }
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(excludePath, `${existing}${prefix}${toAdd.join('\n')}\n`, 'utf8');
  return { updated: true, path: relPath, added_entries: toAdd };
}

function checkGitWorkspace(ctx) {
  try {
    const inside = runGit(ctx.workspaceRoot, ctx.tempRoot, ['rev-parse', '--is-inside-work-tree']).trim();
    if (inside !== 'true') return { isGit: false, hasHead: false, branch: null, commit: null };
  } catch (error) {
    return { isGit: false, hasHead: false, branch: null, commit: null, error: error.message };
  }
  let branch = '(unborn)';
  try {
    branch = runGit(ctx.workspaceRoot, ctx.tempRoot, ['symbolic-ref', '--short', 'HEAD']).trim() || '(detached)';
  } catch {}
  try {
    const out = runGit(ctx.workspaceRoot, ctx.tempRoot, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']).trim().split(/\r?\n/);
    return { isGit: true, hasHead: Boolean(out[0]), branch: out[1] || branch, commit: out[0] || null };
  } catch {
    return { isGit: true, hasHead: false, branch, commit: null };
  }
}

async function checkGitWorkspaceAsync(ctx) {
  try {
    const inside = (await runGitAsync(ctx.workspaceRoot, ctx.tempRoot, ['rev-parse', '--is-inside-work-tree'])).trim();
    if (inside !== 'true') return { isGit: false, hasHead: false, branch: null, commit: null };
  } catch (error) {
    return { isGit: false, hasHead: false, branch: null, commit: null, error: error.message };
  }
  let branch = '(unborn)';
  try {
    branch = (await runGitAsync(ctx.workspaceRoot, ctx.tempRoot, ['symbolic-ref', '--short', 'HEAD'])).trim() || '(detached)';
  } catch {}
  try {
    const out = (await runGitAsync(ctx.workspaceRoot, ctx.tempRoot, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])).trim().split(/\r?\n/);
    return { isGit: true, hasHead: Boolean(out[0]), branch: out[1] || branch, commit: out[0] || null };
  } catch {
    return { isGit: true, hasHead: false, branch, commit: null };
  }
}

function presetsDir(ctx) {
  return path.join(ctx.engineRoot, 'presets');
}

export function listPresets(ctx) {
  const dir = presetsDir(ctx);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => {
    const data = readJson(path.join(dir, name));
    return {
      id: name.slice(0, -5),
      name: data.project?.name || name.slice(0, -5),
      stack: data.project?.stack || 'generic',
      adapter: data.orchestrator?.adapter || 'agy'
    };
  });
}

export function loadPresetData(ctx, presetIdOrFile) {
  const candidateFile = path.isAbsolute(presetIdOrFile)
    ? presetIdOrFile
    : path.resolve(ctx.workspaceRoot, presetIdOrFile);
  if (fs.existsSync(candidateFile) && fs.statSync(candidateFile).isFile()) {
    return validateProfileData(ctx, readJson(candidateFile));
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(presetIdOrFile || '')) {
    throw new Error(`Invalid preset identifier or missing file: ${presetIdOrFile}`);
  }
  const builtIn = path.join(presetsDir(ctx), `${presetIdOrFile}.json`);
  if (!fs.existsSync(builtIn)) {
    throw new Error(`Unknown preset: ${presetIdOrFile}`);
  }
  return validateProfileData(ctx, readJson(builtIn));
}

function copyDefaultEvalDataset(ctx, overwrite = false) {
  const src = path.join(ctx.engineRoot, 'datasets', 'memory-core-v1.json');
  const dest = path.join(ctx.harnessDir, 'evals', 'datasets', 'memory-core-v1.json');
  if (!fs.existsSync(src)) return false;
  if (fs.existsSync(dest) && !overwrite) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

export function initWorkspace(ctx, options, flags) {
  if (!fs.existsSync(ctx.workspaceRoot) || !fs.statSync(ctx.workspaceRoot).isDirectory()) {
    throw new Error(`Target repository does not exist: ${ctx.workspaceRoot}`);
  }
  const git = checkGitWorkspace(ctx);
  if (!git.isGit) {
    throw new Error(`Target directory is not a Git repository: ${ctx.workspaceRoot}`);
  }
  if (!git.hasHead && !flags.has('allow-unborn-git')) {
    throw new Error('Target Git repository has no HEAD commit yet (pass --allow-unborn-git to initialize anyway)');
  }

  const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
  const v1HarnessPath = path.join(ctx.harnessDir, 'config', 'harness.json');
  if ((fs.existsSync(profilePath) || fs.existsSync(v1HarnessPath)) && !flags.has('force')) {
    throw new Error('Harness is already initialized here; use config, preset apply, upgrade, or --force');
  }

  const repoFolderName = path.basename(ctx.workspaceRoot);
  const presetName = options.get('preset');
  const base = presetName
    ? loadPresetData(ctx, presetName)
    : createDefaultProfile({
      id: sanitizeSlug(repoFolderName),
      name: repoFolderName || 'Workspace',
      stack: 'generic'
    });

  const profile = structuredClone(base);
  profile.project.id = options.get('id') ? options.get('id').trim() : sanitizeSlug(repoFolderName);
  profile.project.name = options.get('name') ? options.get('name').trim() : (repoFolderName || profile.project.name);
  if (options.get('stack')) profile.project.stack = options.get('stack').trim();
  if (options.get('adapter')) {
    const adapter = options.get('adapter').trim();
    profile.orchestrator.adapter = adapter;
    if (!options.get('executable') && ADAPTER_DEFAULT_EXECUTABLES[adapter]) {
      profile.orchestrator.executable = ADAPTER_DEFAULT_EXECUTABLES[adapter];
    }
  }
  if (options.get('executable')) profile.orchestrator.executable = options.get('executable').trim();
  if (options.has('model')) {
    const rawModel = options.get('model').trim();
    profile.orchestrator.model = !rawModel || rawModel === 'null' ? null : rawModel;
  }
  if (options.get('exclude')) profile.governance.git_exclude_mode = options.get('exclude').trim();

  validateProfileData(ctx, profile);
  const hookFormatOpt = options.get('hook-format') || null;
  if (flags.has('with-hooks') || hookFormatOpt) {
    resolveHookFormat(profile, hookFormatOpt);
  }
  ensureRepoDirs(ctx, profile.memory.paths);
  atomicWriteJson(profilePath, profile);
  const excludeResult = applyGitExclude(ctx.workspaceRoot, profile.governance.git_exclude_mode);
  const datasetCopied = flags.has('no-eval-dataset') ? false : copyDefaultEvalDataset(ctx, false);
  const hookResult = flags.has('with-hooks')
    ? installHooks(ctx, { format: hookFormatOpt, dryRun: false })
    : null;

  return {
    initialized: true,
    target: ctx.workspaceRoot,
    profile_path: '.harness/config/profile.json',
    preset: presetName || null,
    git_exclude: excludeResult,
    eval_dataset_seeded: datasetCopied,
    hooks: hookResult,
    profile
  };
}

function parseConfigValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (
    (raw.startsWith('[') && raw.endsWith(']')) ||
    (raw.startsWith('{') && raw.endsWith('}')) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function readDotted(obj, dottedPath) {
  const parts = dottedPath.split('.').filter(Boolean);
  if (!parts.length) throw new Error('Config path cannot be empty');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) {
      throw new Error(`Unknown config path: ${dottedPath}`);
    }
    cur = cur[part];
  }
  return cur;
}

function writeDotted(obj, dottedPath, value) {
  const parts = dottedPath.split('.').filter(Boolean);
  if (!parts.length) throw new Error('Config path cannot be empty');
  if (parts.some(p => ['__proto__', 'constructor', 'prototype'].includes(p))) {
    throw new Error(`Forbidden config key in path: ${dottedPath}`);
  }
  if (dottedPath === 'schema_version') {
    throw new Error('schema_version is managed by HarnessEngine upgrade');
  }
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (cur[part] === undefined) cur[part] = {};
    if (cur[part] === null || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
      throw new Error(`Cannot traverse non-object at ${parts.slice(0, i + 1).join('.')}`);
    }
    cur = cur[part];
  }
  cur[parts.at(-1)] = value;
}

function requireV2ProfileFile(ctx) {
  const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
  if (!fs.existsSync(profilePath)) {
    const v1 = path.join(ctx.harnessDir, 'config', 'harness.json');
    if (fs.existsSync(v1)) {
      throw new Error('Workspace uses v1 config (harness.json). Run "harness-engine upgrade --target <repo> --to-v2" first.');
    }
    throw new Error(`Missing ${profilePath}. Run "harness-engine init --target <repo>" first.`);
  }
  return { profilePath, profile: stripProfileMetadata(loadProfile(ctx)) };
}

export function configCommand(subcommand, ctx, options, positionals) {
  const { profilePath, profile } = requireV2ProfileFile(ctx);
  if (subcommand === 'list') {
    return profile;
  }
  const keyPath = options.get('path') || positionals[0];
  if (!keyPath) throw new Error('Missing config path (e.g. orchestrator.model)');

  if (subcommand === 'get') {
    return { path: keyPath, value: readDotted(profile, keyPath) };
  }

  const rawValue = options.has('value') ? options.get('value') : positionals[1];
  if (typeof rawValue !== 'string') {
    throw new Error('Missing config value');
  }
  const updated = structuredClone(profile);

  if (subcommand === 'set') {
    const parsed = parseConfigValue(rawValue);
    writeDotted(updated, keyPath, parsed);
    validateProfileData(ctx, updated);
    atomicWriteJson(profilePath, updated);
    return { updated: true, path: keyPath, value: readDotted(updated, keyPath) };
  }

  if (subcommand === 'add' || subcommand === 'remove') {
    const parsedItem = parseConfigValue(rawValue);
    let currentArray;
    try {
      currentArray = readDotted(updated, keyPath);
    } catch {
      if (subcommand === 'add') {
        writeDotted(updated, keyPath, []);
        currentArray = readDotted(updated, keyPath);
      } else {
        throw new Error(`Unknown config path: ${keyPath}`);
      }
    }
    if (!Array.isArray(currentArray)) {
      throw new Error(`Config path ${keyPath} is not an array`);
    }
    if (subcommand === 'add') {
      if (!currentArray.includes(parsedItem)) currentArray.push(parsedItem);
    } else {
      const next = currentArray.filter(item => item !== parsedItem);
      writeDotted(updated, keyPath, next);
    }
    validateProfileData(ctx, updated);
    atomicWriteJson(profilePath, updated);
    return { updated: true, path: keyPath, value: readDotted(updated, keyPath) };
  }

  throw new Error(`Unknown config subcommand: ${subcommand}`);
}

export function presetCommand(subcommand, ctx, options, flags, positionals) {
  if (subcommand === 'list') {
    return { presets: listPresets(ctx) };
  }
  if (subcommand === 'show') {
    const id = options.get('preset') || positionals[0];
    if (!id) throw new Error('Missing --preset <id>');
    return loadPresetData(ctx, id);
  }
  if (subcommand === 'export') {
    const profile = stripProfileMetadata(loadProfile(ctx));
    validateProfileData(ctx, profile);
    const outFile = options.get('out');
    if (outFile) {
      const absOut = path.isAbsolute(outFile) ? outFile : path.resolve(ctx.workspaceRoot, outFile);
      atomicWriteJson(absOut, profile);
      return { exported: true, out_path: absOut, project_id: profile.project.id };
    }
    return profile;
  }
  if (subcommand === 'apply') {
    const presetRef = options.get('preset') || positionals[0];
    if (!presetRef) throw new Error('Missing --preset <id|file>');
    const presetData = loadPresetData(ctx, presetRef);
    const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
    const existing = fs.existsSync(profilePath) ? stripProfileMetadata(loadProfile(ctx)) : null;
    const next = structuredClone(presetData);
    if (existing && !flags.has('overwrite-project')) {
      next.project.id = existing.project.id;
      next.project.name = existing.project.name;
    }
    validateProfileData(ctx, next);
    ensureRepoDirs(ctx, next.memory.paths);
    atomicWriteJson(profilePath, next);
    return {
      applied: true,
      preset: presetRef,
      profile_path: '.harness/config/profile.json',
      project: next.project
    };
  }
  throw new Error(`Unknown preset subcommand: ${subcommand}`);
}

function checkGitExcludeConfigured(workspaceRoot, mode) {
  if (mode === 'none') return { status: 'PASS', detail: 'git_exclude_mode is none' };
  const target = mode === 'info_exclude'
    ? path.join(workspaceRoot, '.git', 'info', 'exclude')
    : path.join(workspaceRoot, '.gitignore');
  if (!fs.existsSync(target)) {
    return { status: 'WARN', detail: `Exclude file does not exist: ${path.relative(workspaceRoot, target).replaceAll('\\', '/')}` };
  }
  const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).map(line => line.trim());
  const ok = lines.some(line => line === '/.harness/' || line === '.harness/' || line === '.harness');
  return ok
    ? { status: 'PASS', detail: `.harness excluded via ${mode}` }
    : { status: 'WARN', detail: `.harness entry missing in ${path.relative(workspaceRoot, target).replaceAll('\\', '/')}` };
}

function inspectMemoryEvidence(ctx, profile) {
  const missingApproved = [];
  const missingCandidates = [];
  const scanBucket = (relDir, target) => {
    const dir = resolveLocalHarnessPath(ctx, relDir, relDir);
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
      try {
        const record = readJson(path.join(dir, file));
        if (record.status === 'deprecated') continue;
        for (const ev of record.evidence || []) {
          try {
            resolveEvidenceFile(ctx.workspaceRoot, ev.ref);
          } catch {
            target.push({ file, ref: ev.ref });
          }
        }
      } catch {
        target.push({ file, error: 'malformed JSON' });
      }
    }
  };
  scanBucket(profile.memory.paths.lessons_approved, missingApproved);
  scanBucket(profile.memory.paths.lesson_candidates, missingCandidates);
  return { missingApproved, missingCandidates };
}

function inspectRuntimeState(ctx, profile) {
  const lockDir = path.join(ctx.orchestratorDir, '.lock');
  let lockIssue = null;
  if (fs.existsSync(lockDir)) {
    const ownerFile = path.join(lockDir, 'owner.json');
    let pidInfo = 'unknown PID';
    if (fs.existsSync(ownerFile)) {
      try {
        const owner = readJson(ownerFile);
        pidInfo = `PID ${owner.pid}`;
      } catch {}
    }
    lockIssue = `Active/stale orchestrator lock present (${pidInfo})`;
  }

  const activeRuns = [];
  const runsDir = resolveLocalHarnessPath(ctx, profile.memory.paths.runs, 'runs');
  if (fs.existsSync(runsDir)) {
    for (const file of fs.readdirSync(runsDir).filter(name => name.endsWith('.json'))) {
      try {
        const run = readJson(path.join(runsDir, file));
        if (run.status === 'IN_PROGRESS') activeRuns.push(file);
      } catch {}
    }
  }

  const blockedOrActiveTasks = [];
  const tasksDir = path.join(ctx.orchestratorDir, 'tasks');
  if (fs.existsSync(tasksDir)) {
    for (const file of fs.readdirSync(tasksDir).filter(name => name.endsWith('.json'))) {
      try {
        const task = readJson(path.join(tasksDir, file));
        if (['IN_PROGRESS', 'BLOCKED'].includes(task.status)) {
          blockedOrActiveTasks.push({ file, status: task.status });
        }
      } catch {}
    }
  }
  return { lockIssue, activeRuns, blockedOrActiveTasks };
}

export function summarizeDoctorChecks(workspaceRoot, checks) {
  const hasFail = checks.some(c => c.status === 'FAIL');
  const hasWarn = checks.some(c => c.status === 'WARN');
  return {
    target: workspaceRoot,
    healthy: !hasFail,
    status: hasFail ? 'FAIL' : (hasWarn ? 'WARN' : 'PASS'),
    checks
  };
}

export async function probeWorkspaceAdapter(ctx, profile, { timeoutSeconds = 20, spawnProcess } = {}) {
  try {
    const adapter = getAdapter(profile.orchestrator.adapter);
    const probed = await adapter.probe({
      executable: profile.orchestrator.executable,
      model: profile.orchestrator.model,
      workspaceRoot: ctx.workspaceRoot,
      tempRoot: ctx.tempRoot,
      adapterOptions: profile.orchestrator.adapter_options,
      timeoutSeconds
    }, spawnProcess);
    return {
      name: 'adapter_probe',
      status: probed.ok ? 'PASS' : 'FAIL',
      detail: probed.detail
    };
  } catch (error) {
    return {
      name: 'adapter_probe',
      status: 'FAIL',
      detail: error.message
    };
  }
}

export async function doctorWorkspace(ctx, { skipAdapterProbe = false, probeTimeoutSeconds = 20, spawnProcess } = {}) {
  const checks = [];
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  checks.push({
    name: 'node_version',
    status: nodeMajor >= 18 ? 'PASS' : 'FAIL',
    detail: `Node v${process.versions.node}`
  });

  const git = await checkGitWorkspaceAsync(ctx);
  checks.push({
    name: 'git_workspace',
    status: git.isGit && git.hasHead ? 'PASS' : 'FAIL',
    detail: git.isGit
      ? (git.hasHead ? `branch=${git.branch} head=${git.commit.slice(0, 8)}` : 'Git repo has no HEAD commit')
      : 'Not a Git repository'
  });

  let profile = null;
  try {
    profile = loadProfile(ctx);
    checks.push({
      name: 'config_profile',
      status: 'PASS',
      detail: `Loaded ${profile.source_format} config (project=${profile.project.id}, adapter=${profile.orchestrator.adapter})`
    });
  } catch (error) {
    checks.push({
      name: 'config_profile',
      status: 'FAIL',
      detail: error.message
    });
  }

  if (profile && git.isGit) {
    const excludeCheck = checkGitExcludeConfigured(ctx.workspaceRoot, profile.governance.git_exclude_mode);
    checks.push({ name: 'git_exclude', ...excludeCheck });

    const runtime = inspectRuntimeState(ctx, profile);
    let runtimeStatus = 'PASS';
    const runtimeDetails = [];
    if (runtime.lockIssue) {
      runtimeStatus = 'FAIL';
      runtimeDetails.push(runtime.lockIssue);
    }
    if (runtime.activeRuns.length) {
      if (runtimeStatus === 'PASS') runtimeStatus = 'WARN';
      runtimeDetails.push(`${runtime.activeRuns.length} IN_PROGRESS run(s)`);
    }
    if (runtime.blockedOrActiveTasks.length) {
      if (runtimeStatus === 'PASS') runtimeStatus = 'WARN';
      runtimeDetails.push(`${runtime.blockedOrActiveTasks.length} IN_PROGRESS/BLOCKED task(s)`);
    }
    checks.push({
      name: 'runtime_state',
      status: runtimeStatus,
      detail: runtimeDetails.length ? runtimeDetails.join('; ') : 'No locks, stuck tasks, or open runs'
    });

    const ev = inspectMemoryEvidence(ctx, profile);
    const evIssues = ev.missingApproved.length + ev.missingCandidates.length;
    checks.push({
      name: 'memory_evidence',
      status: evIssues > 0 ? 'WARN' : 'PASS',
      detail: evIssues > 0
        ? `Missing/malformed evidence refs: ${ev.missingApproved.length} approved, ${ev.missingCandidates.length} candidate`
        : 'All active approved and candidate evidence paths exist'
    });

    if (!skipAdapterProbe) {
      checks.push(await probeWorkspaceAdapter(ctx, profile, { timeoutSeconds: probeTimeoutSeconds, spawnProcess }));
    }
  }

  return summarizeDoctorChecks(ctx.workspaceRoot, checks);
}

export function upgradeWorkspace(ctx, flags) {
  const dryRun = flags.has('dry-run');
  const toV2 = flags.has('to-v2');
  const current = loadProfile(ctx);

  if (current.source_format === 'v1' && !toV2) {
    return {
      upgraded: false,
      source_format: 'v1',
      action_required: 'Workspace is using v1 config (harness.json). Re-run with --to-v2 to generate profile.json (v1 files will be backed up and preserved).'
    };
  }

  const cleanNext = stripProfileMetadata(current);
  validateProfileData(ctx, cleanNext);
  const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
  const datasetPath = path.join(ctx.harnessDir, 'evals', 'datasets', 'memory-core-v1.json');
  const missingDataset = !fs.existsSync(datasetPath);

  if (dryRun) {
    return {
      mode: 'dry-run',
      source_format: current.source_format,
      will_write_profile: true,
      will_backup_v1: current.source_format === 'v1',
      will_seed_eval_dataset: missingDataset
    };
  }

  let backupDir = null;
  if (current.source_format === 'v1') {
    const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
    backupDir = path.join(ctx.harnessDir, 'archive', `config-backup-${stamp}`);
    fs.mkdirSync(backupDir, { recursive: true });
    for (const srcFile of [
      path.join(ctx.harnessDir, 'config', 'harness.json'),
      path.join(ctx.orchestratorDir, 'config.json')
    ]) {
      if (fs.existsSync(srcFile)) {
        fs.copyFileSync(srcFile, path.join(backupDir, path.basename(srcFile)));
      }
    }
  }

  const createdDirs = ensureRepoDirs(ctx, cleanNext.memory.paths);
  atomicWriteJson(profilePath, cleanNext);
  const datasetSeeded = copyDefaultEvalDataset(ctx, false);

  return {
    upgraded: true,
    migrated_from: current.source_format,
    profile_path: '.harness/config/profile.json',
    backup_directory: backupDir ? path.relative(ctx.workspaceRoot, backupDir).replaceAll('\\', '/') : null,
    created_dirs: createdDirs,
    eval_dataset_seeded: datasetSeeded
  };
}

function removeGitExcludePatterns(workspaceRoot, patterns, dryRun) {
  const targets = [
    path.join(workspaceRoot, '.git', 'info', 'exclude'),
    path.join(workspaceRoot, '.gitignore')
  ];
  const patternSet = new Set(patterns.map(normalizeExcludePattern).filter(Boolean));
  const cleaned = [];
  for (const filePath of targets) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    const removed = [];
    const kept = [];
    for (const line of lines) {
      const trimmed = line.trim();
      const normalized = trimmed ? normalizeExcludePattern(trimmed) : '';
      if (trimmed && patternSet.has(normalized)) {
        removed.push(trimmed);
      } else {
        kept.push(line);
      }
    }
    if (!removed.length) continue;
    if (!dryRun) {
      const hasTrailingNewline = raw.endsWith('\n');
      const next = kept.join(eol);
      fs.writeFileSync(filePath, hasTrailingNewline && !next.endsWith(eol) ? `${next}${eol}` : next, 'utf8');
    }
    cleaned.push({
      path: path.relative(workspaceRoot, filePath).replaceAll('\\', '/'),
      removed_entries: removed
    });
  }
  return cleaned;
}

/**
 * Removes HarnessEngine workspace artifacts safely (dry-run by default; requires apply=true to mutate).
 */
export function uninstallWorkspace(
  ctx,
  { apply = false, keepHarness = false, keepHooks = false, keepExclude = false } = {}
) {
  if (!fs.existsSync(ctx.workspaceRoot) || !fs.statSync(ctx.workspaceRoot).isDirectory()) {
    throw new Error(`Target repository does not exist: ${ctx.workspaceRoot}`);
  }
  const dryRun = !apply;
  const harnessExists = fs.existsSync(ctx.harnessDir);
  const lockDir = path.join(ctx.orchestratorDir, '.lock');
  if (!keepHarness && harnessExists && fs.existsSync(lockDir)) {
    throw new Error('Refusing to remove .harness while orchestrator lock exists; inspect/recover lock first');
  }

  let rulesFile = null;
  if (harnessExists) {
    try {
      rulesFile = loadProfile(ctx).governance?.rules_file || null;
    } catch {}
  }

  const hookActions = keepHooks
    ? []
    : removeManagedHooks(ctx, { dryRun, extraRulesFile: rulesFile });

  const excludePatterns = [];
  if (!keepExclude) {
    if (!keepHarness) excludePatterns.push('/.harness/');
    if (!keepHooks) {
      excludePatterns.push(...KNOWN_HOOK_EXCLUDE_PATTERNS);
      if (rulesFile) excludePatterns.push(`/${String(rulesFile).replaceAll('\\', '/')}`);
    }
  }
  const excludeActions = excludePatterns.length
    ? removeGitExcludePatterns(ctx.workspaceRoot, excludePatterns, dryRun)
    : [];

  let harnessRemoved = false;
  if (!keepHarness && harnessExists) {
    if (!dryRun) {
      safeRemoveDir(ctx.harnessDir);
    }
    harnessRemoved = true;
  }

  return {
    mode: dryRun ? 'dry-run' : 'apply',
    target: ctx.workspaceRoot,
    harness_dir: !keepHarness && harnessExists
      ? { target_path: '.harness/', action: dryRun ? 'would_delete' : 'delete', removed: harnessRemoved }
      : { target_path: '.harness/', action: keepHarness ? 'kept' : 'absent', removed: false },
    hooks: hookActions,
    git_exclude: excludeActions
  };
}
