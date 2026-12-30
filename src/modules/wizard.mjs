import fs from 'node:fs';
import path from 'node:path';
import { createPrompter, runWithProgress } from '../core/prompter.mjs';
import { validateProfileData } from '../core/config-loader.mjs';
import { atomicWriteJson } from '../core/fs-safe.mjs';
import {
  applyGitExclude,
  doctorWorkspace,
  initWorkspace,
  loadPresetData,
  probeWorkspaceAdapter,
  summarizeDoctorChecks
} from './configurator.mjs';
import { collectHookGitExcludePatterns, installMultipleHooks } from './hooks.mjs';

const AGENT_CHOICES = [
  { value: 'codex', label: 'Codex CLI', description: 'OpenAI Codex CLI & AGENTS.md / .agents/skills' },
  { value: 'agy', label: 'Antigravity (agy)', description: 'Google Antigravity CLI (stream-json)' },
  { value: 'claude', label: 'Claude Code', description: 'Anthropic Claude CLI (CLAUDE.md & .claude/)' },
  { value: 'cursor', label: 'Cursor', description: 'Cursor IDE (.cursor/rules/harness.mdc)' },
  { value: 'custom-cli', label: 'Custom CLI', description: 'Custom JSON stdin/stdout wrapper CLI' }
];

function sanitizeSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'workspace';
}

export async function runInteractiveSetup(
  ctx,
  { flags = new Set(), input = process.stdin, output = process.stdout, plain = false, skipDoctor = false } = {}
) {
  if (!fs.existsSync(ctx.workspaceRoot) || !fs.statSync(ctx.workspaceRoot).isDirectory()) {
    throw new Error(`Target repository does not exist: ${ctx.workspaceRoot}`);
  }
  const prompter = createPrompter({ input, output, plain });
  try {
    output.write(`\nHarnessEngine Setup — ${ctx.workspaceRoot}\n\n`);
    const profilePath = path.join(ctx.harnessDir, 'config', 'profile.json');
    const v1Path = path.join(ctx.harnessDir, 'config', 'harness.json');
    const alreadyExists = fs.existsSync(profilePath) || fs.existsSync(v1Path);
    if (alreadyExists && !flags.has('force')) {
      const overwrite = await prompter.confirm(
        `Harness configuration already exists at ${ctx.workspaceRoot}. Reconfigure and overwrite profile.json?`,
        false
      );
      if (!overwrite) {
        return { cancelled: true, reason: 'Existing configuration preserved' };
      }
    }

    const presetId = await prompter.selectOne(
      'Step 1/6 — Choose project preset:',
      [
        { value: 'dotnet-clean', label: 'dotnet-clean', description: '.NET Clean Architecture' },
        { value: 'node-service', label: 'node-service', description: 'Node.js / TypeScript Service' },
        { value: 'generic', label: 'generic', description: 'Minimal generic repository' },
        { value: 'modular-dss', label: 'modular-dss', description: 'Modular DSS conventions' }
      ],
      'dotnet-clean'
    );

    const baseProfile = structuredClone(loadPresetData(ctx, presetId));
    const folderName = path.basename(ctx.workspaceRoot) || 'workspace';

    output.write('Step 2/6 — Project Settings (press Enter to keep [default]):\n');
    const projectId = sanitizeSlug(await prompter.textInput('  Project ID (slug: a-z, 0-9, -)', sanitizeSlug(folderName)));
    const projectName = await prompter.textInput('  Project Display Name', folderName);
    const modulesRaw = await prompter.textInput(
      '  Allowed module names (comma-separated)',
      baseProfile.project.modules.join(', '),
      { emptyHint: 'unrestricted' }
    );
    const modules = modulesRaw.split(',').map(s => s.trim()).filter(Boolean);
    output.write('\n');

    const selectedAgents = await prompter.multiSelect(
      'Step 3/6 — Select the AI Agents used in this repository:',
      AGENT_CHOICES,
      ['codex', 'agy'],
      { minSelected: 1 }
    );

    const runnerCapable = selectedAgents.filter(a => ['agy', 'claude', 'codex', 'custom-cli'].includes(a));
    const primaryAdapter = runnerCapable.length === 1
      ? runnerCapable[0]
      : (runnerCapable.length > 1
          ? await prompter.selectOne(
              'Step 4/6 — Choose primary orchestrator adapter:',
              runnerCapable.map(id => ({ value: id, label: id })),
              runnerCapable.includes('agy') ? 'agy' : runnerCapable[0]
            )
          : 'agy');

    let executable = primaryAdapter === 'custom-cli'
      ? await prompter.textInput('Custom CLI executable command/path', '')
      : primaryAdapter;
    const modelRaw = await prompter.textInput(
      `Model override for ${primaryAdapter}`,
      '',
      { emptyHint: `${primaryAdapter} active model` }
    );
    const model = modelRaw.trim() && modelRaw.trim() !== 'null' ? modelRaw.trim() : null;

    const usesClaude = selectedAgents.includes('claude');
    const usesCodex = selectedAgents.includes('codex');
    const usesCursor = selectedAgents.includes('cursor');
    const codexOnly = usesCodex && selectedAgents.length === 1;

    const defaultSessionMode = codexOnly ? 'env_required' : 'env_optional';
    const sessionMode = await prompter.selectOne(
      'Session thread binding mode:',
      [
        { value: 'env_optional', label: 'env_optional', description: 'Recommended for Claude/multi-agent (uses CODEX_THREAD_ID when present, standalone otherwise)' },
        { value: 'env_required', label: 'env_required', description: 'Strict Codex thread ownership (requires CODEX_THREAD_ID)' },
        { value: 'none', label: 'none', description: 'No session ownership check' }
      ],
      defaultSessionMode
    );

    let rulesFile = baseProfile.governance.rules_file || 'AGENTS.md';
    let claudeRuleStrategy = null;
    let claudeExtraFormats = [];
    if (usesClaude) {
      if (usesCodex || selectedAgents.includes('agy')) {
        claudeRuleStrategy = await prompter.selectOne(
          'Claude Rule setup (combined with AGENTS.md or standalone):',
          [
            { value: 'combined', label: 'Combined (Recommended)', description: 'AGENTS.md holds repo rules; CLAUDE.md imports @AGENTS.md' },
            { value: 'standalone', label: 'Standalone CLAUDE.md', description: 'Set CLAUDE.md as primary governance rules file' }
          ],
          'combined'
        );
      } else {
        claudeRuleStrategy = await prompter.selectOne(
          'Claude Rule setup:',
          [
            { value: 'standalone', label: 'Standalone CLAUDE.md', description: 'Use CLAUDE.md directly' },
            { value: 'combined', label: 'Combined (@AGENTS.md)', description: 'Keep AGENTS.md and import via CLAUDE.md' }
          ],
          'standalone'
        );
      }
      if (claudeRuleStrategy === 'standalone') rulesFile = 'CLAUDE.md';
      else rulesFile = 'AGENTS.md';

      claudeExtraFormats = await prompter.multiSelect(
        'Select Claude workspace files to install in .claude/:',
        [
          { value: 'claude-settings', label: '.claude/settings.local.json', description: 'Pre-allow harness-engine CLI & protect approved memory/profile' },
          { value: 'claude-commands', label: '.claude/commands/', description: 'Generate /harness-plan, /harness-implement, /harness-verify' }
        ],
        ['claude-settings', 'claude-commands']
      );
    }

    const protectedChoices = [...new Set([
      ...baseProfile.governance.protected_paths,
      ...(usesClaude ? ['.claude', 'claude.md'] : []),
      ...(usesCursor ? ['.cursor'] : []),
      '.github/',
      'infra/'
    ])].map(p => ({ value: p, label: p }));
    const defaultProtected = [...new Set([
      ...baseProfile.governance.protected_paths,
      ...(usesClaude ? ['.claude', 'claude.md'] : []),
      ...(usesCursor ? ['.cursor'] : [])
    ])];
    const protectedPaths = await prompter.multiSelect(
      'Step 5/6 — Protected paths (never editable by worker agents):',
      protectedChoices,
      defaultProtected,
      { minSelected: 2 }
    );

    const hookChoices = [];
    const defaultHooks = [];
    if (usesCodex || selectedAgents.includes('agy') || claudeRuleStrategy === 'combined' || selectedAgents.length === 0) {
      hookChoices.push({ value: 'agents', label: 'AGENTS.md', description: 'Primary Harness workflow instructions' });
      defaultHooks.push('agents');
    }
    if (usesCodex || selectedAgents.includes('agy')) {
      hookChoices.push({
        value: 'codex-skills',
        label: '.agents/skills/ (harness-plan, harness-implement, harness-orchestrator)',
        description: 'Recommended 3-skill suite for Codex & Antigravity'
      });
      defaultHooks.push('codex-skills');
      hookChoices.push({
        value: 'codex-skill',
        label: '.agents/skills/harness-workflow/SKILL.md',
        description: 'Single workflow wrapper skill'
      });
    }
    if (usesClaude) {
      if (claudeRuleStrategy === 'combined') {
        hookChoices.push({ value: 'claude-combined', label: 'CLAUDE.md (@AGENTS.md)', description: 'Imports AGENTS.md + Harness boundary rules' });
        defaultHooks.push('claude-combined');
      } else {
        hookChoices.push({ value: 'claude', label: 'CLAUDE.md (standalone)', description: 'Full Harness instructions for Claude Code' });
        defaultHooks.push('claude');
      }
      for (const fmt of claudeExtraFormats) {
        hookChoices.push({ value: fmt, label: fmt, description: 'Claude workspace configuration' });
        defaultHooks.push(fmt);
      }
    }
    if (usesCursor) {
      hookChoices.push({ value: 'cursor', label: '.cursor/rules/harness.mdc', description: 'Cursor alwaysApply rule' });
      defaultHooks.push('cursor');
    }

    const selectedHooks = await prompter.multiSelect(
      'Select governance hooks / skill files to install:',
      hookChoices,
      defaultHooks
    );

    const excludeMode = await prompter.selectOne(
      'Git exclude mode for local .harness/ runtime data:',
      [
        { value: 'info_exclude', label: 'info_exclude', description: 'Keep local-only via .git/info/exclude (Recommended)' },
        { value: 'gitignore', label: 'gitignore', description: 'Add /.harness/ to .gitignore' },
        { value: 'none', label: 'none', description: 'Do not modify Git ignore rules' }
      ],
      'info_exclude'
    );

    const excludeHooks = excludeMode !== 'none' && selectedHooks.length > 0
      ? await prompter.confirm(
          `Also exclude generated hook files (${selectedHooks.join(', ')}) from Git via ${excludeMode}?`,
          false
        )
      : false;

    const finalProfile = structuredClone(baseProfile);
    finalProfile.project = { ...finalProfile.project, id: projectId, name: projectName, modules };
    finalProfile.governance = { rules_file: rulesFile, protected_paths: protectedPaths, git_exclude_mode: excludeMode };
    finalProfile.orchestrator = {
      ...finalProfile.orchestrator,
      adapter: primaryAdapter,
      executable: executable || primaryAdapter,
      model,
      session_binding: { ...finalProfile.orchestrator.session_binding, mode: sessionMode }
    };
    validateProfileData(ctx, finalProfile);

    const hookExcludePatterns = excludeHooks
      ? collectHookGitExcludePatterns(finalProfile, selectedHooks)
      : [];

    output.write(
      `\nStep 6/6 — Setup Preview:\n` +
      `  Target:          ${ctx.workspaceRoot}\n` +
      `  Preset/Stack:    ${presetId} (${finalProfile.project.stack})\n` +
      `  Agents selected: ${selectedAgents.join(', ')}\n` +
      `  Orchestrator:    adapter=${finalProfile.orchestrator.adapter}, model=${finalProfile.orchestrator.model || 'agent-default'}, session=${sessionMode}\n` +
      `  Rules file:      ${rulesFile}${claudeRuleStrategy === 'combined' ? ' + CLAUDE.md (@AGENTS.md)' : ''}\n` +
      `  Hooks to write:  ${selectedHooks.length ? selectedHooks.join(', ') : '(none)'}\n` +
      `  Git exclude:     ${excludeMode}${hookExcludePatterns.length ? ` (.harness/ + ${hookExcludePatterns.join(', ')})` : ''}\n\n`
    );

    const confirmed = await prompter.confirm('Apply this Harness configuration now?', true);
    if (!confirmed) {
      output.write('Setup cancelled. No files were modified.\n');
      return { cancelled: true, reason: 'User cancelled at confirmation step' };
    }

    output.write('\nApplying configuration...\n');
    const isTty = prompter.isTty;

    const initFlags = new Set(flags);
    if (alreadyExists) initFlags.add('force');
    const initOpts = new Map([
      ['preset', presetId],
      ['id', projectId],
      ['name', projectName],
      ['adapter', primaryAdapter],
      ['executable', executable || primaryAdapter],
      ['model', model === null ? 'null' : model],
      ['exclude', excludeMode]
    ]);

    const initResult = await runWithProgress(
      output,
      '[1/4] Initializing .harness workspace & profile',
      () => {
        const res = initWorkspace(ctx, initOpts, initFlags);
        atomicWriteJson(profilePath, finalProfile);
        return res;
      },
      { isTty }
    );

    const hookResult = selectedHooks.length
      ? await runWithProgress(
          output,
          `[2/4] Installing governance hooks (${selectedHooks.join(', ')})`,
          () => installMultipleHooks(ctx, { formats: selectedHooks, dryRun: false }),
          { isTty }
        )
      : (output.write('[2/4] Skipping governance hooks (none selected)\n'), null);

    let gitExcludeResult = initResult.git_exclude;
    if (hookExcludePatterns.length) {
      const hookExRes = applyGitExclude(ctx.workspaceRoot, excludeMode, hookExcludePatterns);
      gitExcludeResult = {
        ...initResult.git_exclude,
        updated: initResult.git_exclude.updated || hookExRes.updated,
        added_entries: [...(initResult.git_exclude.added_entries || []), ...(hookExRes.added_entries || [])]
      };
    }

    let doctorReport = null;
    if (skipDoctor) {
      output.write('[3/4] Skipping doctor checks (--skip-doctor)\n');
    } else {
      doctorReport = await runWithProgress(
        output,
        '[3/4] Checking Git, runtime state & memory evidence',
        () => doctorWorkspace(ctx, { skipAdapterProbe: true }),
        { isTty }
      );
      if (flags.has('skip-adapter-probe')) {
        output.write('[4/4] Skipping adapter CLI probe (--skip-adapter-probe)\n');
      } else {
        const probeCheck = await runWithProgress(
          output,
          `[4/4] Probing ${finalProfile.orchestrator.adapter} CLI (${finalProfile.orchestrator.executable})`,
          () => probeWorkspaceAdapter(ctx, finalProfile, { timeoutSeconds: 8 }),
          { isTty }
        );
        doctorReport = summarizeDoctorChecks(ctx.workspaceRoot, [...doctorReport.checks, probeCheck]);
      }
    }

    return {
      initialized: true,
      target: ctx.workspaceRoot,
      agents: selectedAgents,
      profile_path: initResult.profile_path,
      git_exclude: gitExcludeResult,
      hooks: hookResult,
      doctor: doctorReport,
      profile: finalProfile
    };
  } finally {
    prompter.close();
  }
}
