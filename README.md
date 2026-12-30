# HarnessEngine (`harness-engine`)

Standalone local-first Harness Core Engine & Configurator CLI for managing execution runs, memory lessons, isolated evals, runtime archiving, and scoped multi-agent task orchestration across multiple repositories.

## Requirements

- Node.js `>= 18` (zero external npm dependencies)
- Git repository with a `HEAD` commit (or pass `--allow-unborn-git` on `init`)
- Optional agent CLI on `PATH`: `agy`, `claude`, `codex`, or any project wrapper via `custom-cli`

## Global CLI Link & Uninstall

```powershell
# Link globally from source
cd C:\Code\HarnessEngine
npm link
harness-engine help

# Remove global CLI link from this machine
npm unlink -g harness-engine
```

## Quick Start for a New Repository

```powershell
# Interactive multi-agent setup wizard (Codex, Agy, Claude, Cursor, Custom CLI)
# - Defaults orchestrator.model to null (uses the active model of your Agent CLI)
# - Installs the 3-skill suite (.agents/skills/harness-plan, harness-implement, harness-orchestrator)
# - Optionally excludes generated hook/skill files from Git via .git/info/exclude or .gitignore
harness-engine setup --target C:\Code\MyService

# Or non-interactive init from a preset (generic, dotnet-clean, node-service, modular-dss)
harness-engine init --target C:\Code\MyService --preset node-service

# Install managed Harness rules, skills, and Claude workspace configs
harness-engine hooks install --target C:\Code\MyService --format agents,codex-skills
harness-engine hooks install --target C:\Code\MyService --format agents,claude-combined,claude-settings,claude-commands

# Adjust per-repo settings safely via schema-validated CLI commands
harness-engine config set --target C:\Code\MyService orchestrator.adapter claude
harness-engine config set --target C:\Code\MyService orchestrator.model sonnet
harness-engine config set --target C:\Code\MyService orchestrator.model null
harness-engine config add --target C:\Code\MyService project.modules Billing

# Verify workspace health & agent CLI probe
harness-engine doctor --target C:\Code\MyService
```

## Available Hook / Skill Formats

- `agents`: managed workflow block in `AGENTS.md` (or configured `governance.rules_file`).
- `codex-skills`: 3 specialized skills under `.agents/skills/` (`harness-plan`, `harness-implement`, `harness-orchestrator`).
- `codex-skill`: single legacy workflow skill wrapper (`.agents/skills/harness-workflow/SKILL.md`).
- `claude`: standalone managed block in `CLAUDE.md`.
- `claude-combined`: `CLAUDE.md` importing `@AGENTS.md` plus Claude safety boundaries.
- `claude-settings`: safe non-destructive merge into `.claude/settings.local.json`.
- `claude-commands`: slash commands under `.claude/commands/` (`harness-plan.md`, `harness-implement.md`, `harness-verify.md`).
- `cursor`: always-apply rule file at `.cursor/rules/harness.mdc`.

## Available Presets

- `generic`: minimal generic repository setup (`AGENTS.md`, `env_optional`, `model: null`, `docs/<feature>/`).
- `dotnet-clean`: general .NET Clean Architecture layout (`AGENTS.md`, `model: null`, protects `.github/`).
- `node-service`: Node.js/TypeScript layout (`AGENTS.md`, `model: null`, `specs/<feature>/spec.md`, protects `.github/` and `.claude/`).
- `modular-dss`: Modular DSS conventions (`CODEX_THREAD_ID`, 2 Markdown deliverables, legacy archive cleanup targets).

## Daily Runtime Commands

```powershell
harness-engine memory retrieve --target . --task "Implement billing retry" --module Billing
harness-engine memory run-start --target . --title "Billing retry" --source specification --scope Billing
harness-engine eval run --target . --dataset memory-core-v1
harness-engine archive --target . [--apply]
harness-engine orchestrator create --target . --file .harness/orchestrator/requests/req.json
harness-engine orchestrator dispatch --target . --id <task-id> --context-approval "<ref>"
```

## Upgrading Legacy v1 Workspaces

Repositories using v1 `.harness/config/harness.json` + `.harness/orchestrator/config.json` continue to work via automatic v1 compatibility fallback. To generate `.harness/config/profile.json` v2 (while backing up and preserving v1 files):

```powershell
harness-engine upgrade --target C:\Code\LegacyRepo --to-v2 --dry-run
harness-engine upgrade --target C:\Code\LegacyRepo --to-v2
```

## Removing Harness From a Repository

`uninstall` runs in dry-run preview mode by default and requires `--apply` to mutate files. It strips only Harness-managed marker blocks and permission entries while preserving user content in `AGENTS.md`, `CLAUDE.md`, `.claude/settings.local.json`, and unrelated skills/commands.

```powershell
# Preview what would be removed
harness-engine uninstall --target C:\Code\MyService

# Apply full removal (.harness/, managed hooks/skills/commands, and Harness exclude entries)
harness-engine uninstall --target C:\Code\MyService --apply

# Remove hooks/skills only while preserving .harness/ runs and approved memory
harness-engine uninstall --target C:\Code\MyService --apply --keep-harness

# Remove .harness/ only while keeping repo rules/skills
harness-engine uninstall --target C:\Code\MyService --apply --keep-hooks
```

## Tests

```powershell
npm test
```
