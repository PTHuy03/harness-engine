#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createWorkspaceContext, DEFAULT_ENGINE_ROOT } from '../src/core/context.mjs';
import { formatJson } from '../src/core/fs-safe.mjs';
import { MEMORY_OPTIONS, executeMemoryCommand } from '../src/modules/memory.mjs';
import { ORCHESTRATOR_OPTIONS, executeOrchestratorCommand } from '../src/modules/orchestrator.mjs';
import { EVAL_OPTIONS, executeEvalCommand } from '../src/modules/eval.mjs';
import { ARCHIVE_OPTIONS, archiveRuntimeArtifacts } from '../src/modules/archive.mjs';
import {
  configCommand,
  doctorWorkspace,
  initWorkspace,
  presetCommand,
  uninstallWorkspace,
  upgradeWorkspace
} from '../src/modules/configurator.mjs';
import { installHooks, renderHooks } from '../src/modules/hooks.mjs';
import { runInteractiveSetup } from '../src/modules/wizard.mjs';

const INIT_OPTIONS = {
  values: ['target', 'root', 'preset', 'id', 'name', 'stack', 'adapter', 'executable', 'model', 'exclude', 'hook-format'],
  flags: ['no-eval-dataset', 'allow-unborn-git', 'force', 'with-hooks', 'interactive', 'plain-prompt', 'skip-doctor', 'skip-adapter-probe', 'json']
};

const SETUP_OPTIONS = {
  values: ['target', 'root'],
  flags: ['plain-prompt', 'skip-doctor', 'skip-adapter-probe', 'allow-unborn-git', 'no-eval-dataset', 'force', 'json']
};

const CONFIG_OPTIONS = {
  list: { values: ['target', 'root'], flags: [], allowPositional: false },
  get: { values: ['target', 'root', 'path'], flags: [], allowPositional: true },
  set: { values: ['target', 'root', 'path', 'value'], flags: [], allowPositional: true },
  add: { values: ['target', 'root', 'path', 'value'], flags: [], allowPositional: true },
  remove: { values: ['target', 'root', 'path', 'value'], flags: [], allowPositional: true }
};

const PRESET_OPTIONS = {
  list: { values: ['target', 'root'], flags: [], allowPositional: false },
  show: { values: ['target', 'root', 'preset'], flags: [], allowPositional: true },
  export: { values: ['target', 'root', 'out'], flags: [], allowPositional: false },
  apply: { values: ['target', 'root', 'preset'], flags: ['overwrite-project'], allowPositional: true }
};

const DOCTOR_OPTIONS = {
  values: ['target', 'root'],
  flags: ['strict', 'skip-adapter-probe', 'json']
};

const UPGRADE_OPTIONS = {
  values: ['target', 'root'],
  flags: ['to-v2', 'dry-run']
};

const HOOKS_OPTIONS = {
  render: { values: ['target', 'root', 'format', 'out'], flags: [] },
  install: { values: ['target', 'root', 'format', 'out'], flags: ['dry-run'] }
};

const UNINSTALL_OPTIONS = {
  values: ['target', 'root'],
  flags: ['apply', 'dry-run', 'keep-harness', 'keep-hooks', 'keep-exclude']
};

export function parseCliArguments(argv, definition) {
  const values = new Map();
  const flags = new Set();
  const positionals = [];
  const allowedValues = definition.values || [];
  const allowedFlags = definition.flags || [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      if (!definition.allowPositional) throw new Error('Unexpected argument: --');
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith('--')) {
      if (!definition.allowPositional) throw new Error(`Unexpected argument: ${token}`);
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    if (!key || values.has(key) || flags.has(key)) {
      throw new Error(`Duplicate or empty option --${key}`);
    }
    if (allowedFlags.includes(key)) {
      flags.add(key);
      continue;
    }
    if (!allowedValues.includes(key)) {
      throw new Error(`Unknown option --${key}`);
    }
    if (index + 1 >= argv.length) {
      throw new Error(`Missing value after --${key}`);
    }
    values.set(key, argv[++index]);
  }
  return { values, flags, positionals };
}

function resolveTarget(values) {
  const target = values.get('target');
  const root = values.get('root');
  if (target && root && target !== root) {
    throw new Error('Specify either --target or --root, not different paths');
  }
  return target || root || process.cwd();
}

export function printHelp() {
  process.stdout.write(
    'Harness Engine CLI v0.1.0\n\n' +
    'Usage:\n' +
    '  harness-engine setup [--target <repo>] [--plain-prompt] [--skip-doctor]\n' +
    '  harness-engine init [--target <repo>] [--interactive] [--preset <id>] [--stack <dotnet|node|python|generic>] [--adapter <agy|claude|codex|custom-cli>] [--model <name>]\n' +
    '  harness-engine config <list|get|set|add|remove> [--target <repo>] [<path> <value>]\n' +
    '  harness-engine preset <list|show|export|apply> [--target <repo>] ...\n' +
    '  harness-engine hooks <render|install> [--target <repo>] [--format agents|claude|claude-combined|claude-settings|claude-commands|codex-skill|codex-skills|cursor] [--out <path>] [--dry-run]\n' +
    '  harness-engine doctor [--target <repo>] [--strict]\n' +
    '  harness-engine upgrade [--target <repo>] [--to-v2] [--dry-run]\n' +
    '  harness-engine memory <status|retrieve|run-start|run-checkpoint|run-failure|run-check|run-review|run-finish|run-reconcile|lesson-propose> [--target <repo>] ...\n' +
    '  harness-engine orchestrator <create|revise|dispatch|status|review|recover|finish-run|cancel|adopt|recover-lock> [--target <repo>] ...\n' +
    '  harness-engine eval <list|run|status> [--target <repo>] ...\n' +
    '  harness-engine archive [run] [--apply] [--target <repo>]\n' +
    '  harness-engine uninstall [--target <repo>] [--apply] [--keep-harness] [--keep-hooks] [--keep-exclude]\n' +
    '  harness-engine help\n'
  );
}

function writeInteractiveSetupOutput(result, flags) {
  if (flags.has('json') || !process.stdout.isTTY) {
    process.stdout.write(formatJson(result));
    return;
  }
  if (result?.cancelled) {
    process.stdout.write(`\nCancelled: ${result.reason}\n`);
    return;
  }
  const hookPaths = result?.hooks?.results?.map(item => item.target_path) || [];
  process.stdout.write(
    `\nSetup complete!\n` +
    `  Profile:  ${result.profile_path}\n` +
    `  Agents:   ${(result.agents || []).join(', ')}\n` +
    `  Hooks:    ${hookPaths.length ? hookPaths.join(', ') : '(none)'}\n`
  );
  if (result.doctor) {
    process.stdout.write(`  Doctor:   ${result.doctor.status}\n`);
    for (const check of result.doctor.checks || []) {
      process.stdout.write(`    - [${check.status}] ${check.name}: ${check.detail}\n`);
    }
  }
  process.stdout.write('\n');
}

export async function runCli(argv = process.argv.slice(2), engineRoot = DEFAULT_ENGINE_ROOT) {
  const [namespace = 'help', ...rest] = argv;
  if (namespace === 'help' || namespace === '--help' || namespace === '-h') {
    printHelp();
    return 0;
  }

  if (namespace === 'setup') {
    const { values, flags } = parseCliArguments(rest, SETUP_OPTIONS);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    const result = await runInteractiveSetup(ctx, {
      flags,
      plain: flags.has('plain-prompt'),
      skipDoctor: flags.has('skip-doctor')
    });
    writeInteractiveSetupOutput(result, flags);
    return result?.doctor?.status === 'FAIL' ? 1 : 0;
  }

  if (namespace === 'init') {
    const { values, flags } = parseCliArguments(rest, INIT_OPTIONS);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    if (flags.has('interactive')) {
      const result = await runInteractiveSetup(ctx, {
        flags,
        plain: flags.has('plain-prompt'),
        skipDoctor: flags.has('skip-doctor')
      });
      writeInteractiveSetupOutput(result, flags);
      return result?.doctor?.status === 'FAIL' ? 1 : 0;
    }
    process.stdout.write(formatJson(initWorkspace(ctx, values, flags)));
    return 0;
  }

  if (namespace === 'config') {
    const [subcommand = '', ...items] = rest;
    const definition = CONFIG_OPTIONS[subcommand];
    if (!definition) throw new Error(`Unknown config command: ${subcommand || '(none)'}`);
    const { values, positionals } = parseCliArguments(items, definition);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(configCommand(subcommand, ctx, values, positionals)));
    return 0;
  }

  if (namespace === 'preset') {
    const [subcommand = '', ...items] = rest;
    const definition = PRESET_OPTIONS[subcommand];
    if (!definition) throw new Error(`Unknown preset command: ${subcommand || '(none)'}`);
    const { values, flags, positionals } = parseCliArguments(items, definition);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(presetCommand(subcommand, ctx, values, flags, positionals)));
    return 0;
  }

  if (namespace === 'doctor') {
    const { values, flags } = parseCliArguments(rest, DOCTOR_OPTIONS);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    const report = await doctorWorkspace(ctx, { skipAdapterProbe: flags.has('skip-adapter-probe') });
    process.stdout.write(formatJson(report));
    if (report.status === 'FAIL' || (flags.has('strict') && report.status === 'WARN')) {
      return 1;
    }
    return 0;
  }

  if (namespace === 'upgrade') {
    const { values, flags } = parseCliArguments(rest, UPGRADE_OPTIONS);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(upgradeWorkspace(ctx, flags)));
    return 0;
  }

  if (namespace === 'hooks') {
    const [subcommand = '', ...items] = rest;
    const definition = HOOKS_OPTIONS[subcommand];
    if (!definition) throw new Error(`Unknown hooks command: ${subcommand || '(none)'}`);
    const { values, flags } = parseCliArguments(items, definition);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    const opts = {
      format: values.get('format') || null,
      out: values.get('out') || null,
      dryRun: flags.has('dry-run')
    };
    const output = subcommand === 'render' ? renderHooks(ctx, opts) : installHooks(ctx, opts);
    process.stdout.write(formatJson(output));
    return 0;
  }

  if (namespace === 'memory') {
    const [subcommand = 'help', ...items] = rest;
    const allowed = MEMORY_OPTIONS[subcommand];
    if (!allowed) throw new Error(`Unknown memory command: ${subcommand}`);
    if (subcommand === 'help') {
      printHelp();
      return 0;
    }
    const { values } = parseCliArguments(items, { values: allowed, flags: [] });
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(executeMemoryCommand(subcommand, values, ctx)));
    return 0;
  }

  if (namespace === 'orchestrator') {
    const [subcommand = '', ...items] = rest;
    const definition = ORCHESTRATOR_OPTIONS[subcommand];
    if (!definition) {
      throw new Error(`Unknown orchestrator command: ${subcommand || '(none)'}`);
    }
    const { values, flags } = parseCliArguments(items, definition);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    const output = await executeOrchestratorCommand(subcommand, values, flags, ctx);
    process.stdout.write(formatJson(output));
    if (subcommand === 'dispatch' && ['BLOCKED', 'FAILED'].includes(output?.status)) {
      return 1;
    }
    return 0;
  }

  if (namespace === 'eval') {
    const [subcommand = 'help', ...items] = rest;
    const definition = EVAL_OPTIONS[subcommand];
    if (!definition) throw new Error(`Unknown eval command: ${subcommand}`);
    if (subcommand === 'help') {
      printHelp();
      return 0;
    }
    const { values } = parseCliArguments(items, definition);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(executeEvalCommand(subcommand, values, ctx)));
    return 0;
  }

  if (namespace === 'archive') {
    const items = rest[0] === 'run' ? rest.slice(1) : rest;
    if (items[0] && !items[0].startsWith('--')) {
      throw new Error(`Unknown archive command: ${items[0]}`);
    }
    const { values, flags } = parseCliArguments(items, ARCHIVE_OPTIONS.run);
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    process.stdout.write(formatJson(archiveRuntimeArtifacts(ctx, { apply: flags.has('apply') })));
    return 0;
  }

  if (namespace === 'uninstall') {
    const { values, flags } = parseCliArguments(rest, UNINSTALL_OPTIONS);
    if (flags.has('apply') && flags.has('dry-run')) {
      throw new Error('Specify either --apply or --dry-run, not both');
    }
    const ctx = createWorkspaceContext({ targetRoot: resolveTarget(values), engineRoot });
    const result = uninstallWorkspace(ctx, {
      apply: flags.has('apply'),
      keepHarness: flags.has('keep-harness'),
      keepHooks: flags.has('keep-hooks'),
      keepExclude: flags.has('keep-exclude')
    });
    process.stdout.write(formatJson(result));
    return 0;
  }

  throw new Error(`Unknown command namespace: ${namespace}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  runCli()
    .then(code => { if (code) process.exitCode = code; })
    .catch(error => {
      process.stderr.write(`ERROR: ${error.message}\n`);
      process.exitCode = 1;
    });
}
