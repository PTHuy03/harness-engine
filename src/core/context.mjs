import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from './fs-safe.mjs';
import { validateJsonSchema } from './json-schema.mjs';
import { loadProfile } from './config-loader.mjs';

export const DEFAULT_ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Resolves explicit engineRoot and target workspace paths without relying on module-level singletons.
 */
export function createWorkspaceContext({ targetRoot = process.cwd(), engineRoot = DEFAULT_ENGINE_ROOT } = {}) {
  const resolvedEngine = path.resolve(engineRoot);
  const resolvedWorkspace = path.resolve(targetRoot);
  const harnessDir = path.join(resolvedWorkspace, '.harness');
  return {
    engineRoot: resolvedEngine,
    workspaceRoot: resolvedWorkspace,
    harnessDir,
    orchestratorDir: path.join(harnessDir, 'orchestrator'),
    tempRoot: path.join(harnessDir, 'tmp'),
    schemasDir: path.join(resolvedEngine, 'schemas'),
    promptsDir: path.join(resolvedEngine, 'prompts')
  };
}

/**
 * Resolves a configured local Harness subdirectory inside workspaceRoot/.harness.
 */
export function resolveLocalHarnessPath(ctx, configuredPath, label) {
  if (typeof configuredPath !== 'string' || !configuredPath.replaceAll('\\', '/').startsWith('.harness/')) {
    throw new Error(`Invalid local Harness path for ${label}`);
  }
  const resolved = path.resolve(ctx.workspaceRoot, configuredPath);
  if (!resolved.startsWith(`${ctx.harnessDir}${path.sep}`)) {
    throw new Error(`Unsafe destination: ${resolved}`);
  }
  return resolved;
}

/**
 * Validates a payload against an authoritative schema shipped inside engineRoot/schemas.
 */
export function validateWithEngineSchema(ctx, value, schemaName) {
  const schemaPath = path.join(ctx.schemasDir, `${schemaName}.schema.json`);
  if (!fs.existsSync(schemaPath)) throw new Error(`Missing engine schema: ${schemaPath}`);
  return validateJsonSchema(value, readJson(schemaPath));
}

export { loadProfile };

export function loadHarnessConfig(ctx) {
  const profile = loadProfile(ctx);
  return {
    schema_version: profile.reported_schema_version,
    integration_status: profile.memory.integration_status,
    storage_mode: profile.memory.storage_mode,
    paths: profile.memory.paths,
    execution_policy: profile.memory.execution_policy,
    memory_policy: profile.memory.memory_policy,
    record_policy: profile.memory.record_policy
  };
}

export function loadOrchestratorConfig(ctx) {
  const profile = loadProfile(ctx, { requireOrchestrator: true });
  return {
    protocol_version: '1.0',
    agy_executable: profile.orchestrator.executable,
    thread_model: profile.orchestrator.model,
    timeout_seconds: profile.orchestrator.timeout_seconds,
    max_corrective_attempts: profile.orchestrator.max_corrective_attempts
  };
}
