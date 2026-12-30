import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './fs-safe.mjs';
import { relativeRepoPath } from './secret-guard.mjs';
import { resolveLocalHarnessPath, validateWithEngineSchema } from './context.mjs';

export const DEFAULT_MEMORY_PATHS = {
  runs: '.harness/runs',
  checkpoints: '.harness/checkpoints',
  episodic_memory: '.harness/memory/episodic',
  semantic_memory: '.harness/memory/semantic',
  procedural_memory: '.harness/memory/procedural',
  lesson_candidates: '.harness/learning/candidates',
  lessons_approved: '.harness/learning/approved',
  eval_datasets: '.harness/evals/datasets',
  eval_results: '.harness/evals/results'
};

export function createDefaultProfile({ id = 'workspace', name = 'Workspace Harness', stack = 'generic' } = {}) {
  return {
    schema_version: '2.0',
    project: {
      id,
      name,
      stack,
      modules: []
    },
    governance: {
      rules_file: 'AGENTS.md',
      protected_paths: ['.git', '.harness', '.agents', '.codex', '.aws', 'agents.md'],
      git_exclude_mode: 'info_exclude'
    },
    orchestrator: {
      adapter: 'agy',
      executable: 'agy',
      model: 'gemini-4-neon-high',
      timeout_seconds: 900,
      max_corrective_attempts: 2,
      session_binding: {
        mode: 'env_required',
        env_var: 'CODEX_THREAD_ID'
      },
      plan_policy: {
        scope_template: 'docs/{{feature_id}}/',
        required_deliverables: ['{{feature_id}}.md', '{{feature_id}}-schema.md']
      },
      prompt_vars: {
        plan_skill: '',
        implement_skill: '',
        reference_docs: ''
      },
      adapter_options: {}
    },
    memory: {
      integration_status: 'skill_driven_cli_v1',
      storage_mode: 'local_only',
      paths: { ...DEFAULT_MEMORY_PATHS },
      execution_policy: {
        max_corrective_attempts_per_distinct_failure: 2,
        require_git_baseline_before_edits: true,
        protect_preexisting_changes: true,
        automatic_commit_push_merge_allowed: false,
        automatic_destructive_actions_allowed: false
      },
      memory_policy: {
        max_retrieved_records_per_task: 5,
        reuse_requires_status: 'approved',
        reuse_requires_verification: 'verified',
        require_relevance_to_current_task: true,
        require_evidence_refs: true,
        auto_create_lesson_candidates: true,
        auto_approve_or_promote: false,
        auto_modify_agents_or_skills: false
      },
      record_policy: {
        timestamps: 'UTC_ISO_8601',
        run_files: 'append_by_unique_id_no_overwrite_of_other_runs',
        checkpoint_files: 'update_only_for_current_run_after_git_baseline_validation',
        review_prior_to_manual_lesson_promotion: true,
        no_automatic_deletion: true
      }
    },
    archive: {
      cleanup_targets: [],
      reference_scan_roots: ['.harness']
    }
  };
}

function assertSafeRelativeList(items, label) {
  for (const item of items || []) {
    const normalized = item.endsWith('/') ? item.slice(0, -1) : item;
    try {
      relativeRepoPath(normalized);
    } catch {
      throw new Error(`Unsafe ${label} entry: ${item}`);
    }
  }
}

export function assertSafeProfilePaths(ctx, profile) {
  for (const [key, rel] of Object.entries(profile.memory.paths || {})) {
    resolveLocalHarnessPath(ctx, rel, key);
  }
  assertSafeRelativeList(profile.governance?.protected_paths, 'governance.protected_paths');
  assertSafeRelativeList(profile.archive?.cleanup_targets, 'archive.cleanup_targets');
  assertSafeRelativeList(profile.archive?.reference_scan_roots, 'archive.reference_scan_roots');
}

export function stripProfileMetadata(profile) {
  const { source_format, reported_schema_version, has_orchestrator_config, ...clean } = profile;
  return clean;
}

export function validateProfileData(ctx, raw) {
  const clean = stripProfileMetadata(raw);
  validateWithEngineSchema(ctx, clean, 'profile');
  assertSafeProfilePaths(ctx, clean);
  return clean;
}

function normalizeV2Profile(ctx, raw) {
  validateWithEngineSchema(ctx, raw, 'profile');
  const defaults = createDefaultProfile({
    id: raw.project.id,
    name: raw.project.name,
    stack: raw.project.stack
  });
  const normalized = {
    ...raw,
    orchestrator: {
      ...raw.orchestrator,
      prompt_vars: { ...defaults.orchestrator.prompt_vars, ...(raw.orchestrator.prompt_vars || {}) },
      adapter_options: { ...(raw.orchestrator.adapter_options || {}) }
    },
    memory: {
      ...raw.memory,
      execution_policy: {
        ...defaults.memory.execution_policy,
        ...raw.memory.execution_policy
      },
      memory_policy: {
        ...defaults.memory.memory_policy,
        ...raw.memory.memory_policy
      },
      record_policy: {
        ...defaults.memory.record_policy,
        ...(raw.memory.record_policy || {})
      }
    },
    archive: raw.archive
      ? { ...raw.archive }
      : { ...defaults.archive },
    source_format: 'v2',
    reported_schema_version: raw.schema_version,
    has_orchestrator_config: true
  };
  assertSafeProfilePaths(ctx, normalized);
  return normalized;
}

function mapV1ToNormalizedProfile(ctx, v1Harness, v1Orchestrator, hasOrchestratorConfig) {
  const defaults = createDefaultProfile({
    id: path.basename(ctx.workspaceRoot).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace',
    name: path.basename(ctx.workspaceRoot) || 'Workspace',
    stack: 'dotnet'
  });
  const normalized = {
    schema_version: '2.0',
    project: defaults.project,
    governance: defaults.governance,
    orchestrator: {
      ...defaults.orchestrator,
      executable: v1Orchestrator?.agy_executable || defaults.orchestrator.executable,
      model: v1Orchestrator?.thread_model || defaults.orchestrator.model,
      timeout_seconds: v1Orchestrator?.timeout_seconds ?? defaults.orchestrator.timeout_seconds,
      max_corrective_attempts: v1Orchestrator?.max_corrective_attempts ?? defaults.orchestrator.max_corrective_attempts,
      prompt_vars: {
        plan_skill: '.agents/skills/dss-business-requirement-plan/SKILL.md',
        implement_skill: '.agents/skills/dss-implement-requirement-plan/SKILL.md',
        reference_docs: 'docs/segment-lead-source/'
      }
    },
    memory: {
      integration_status: v1Harness.integration_status || defaults.memory.integration_status,
      storage_mode: v1Harness.storage_mode,
      paths: { ...DEFAULT_MEMORY_PATHS, ...v1Harness.paths },
      execution_policy: {
        ...defaults.memory.execution_policy,
        ...(v1Harness.execution_policy || {})
      },
      memory_policy: {
        ...defaults.memory.memory_policy,
        ...v1Harness.memory_policy
      },
      record_policy: {
        ...defaults.memory.record_policy,
        ...(v1Harness.record_policy || {})
      }
    },
    archive: {
      cleanup_targets: ['ai-check', 'legacy-designers', 'legacy-publish'],
      reference_scan_roots: ['.harness', '.agents', 'docs']
    },
    source_format: 'v1',
    reported_schema_version: v1Harness.schema_version,
    has_orchestrator_config: hasOrchestratorConfig
  };
  assertSafeProfilePaths(ctx, normalized);
  return normalized;
}

/**
 * Loads normalized workspace configuration:
 * 1) Strict v2 .harness/config/profile.json (fail-closed on invalid schema/JSON, never falls back to v1).
 * 2) Compatibility v1 .harness/config/harness.json (+ optional .harness/orchestrator/config.json).
 */
export function loadProfile(ctx, { requireOrchestrator = false } = {}) {
  const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
  if (fs.existsSync(profilePath)) {
    const raw = readJson(profilePath);
    return normalizeV2Profile(ctx, raw);
  }

  const v1HarnessPath = path.join(ctx.harnessDir, 'config', 'harness.json');
  if (fs.existsSync(v1HarnessPath)) {
    const v1Harness = readJson(v1HarnessPath);
    if (v1Harness.schema_version !== '1.0' || v1Harness.storage_mode !== 'local_only') {
      throw new Error('Unexpected configuration: requires schema_version=1.0 and local_only');
    }
    if (!v1Harness.paths || !v1Harness.memory_policy) {
      throw new Error('Incomplete harness configuration');
    }
    const v1OrchestratorPath = path.join(ctx.orchestratorDir, 'config.json');
    const hasOrch = fs.existsSync(v1OrchestratorPath);
    if (!hasOrch && requireOrchestrator) {
      throw new Error(`Missing ${v1OrchestratorPath}`);
    }
    const v1Orchestrator = hasOrch ? readJson(v1OrchestratorPath) : null;
    return mapV1ToNormalizedProfile(ctx, v1Harness, v1Orchestrator, hasOrch);
  }

  throw new Error(
    `Missing Harness configuration (${profilePath} or ${v1HarnessPath}). Run "harness-engine init --target <repo>" first.`
  );
}

/**
 * Loads the workspace profile if present, or returns defaults when uninitialized;
 * still fails closed if any existing config file is malformed.
 */
export function loadOptionalProfile(ctx) {
  const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
  const v1HarnessPath = path.join(ctx.harnessDir, 'config', 'harness.json');
  if (!fs.existsSync(profilePath) && !fs.existsSync(v1HarnessPath)) {
    return {
      ...createDefaultProfile(),
      source_format: 'none',
      reported_schema_version: '2.0',
      has_orchestrator_config: false
    };
  }
  return loadProfile(ctx);
}
