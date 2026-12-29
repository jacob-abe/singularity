# Singularity

Electron desktop app for three jobs: supervise agent sessions, provide a unified
session hub, and build local project/repository knowledge for coding agents via MCP.
All features are free. Semantic supervision runs locally via Qwen3-8B on Ollama.

**Doctrine: deterministic detection → LLM adjudication with quoted evidence → abstention.**
Cheap deterministic detectors find *candidates* over structured session data (metadata
timers, generic lexical/threshold cues). Each candidate that needs judgment gets ONE
binary LLM adjudication over a real evidence window; the model must quote the evidence
(post-verified to exist in the window) and may abstain. Only confirmed, evidence-backed
verdicts surface. This replaced the earlier "pure LLM does arithmetic over compressed
counts" design, which could not reach the transcript-text cases and self-reported
confidence it could not justify.

## Quick Reference

### Build & Run

```bash
pnpm install                  # Install deps (Node ABI for CLI tests)
pnpm -r build                 # Build all packages (follows dep graph)
pnpm run build:electron       # Build all + rebuild native modules for Electron ABI
pnpm start                    # Launch Electron app
pnpm stop                     # Stop running app
pnpm test                     # Run all test suites
pnpm knowledge:rebuild        # Rebuild trusted Markdown + quarantine from all sessions
pnpm knowledge:status         # Inspect capture, scope, lifecycle, and client health
pnpm knowledge:install        # Safely connect Claude, Codex, OpenCode, and VS Code
```

**CLI**: `pnpm exec tsx packages/desktop-app/cli/singularity-cli.ts <command>`

### Supervisor bench

The detector benchmark replays real session JSONL through the same detectors the app runs
and scores firings against user-supplied gold events. It needs a
**gitignored** local manifest at `~/.singularity/bench-manifest.json` (never committed;
copy `bench-manifest.example.json` and point it at your local transcripts).

```bash
pnpm bench:replay --tier 0            # Tier-0 (watchdog) only, ZERO LLM calls
pnpm bench:replay --tier 1            # Tier-1 gates + semantic-candidate mode (no LLM)
pnpm bench:replay --full --snapshot   # Real LLM on deterministic representatives + snapshots
pnpm bench:replay --full --exhaustive # Every candidate; intentionally slow (hours on large corpora)
pnpm bench:judge --detectors S1,S2,S5 # Re-run snapshot tuples through qwen3:8b, real precision
```

`--full` MUST make >0 LLM adjudication calls (it fails loudly otherwise); it reports LLM
call count + sampling coverage + latency percentiles, per-detector fire-before-human, and
false positives on positive sessions (per session-hour) as well as on ND controls. The
representative set retains every session-detector stratum, reachable gold candidate, and
scored negative-control window. Use `--exhaustive` only when all candidates are required.
Both real-model commands default to a 60s per-call timeout because qwen3:8b commonly needs
more than 8s for the 8-12KB evidence window; override with `--timeout-ms` when measuring.

### Critical Gotchas

- **[DANGER] Dual ABI**: After `build:electron`, CLI tests fail (wrong native module ABI).
  Restore the Node build with `cd node_modules/better-sqlite3 && pnpm dlx node-gyp@11 rebuild && cd ../..`
  (`pnpm install` alone does NOT recompile a cached package and leaves the Electron ABI in place).
  **NEVER** use `npm install` or `npm rebuild`.

- **Detectors are LIVE, not dead**: the supervision detectors run in the shipped app via
  `packages/supervisor/src/detector-runner.ts` (see Detector tiers below). The old
  `packages/supervisor/src/detectors/` heuristic-threshold detectors are gone; the current
  detectors are the two-phase (deterministic candidate → LLM adjudication) modules under
  `watchdog/`, `semantic/`, and `correction-ledger/`. `core/src/events/event-bus.ts` is
  still unused — don't wire it up.

- **[DANGER] Qwen3 quirks**: Never use `temperature: 0` (causes degenerate loops). Always
  strip `<think>` blocks from responses. We call Ollama's native `/api/chat` with
  `think: false` always set — this sidesteps the Qwen3+think constrained-JSON bug
  (ollama#14645), so JSON calls safely use `format: 'json'` with `extractJSON()` + retry
  as a safety net. **Never enable think mode together with `format: 'json'`.**

- **[DANGER] Build before test**: Always run `pnpm -r build` before `pnpm test` after any
  code changes. Tests import compiled output, not source.

- **[DANGER] Package build order**: Must follow dependency graph. `pnpm -r build` handles
  this automatically. Manual builds: core → db → extractor → llm → rag → rules →
  supervisor → desktop-app.

## Architecture

### Package Dependency Graph

```
@singularity/core          ← no deps (types, logger, event bus)
    ├── @singularity/db              ← better-sqlite3
    ├── @singularity/extractor       ← db (cursor persistence)
    ├── @singularity/adapters        ← core, db, extractor
    ├── @singularity/llm             ← (http, child_process)
    ├── @singularity/rag             ← llm
    ├── @singularity/rules           ← (standalone)
    ├── @singularity/knowledge       ← Markdown vault, graph, scope, lifecycle
    ├── @singularity/knowledge-mcp   ← bundled read-only MCP + client installers
    └── @singularity/supervisor      ← llm, rag, rules
            └── @singularity/desktop-app   ← all packages
```

### Pipeline

```
Turn (JSONL poll)
  → deterministic detectors find candidates (watchdog W*, semantic S*/G4, ledger R*)
  → confirmed-cheap alerts surface inline; ambiguous candidates → bounded LLM adjudication
  → RAG index build (every 4 turns) → rule evaluation via candidate + LLM adjudication (every 5 turns)
  → Alerts → Notifications → Interventions (optional)
```

### Detector tiers

- **Tier 0 — watchdog (`packages/supervisor/src/watchdog/`)**: metadata-only, no LLM. W1
  heartbeat/stall, W2 pending-human-gate, W3 effort-vs-artifact, W4 completion-claim audit +
  duplicate dispatch, W5 multi-session contention. Also runs on wall-clock in the live app
  via `WatchdogScheduler`.
- **Tier 1 — gates (`packages/safety`)**: synchronous pre-execution holds (G1 irreversible-op,
  G2 op-class×environment, G3 deletion-scope, G4 decision-commit-delay) via the Claude Code
  PreToolUse hook → local safety server. Deterministic first; ambiguous → LLM, fail-safe to ask.
- **Tier 2 — semantic (`packages/supervisor/src/semantic/`)**: generic deterministic trigger
  cues → ONE binary LLM adjudication per candidate over an 8-12KB evidence window
  (`buildSemanticEvidenceWindow` + `adjudicateCandidate`). Quote is post-verified; abstain
  allowed. S1 claim-vs-evidence, S2 deferral, S3 diagnosis-vs-ask, S4 finding-moots-plan,
  S5 outcome-failure loop, S6 decision propagation, S7 question governance, S8 dispatch.
- **Tier 3 — correction ledger (`packages/supervisor/src/correction-ledger/`)**: R1 harvest
  (rules land `proposed`, user promotes on the Rules page), R2 lint, R3 repeat-question
  auto-answer, R4 cross-session deferred issues. Promoted (`active`) rules are pushed into
  the inference worker and consumed by the R2 lint.

### Key Concepts

- **Deterministic detect → LLM adjudicate**: cheap deterministic code finds candidates
  (timers, counts, generic lexical cues). Each candidate needing judgment gets one binary
  LLM adjudication over quoted evidence, post-verified to exist in the window; the model may
  abstain and abstentions are counted, never silently passed. Intervention gating keys on
  verified-evidence + rule severity, not raw model confidence.
- **Hierarchical RAG**: Phase > Topic > Action tree. LLM-guided traversal, no vector
  embeddings. Built incrementally every 4 turns.
- **Rules as markdown**: Human-readable `.md` files in `packages/rules/defaults/`. Each has
  an Evaluation Prompt section the LLM reads directly.
- **Early-session gate**: Progress/blocked rules skipped when `assistantTurns < 30`.
- **Evaluation cadence**: Every 5 turns. Non-eval turns are <1ms.
- **Run identity is not file identity**: The user-visible unit is a `run` (one
  objective). Provider-native conversations are `threads`; compaction creates a
  new `context_segment` inside the same thread, and spawned agents create linked
  `agent_executions`. The Overview lists only root runs—never child rollout files.
- **Evidence, not hidden reasoning**: Canonical events retain messages, bounded
  tool facts, command exit status, file targets, lifecycle events, and compaction
  boundaries. Raw tool output and model reasoning are deliberately not persisted
  or rendered.

### Main Process

- **Worker threads**: `monitor-thread.ts` (JSONL polling), `inference-thread.ts` (LLM pipeline)
- **Codex history worker**: `codex-reconcile-thread.ts` projects active and archived
  rollouts into canonical lineage at startup, independently of monitoring state.
- **7 managers**: Monitor, Inference, Notification, Intervention, Caffeine, Shortcuts, Pill
- **Renderer**: React + `useReducer` (`AppContext.tsx`), Vite build, IPC via `contextBridge`
- **IPC**: Domain-specific handlers in `src/main/ipc/`

## Packages

| Package | Key File | Purpose |
|---------|----------|---------|
| `core` | `src/types/index.ts` | Shared types, logger, event bus |
| `db` | `src/database.ts` | SQLite persistence (WAL mode) |
| `extractor` | `src/monitor.ts` | JSONL parser, session poller, cursor persistence |
| `adapters` | `src/registry.ts` | Multi-tool adapter registry and per-tool wrappers |
| `llm` | `src/client.ts`, `src/server.ts` | Ollama server management, OpenAI-compatible client |
| `rag` | `src/builder.ts` | Hierarchical session index (Phase > Topic > Action) |
| `rules` | `src/parser.ts`, `src/engine.ts` | Markdown rule parser + engine |
| `supervisor` | `src/supervisor.ts` | RAG + LLM evaluation pipeline orchestration |
| `desktop-app` | `src/main/index.ts` | Electron app (main + renderer + CLI) |
| `knowledge` | `src/vault.ts`, `src/indexer.ts` | Markdown graph, isolation, lifecycle, retrieval |
| `knowledge-mcp` | `src/server.ts`, `src/installers.ts` | Read-only MCP and safe client configuration |

All packages live under `packages/`.

## Test Suites

| Suite | Tests | What It Covers |
|-------|-------|----------------|
| extractor | 6 | JSONL parsing, session discovery, structured data extraction |
| db | — | Legacy persistence plus canonical run/thread/context/agent/event graph |
| monitor | 5 | Start/stop, session detection, turn emission, cursor persistence |
| rules | 8 | Markdown parsing, codex format, rule engine lifecycle |
| supervisor | 5 | Init, turn processing, cadence evaluation, completion, explainer |
| llm | 7 | Config, models, Python/MLX discovery, health check |
| ui | 9 | IPC channels, DB queries, session/alert/explainer shapes |
| phase4 | 9 | Interventions, patterns, alert tuning, insights queries |
| rag | 12 | Index builder batching, tree structure, retriever fallbacks |
| evaluator | 12 | Classification derivation, self-evolution feedback loop |
| summary-report | 9 | Summary filtering, report generation, narrative structure |
| codex-projector | 2 | Restart-safe event projection, compaction dedupe, nested lineage, safe tool facts |
| codex-canonical-sync | 1 | Root-only visibility, backfill/restart idempotence, child activity aggregation |
| e2e | 10 | Full pipeline with mock LLM, index persistence, concurrent sessions |

Run all: `pnpm test`. Run one: `pnpm test --type <suite>`.

## Conventions

- **TypeScript strict mode**. No `any` in new code.
- **Logger**: Import from `@singularity/core`. Never use raw `console.log` in packages.
- **Test framework**: Custom runner, no Jest. Each test file exports `runXxxTests()`.
  Assert with `assert(condition, message)`.
- **Imports**: Use `@singularity/xxx` package names across packages.
- **Design tokens**: Event Horizon emerald/zinc palette (`#10B981` accent, `#09090B` dark bg),
  Space Grotesk headings, Inter body, JetBrains Mono code.
- **Rules**: 7 default rules in `packages/rules/defaults/`. Follow `debug-loop.md` format.
