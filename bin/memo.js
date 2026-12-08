#!/usr/bin/env node

import { Command } from 'commander';
import initCommand from '../src/commands/init.js';
import scanCommand from '../src/commands/scan.js';
import updateCommand from '../src/commands/update.js';
import loadCommand from '../src/commands/load.js';
import statusCommand from '../src/commands/status.js';
import installCommand from '../src/commands/install.js';
import configCommand from '../src/commands/config.js';
import watchCommand from '../src/commands/watch.js';
import validateCommand from '../src/commands/validate.js';
import { executeHealthCommand } from '../src/commands/health.js';
import { executeTrustCommand } from '../src/commands/trust.js';
import { executeTimelineCommand } from '../src/commands/timeline.js';
import { executeLocalCommand } from '../src/commands/local.js';

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));

const program = new Command();

program
  .name('memo')
  .description('Persistent AI memory layer — switch agents without losing context')
  .version(pkg.version);

program
  .command('init')
  .description('Initialize .recall/ folder in current project')
  .action(initCommand);

program
  .command('scan')
  .description('Scan project and generate verified memory (Gemini, Claude, OpenAI-compatible or local-only)')
  .option('--quick', 'Quick scan with fewer files')
  .option('--local', 'Local-only scan without API (privacy mode)')
  .option('-y, --yes', 'Save without asking for confirmation (non-interactive)')
  .option('--force', 'Force a full AI analysis even if nothing changed')
  .option('--provider <provider>', 'AI provider: gemini|anthropic|openai|deepseek|openrouter|groq|mistral|ollama|openai-compatible')
  .option('--model <model>', 'Model to use (implies the provider, e.g. claude-sonnet-5-5, gpt-..., deepseek-chat)')
  .option('--no-fact-check', 'Skip the AI fact-check pass (deterministic verification still runs)')
  .option('--dry-run', 'Show the result without writing anything')
  .action((options) => scanCommand(options));

program
  .command('update [message]')
  .description('Update task state and progress (interactive in a terminal; use flags for agents/scripts)')
  .option('--task <task>', 'What is being worked on now')
  .option('--problem <problem>', 'Current problem, if any')
  .option('--file <file>', 'File the next agent should open (must exist)')
  .option('--location <location>', 'Function/class or line in that file')
  .option('--instruction <text>', 'What the next agent should do there')
  .option('--next <steps>', 'Next steps, separated by |')
  .option('--blocked <text>', 'What the work is blocked on')
  .option('--progress <percent>', 'Progress 0-100')
  .option('--decision <text>', 'Log a decision')
  .option('--why <text>', 'Why the decision was made')
  .option('--impact <text>', 'Impact of the decision')
  .option('-y, --yes', 'Non-interactive: use the message and flags only')
  .action((message, options) => updateCommand(message, options));

program
  .command('load')
  .description('Load and display agent briefing')
  .option('--mode <mode>', 'Briefing mode: quick|full|onboard', 'full')
  .action(loadCommand);

program
  .command('status')
  .description('Show project status dashboard')
  .action(statusCommand);

program
  .command('install <agent>')
  .description('Install recall integration for AI agent')
  .action(installCommand);

program
  .command('config')
  .description('Configure recall settings')
  .option('--provider <provider>', 'Set the AI provider (gemini, anthropic, openai, deepseek, openrouter, groq, mistral, ollama, openai-compatible)')
  .option('--key <key>', 'Set the API key for the provider')
  .option('--model <model>', 'Set the default model for the provider')
  .option('--base-url <url>', 'Set a custom API base URL for the provider (proxies, self-hosted, OpenAI-compatible servers)')
  .option('--show', 'Show current configuration')
  .option('--history-enabled <enabled>', 'Enable/disable local history search (true|false)')
  .option('--history-limit <limit>', 'Set max snippets per file pulled from history search')
  .action(configCommand);

program
  .command('watch')
  .description('Watch project and auto-scan on file changes')
  .action(watchCommand);

program
  .command('validate')
  .description('Validate repository code for errors')
  .option('-v, --verbose', 'Show detailed validation output')
  .option('-s, --save', 'Save validation report to file')
  .action(validateCommand);

program
  .command('health')
  .description('Display repository health dashboard')
  .option('--format <format>', 'Output format: full|summary', 'full')
  .option('-s, --save', 'Save health report to file')
  .action((options) => executeHealthCommand(options));

program
  .command('trust')
  .description('Display AI trust meter and confidence metrics')
  .option('--format <format>', 'Output format: full|summary', 'full')
  .option('-s, --save', 'Save trust report to file')
  .action((options) => executeTrustCommand(options));

program
  .command('timeline')
  .description('Display edit replay timeline')
  .option('--file <file>', 'Show timeline for specific file')
  .option('--compare <ids>', 'Compare two changes (comma-separated IDs)')
  .option('--limit <number>', 'Limit number of events', '10')
  .option('-s, --save', 'Save timeline report to file')
  .action((options) => executeTimelineCommand(options));

program
  .command('local <action>')
  .description('Manage local-first runtime (actions: init, status, test, search, analyze, embeddings)')
  .option('--provider <provider>', 'Model provider (ollama)', 'ollama')
  .option('--model <model>', 'Model name', 'llama2')
  .option('--embedding-model <model>', 'Embedding model', 'nomic-embed-text')
  .option('--api-url <url>', 'API URL', 'http://localhost:11434')
  .option('--type <type>', 'Test type (model, embedding, both)', 'both')
  .option('--query <query>', 'Search query')
  .option('--documents <docs>', 'Documents to search (JSON array)')
  .option('--code <code>', 'Code to analyze')
  .option('--task <task>', 'Analysis task (explain, review, optimize, document)', 'explain')
  .option('--action <action>', 'Embeddings action (stats, clear, export)', 'stats')
  .action((action, options) => executeLocalCommand(action, options));

program.parse();
