# context-memo 🧠

**Persistent, verified project memory for AI coding agents.**

When your credits run out or you switch from Claude to Cursor to Copilot, the new agent knows nothing about your project. `context-memo` scans your repo once, writes a compact `.recall/memory.yaml`, and turns it into a paste-ready briefing, so the next agent can pick up exactly where the last one stopped.

Works with **Gemini (free tier), Claude, OpenAI, DeepSeek, OpenRouter, Groq, Mistral, Ollama** or any OpenAI-compatible endpoint, or with no AI at all (`--local`). Whichever model you plug in, every claim it makes is checked against your code before it is saved.

## Why you can trust the memory

Most "AI memory" tools ask an LLM to describe your code and hope it's right. context-memo splits the work:

| Layer | What it produces | How |
|---|---|---|
| **1. Deterministic** | files, exports (named and default), imports, reverse dependencies, god nodes, entry points, env vars and where they're read, stack, scripts, TODO/FIXME markers, broken imports, recent commits | AST/parsers + manifests + git. **Never sent through the AI, so it can't be hallucinated.** |
| **2. Semantic (any AI provider)** | purpose, per-file roles, progress, what's broken, task state, next steps, decisions, handoff message | Structured output (Gemini response schema, Claude structured outputs, OpenAI strict JSON schema, JSON mode or prompt-only for local models), then coerced to the exact schema so a weak model can't produce a malformed memory. The Layer 1 facts are the evidence. Rules: code beats docs, cite real files, don't guess. |
| **3. Deterministic verification** | a checked memory | Model-independent checks against the real project: file paths; functions; identifiers written in plain prose (camelCase, snake_case, ENV_VARS); counts ("12 files"); API endpoints (route path **and** HTTP method must exist in code); external services, data models and named technologies (Redis, Prisma, Kafka…) must be referenced by code, config or dependencies; functions that only throw "not implemented" may never be described as working. Unique references are auto-corrected; everything else unverifiable is removed. |
| **4. AI fact-check** | a fact-checked memory | Every remaining statement is sent back with the evidence (source of the files it cites, git, stubs, broken imports) and labelled supported / contradicted / unsupported. Contradicted and unsupported statements are removed. Fails safe: if the check can't run, layer 3 still applies. Skip with `--no-fact-check`. |

Everything removed is listed in `_verification` inside the memory, so you can see what the model got wrong.

### Measured accuracy

The repo includes an independent benchmark (`eval/`): 6 fixture projects with **hand-written ground truth** (ESM Express API, TypeScript/React with path aliases, CommonJS CLI, Python/Flask, Go service, npm-workspaces monorepo), each with a real git history, uncommitted work-in-progress, planted bugs, and **traps** (stale docs that claim features that don't exist). It also runs on a clean clone of this repo and grades the second, incremental scan after further code changes.

| Check | Result |
|---|---|
| Structural facts (exports, imports, entry points, env vars, stack, god nodes) | **100%** (local and AI modes) |
| File/symbol references in AI-written text | **100%** |
| Stale-doc traps avoided | **100%** |
| Planted bugs / WIP surfaced | **100%** |
| AI statements fact-checked by a stronger LLM judge | **≥ 99%** |
| **Overall (AI mode)** | **≥ 99%** |

Run it yourself:

```bash
npm test            # 125+ unit/integration/E2E tests (mock LLM for every provider protocol, no key needed)
npm run eval        # deterministic layer benchmark, no API key needed
npm run eval:ai     # full pipeline + LLM judge (uses your configured provider)
node eval/run-eval.js --ai --judge --provider anthropic --judge-provider gemini   # any provider / judge
```

The test suite includes an end-to-end test in which a mock model **deliberately hallucinates** (invented files, functions, endpoints, services, counts, a stub described as "live in production", stale README claims) through each wire protocol (Gemini, Anthropic, OpenAI, DeepSeek JSON mode, and a weak local model without JSON mode). None of it may reach `memory.yaml`, and every true statement must survive.

## Installation

```bash
npm install -g context-memo
```

Requires Node.js ≥ 18. Git is optional but recommended, since task state comes from git history.

## Quick start

```bash
memo init                      # create .recall/
memo config --key YOUR_KEY     # free Gemini key (or set GEMINI_API_KEY)
memo scan                      # analyse the project
memo load                      # print the briefing and copy it to the clipboard
```

Paste the briefing into your agent.

No API key, or private code? `memo scan --local` builds the full deterministic layer (structure, env vars, entry points, git task state) with **zero network calls**.

### Choosing an AI provider

| Provider | Setup | Notes |
|---|---|---|
| Gemini (default, free tier) | `memo config --key KEY` or `GEMINI_API_KEY` | Automatic fallback across free models |
| Claude | `memo config --provider anthropic --key KEY`, `ANTHROPIC_API_KEY`, or `ant auth login` | Default model `claude-opus-5-5`; e.g. `--model claude-sonnet-5-5` or `claude-haiku-5-5`. Uses structured outputs and server-side refusal fallbacks |
| OpenAI | `memo config --provider openai --model <model> --key KEY` or `OPENAI_API_KEY` | Strict JSON schema |
| DeepSeek | `memo config --provider deepseek --key KEY` or `DEEPSEEK_API_KEY` | Default `deepseek-chat`, JSON mode |
| OpenRouter / Groq / Mistral | `memo config --provider openrouter --model <model> --key KEY` | Env: `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY` |
| Ollama (local) | `memo config --provider ollama --model llama3.1` | No key; `--base-url` for a remote host |
| Any OpenAI-compatible server | `memo config --provider openai-compatible --base-url http://host/v1 --model <m>` | vLLM, LM Studio, LiteLLM, proxies… |

A model name implies its provider: `memo scan --model claude-sonnet-5-5` uses Claude without changing your default. If a server rejects JSON-schema output, context-memo falls back to JSON mode and then to schema-in-prompt automatically.

### Getting a free Gemini API key

1. Visit https://aistudio.google.com/app/apikey
2. Create an API key (no credit card)
3. `memo config --key YOUR_KEY`

The free tier has **per-model daily request limits** (around 20 requests/day for some models). context-memo makes **two requests per scan** (analysis + fact-check; one with `--no-fact-check`) and only calls the API when code, config or git HEAD changed. If a model is out of quota, overloaded or retired, it **falls back automatically** to the next free model (`gemini-flash-lite-latest` → `gemini-3.5-flash-lite` → `gemini-2.5-flash-lite` → `gemini-flash-latest` → `gemini-2.5-flash`).

## Commands

### `memo scan [options]`

| Option | Meaning |
|---|---|
| `--local` | Deterministic layer only; no API calls |
| `-y, --yes` | Save without the confirmation prompt (automatically on when not in a TTY, e.g. when an agent runs it) |
| `--force` | Full AI re-analysis even if nothing changed |
| `--provider <p>` | `gemini`, `anthropic`, `openai`, `deepseek`, `openrouter`, `groq`, `mistral`, `ollama`, `openai-compatible` |
| `--model <m>` | Model to use (implies the provider: `claude-…`, `gpt-…`, `deepseek-…`, `gemini-…`) |
| `--no-fact-check` | Skip the AI fact-check pass (deterministic verification still runs) |
| `--quick` | Smaller prompt (fewer source bytes sent) |
| `--dry-run` | Show the result without writing anything |

How scans behave:
- **First scan:** full analysis.
- **Later scans:** incremental. Only changed and added files are sent along with the previous memory. Removed files disappear automatically.
- **Nothing changed:** the previous AI analysis is reused (0 tokens); the deterministic layer is always recomputed.

Supported languages: full symbol and import analysis for **JavaScript/TypeScript** (ESM, CommonJS, JSX/TSX, tsconfig `paths`, workspaces), **Python** (relative and absolute imports, `__all__`), and **Go** (go.mod packages). Other languages get file inventory, env var detection and AI roles. File listing respects `.gitignore`.

### `memo load [--mode=quick|full|onboard]`
Builds the agent briefing and copies it to the clipboard.

### `memo update [message] [flags]`
Record what you did, where to continue, and next steps. Interactive in a terminal; non-interactive with flags (or when there is no TTY), so AI agents can call it:

```bash
memo update "Implemented refunds" --file src/routes/orders.js --location refund \
  --instruction "Wire chargeCard() to Stripe" --next "add tests | update docs" --progress 70
```

The developer-recorded task state is authoritative: later scans keep it instead of overwriting it. `--file` must exist.

### `memo status`
Terminal dashboard.

### `memo watch`
Re-scans (incrementally) 10 seconds after code changes stop.

### `memo install <agent>`
Adds context-memo instructions for `claude`, `cursor`, `windsurf`, `copilot`, `aider` or `antigravity`.

### `memo config [--provider P] [--key KEY] [--model MODEL] [--base-url URL] [--show]`
Settings live in `~/.recall/config.json` (keys stored per provider; `--show` masks them). Environment overrides: the provider key variables above, `MEMO_PROVIDER`, `MEMO_MODEL`, `MEMO_BASE_URL`, `MEMO_HOME` (config directory).

### Analysis commands
`memo validate`, `memo health`, `memo trust`, `memo timeline`, `memo local <action>`: code validation, repository health, trust metrics, edit timeline and the local (Ollama) runtime. These read `.recall/graph.json` and `.recall/symbol_registry.json`, which `memo scan` produces.

## What's in `.recall/memory.yaml`

```yaml
project:          # name, purpose, type, languages, stack, entry_points,
                  # environment_vars (with used_in files), scripts, dependencies
knowledge_graph:
  god_nodes:      # most-connected files, with exact counts
  components:     # every code file: role, status, exports, default_export,
                  # depends_on, packages, imported_by
  unresolved_imports:   # imports pointing at files that don't exist
  data_flow, api_endpoints, data_models, external_services
progress:         # percent_done, phase, what_works, what_is_broken, what_is_missing, technical_debt,
                  # stubs (functions that only throw "not implemented")
task_state:       # last_task, current_problem, continue_here{file,location,instruction},
                  # next_steps, completed_recently (from git)
todos:            # TODO/FIXME/BUG markers with file:line
decisions:
handoff_message:  # the 4-6 sentence briefing for a new agent
_verification:    # what was checked, auto-fixed and removed (and why), fact-check results
_meta:            # provider, model, scan type, git HEAD, token usage
```

Other files: `task_state.yaml` (current task), `decisions.log` (append-only, so manual entries survive scans), `graph.json`, `symbol_registry.json`, `file_hashes.json`.

## Example workflow

```bash
# Day 1 – Claude
memo init && memo scan && memo load

# Credits run out mid-task
memo update          # optional: note where you stopped
memo load            # paste into Cursor; it knows the WIP file and next steps
```

Tips: commit `.recall/` to share memory with your team; use `memo watch` during active development, or a pre-commit hook (`setup-auto-scan.sh` / `.bat`).

## Tech stack

Node.js (ESM), `@babel/parser`, `@anthropic-ai/sdk`, Gemini / OpenAI-compatible REST (structured output), commander, js-yaml, chalk, inquirer, clipboardy. Tests: `node:test`.

## License

MIT
