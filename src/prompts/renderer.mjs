import { relativeRepoPath } from '../core/secret-guard.mjs';

/**
 * Renders {{var}} placeholders and {{#if var}}...{{/if}} blocks from a flat key-value map.
 */
export function renderTemplate(template, vars = {}) {
  let text = String(template || '').replace(
    /\{\{#if\s+([a-zA-Z0-9_]+)\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_, key, inner) => {
      const value = vars[key];
      const truthy = Array.isArray(value) ? value.length > 0 : Boolean(value && String(value).trim());
      return truthy ? inner : '';
    }
  );
  text = text.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => (vars[key] ?? ''));
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Renders a feature-scoped directory prefix from plan_policy.scope_template.
 */
export function renderPlanScopePrefix(scopeTemplate, featureId) {
  const rendered = renderTemplate(scopeTemplate || 'docs/{{feature_id}}/', { feature_id: featureId })
    .replaceAll('\\', '/');
  const trimmed = rendered.endsWith('/') ? rendered.slice(0, -1) : rendered;
  relativeRepoPath(trimmed);
  return `${trimmed}/`;
}

/**
 * Resolves required deliverable file paths relative to the rendered plan scope prefix.
 */
export function resolvePlanDeliverables(scopePrefix, deliverables, featureId) {
  const prefix = scopePrefix.endsWith('/') ? scopePrefix : `${scopePrefix}/`;
  return (deliverables || []).map(item => {
    const rendered = renderTemplate(item, { feature_id: featureId }).replaceAll('\\', '/').replace(/^\/+/, '');
    relativeRepoPath(rendered);
    return `${prefix}${rendered}`;
  });
}

/**
 * Builds template variables for planner/worker/read-only prompts from the workspace profile.
 */
export function buildPromptVars(profile, spec) {
  const scopePrefix = renderPlanScopePrefix(profile.orchestrator.plan_policy.scope_template, spec.feature_id);
  const deliverables = resolvePlanDeliverables(
    scopePrefix,
    profile.orchestrator.plan_policy.required_deliverables,
    spec.feature_id
  );
  return {
    project_id: profile.project.id,
    project_name: profile.project.name,
    project_stack: profile.project.stack,
    rules_file: profile.governance.rules_file,
    feature_id: spec.feature_id,
    module: spec.module,
    plan_scope: scopePrefix,
    required_deliverables: deliverables.join(', '),
    plan_skill: profile.orchestrator.prompt_vars?.plan_skill || '',
    implement_skill: profile.orchestrator.prompt_vars?.implement_skill || '',
    reference_docs: profile.orchestrator.prompt_vars?.reference_docs || ''
  };
}
