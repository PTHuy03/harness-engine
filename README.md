# HarnessEngine (`harness-engine`)

Standalone local-first Harness Core Engine & Configurator CLI for managing execution runs, memory lessons, isolated evals, runtime archiving, and scoped multi-agent task orchestration across multiple repositories.

## Requirements

- Node.js `>= 18` (zero external npm dependencies)
- Git repository with a `HEAD` commit (or pass `--allow-unborn-git` on `init`)
- Optional agent CLI on `PATH`: `agy`, `claude`, `codex`, or any project wrapper via `custom-cli`

## Global CLI Link

```powershell
cd C:\Code\HarnessEngine
npm link
harness-engine help
```

## Quick Start for a New Repository

```powershell
# Interactive multi-agent setup wizard (supports multi-select for Codex, Agy, Claude, Cursor)
harness-engine setup --target C:\Code\MyService

# Or non-interactive init from a preset (generic, dotnet-clean, node-service, modular-dss)
harness-engine init --target C:\Code\MyService --preset node-service

# Optional: also install managed Harness workflow snippet into AGENTS.md / CLAUDE.md / .claude / skill
harness-engine init --target C:\Code\MyService --preset node-service --with-hooks
harness-engine hooks install --target C:\Code\MyService --format agents,claude-combined,claude-settings,claude-commands

# 2. Adjust per-repo settings safely via schema-validated CLI commands
harness-engine config set --target C:\Code\MyService orchestrator.adapter claude
harness-engine config set --target C:\Code\MyService orchestrator.model sonnet
harness-engine config add --target C:\Code\MyService project.modules Billing

# 3. Verify workspace health & agent CLI probe
harness-engine doctor --target C:\Code\MyService
```

## Available Presets

- `generic`: minimal generic repository setup (`AGENTS.md`, `env_optional`, `docs/<feature>/`).
- `dotnet-clean`: general .NET Clean Architecture layout (`AGENTS.md`, protects `.github/`).
- `node-service`: Node.js/TypeScript layout (`AGENTS.md`, `specs/<feature>/spec.md`, protects `.github/` and `.claude/`).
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

## Tests

```powershell
npm test
```
