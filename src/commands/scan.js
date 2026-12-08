import chalk from 'chalk';
import inquirer from 'inquirer';
import fs from 'fs/promises';
import { scanProject, getGitInfo } from '../utils/scanner.js';
import { buildSemanticPrompt, buildIncrementalSemanticPrompt, SEMANTIC_SCHEMA } from '../utils/prompt.js';
import { callLLMJson, estimateTokens } from '../ai/llm.js';
import { resolveAiConfig, getHistoryConfig } from './config.js';
import { factCheckMemory } from '../verification/aiFactCheck.js';
import { ensureRecallDir, writeYaml, writeFile, getRecallPath, readYaml, fileExists } from '../utils/fileUtils.js';
import { buildKnowledgeGraphV2 as buildKnowledgeGraph, detectChangedFilesV2 as detectChangedFiles } from '../utils/graphBuilderV2.js';
import { loadPreviousHashes, saveCurrentHashes } from '../utils/hashStore.js';
import { computeProjectFacts } from '../analysis/projectFacts.js';
import { buildMemory, semanticFromMemory } from '../analysis/memoryBuilder.js';
import { HistoryRetriever } from '../retrieval/historyRetriever.js';
import { validateHistoryClaims } from '../validation/historyValidator.js';
import { createChecksumEngine } from '../checksum/checksumEngine.js';
import { createInvalidationStrategy } from '../checksum/invalidation.js';

/**
 * memo scan
 *
 * options: quick, local, yes, force, model, dryRun
 */
export default async function scanCommand(options = {}) {
  const log = options.silent ? () => {} : console.log;
  log(chalk.blue('🔍 Scanning project...\n'));

  const { exists } = await ensureRecallDir();
  if (!exists) {
    log(chalk.red('❌ .recall/ folder not found. Run: memo init'));
    process.exitCode = 1;
    return null;
  }

  const root = process.cwd();
  const quick = !!options.quick;
  const localOnly = !!options.local;

  // Previous memory (tolerate corrupted / template files)
  let previousMemory = null;
  if (await fileExists(getRecallPath('memory.yaml'))) {
    try {
      previousMemory = await readYaml(getRecallPath('memory.yaml'));
    } catch (error) {
      log(chalk.yellow(`   ⚠️  Existing memory.yaml is not valid YAML (${error.message.split('\n')[0]}); doing a full scan.`));
    }
  }
  const hasPreviousScan = !!(previousMemory && previousMemory._meta && previousMemory._meta.model);

  // Step 1: Scan files
  log(chalk.gray('Step 1/7: Scanning files...'));
  const files = await scanProject(quick, root);
  const totalFiles = files.code.length + files.config.length + files.docs.length;
  log(chalk.green(`✅ Found ${files.code.length} code files, ${files.config.length} configs, ${files.docs.length} docs`));

  // Step 2: Knowledge graph + deterministic facts
  log(chalk.gray('Step 2/7: Building knowledge graph...'));
  const graph = await buildKnowledgeGraph(root, files.code, { allFiles: files.all, saveRegistry: !options.dryRun });
  const facts = computeProjectFacts(root, files, graph);
  log(chalk.green(`✅ Graph: ${graph.stats.totalFiles} files, ${graph.stats.totalConnections} internal connections, ${graph.stats.externalPackages} packages`));
  if (graph.godNodes.length) log(chalk.cyan(`   God nodes: ${graph.godNodes.map(n => n.file).join(', ')}`));
  if (graph.parseErrors.length) log(chalk.yellow(`   ⚠️  ${graph.parseErrors.length} file(s) could not be parsed`));

  // Step 3: Change detection over code + config files
  log(chalk.gray('Step 3/7: Detecting changes...'));
  const trackedFiles = [...files.code, ...files.config.map(f => ({ ...f, fullContent: f.fullContent }))];
  const previousHashes = await loadPreviousHashes();
  const changeInfo = await detectChangedFiles(previousHashes, trackedFiles);

  // Step 4: Git
  log(chalk.gray('Step 4/7: Gathering git info...'));
  const gitInfo = await getGitInfo(root);
  const headChanged = hasPreviousScan && gitInfo.available && previousMemory._meta.git_head && previousMemory._meta.git_head !== gitInfo.head;
  if (!hasPreviousScan) log(chalk.cyan('   ✓ First scan: full analysis'));
  else if (changeInfo.hasChanges) log(chalk.yellow(`   📝 ${changeInfo.changed.length} changed, ${changeInfo.added.length} added, ${changeInfo.removed.length} removed`));
  else if (headChanged) log(chalk.yellow('   📝 New commits since last scan'));
  else log(chalk.green('   ✅ No changes since last scan'));

  // Step 5: History grounding (optional)
  log(chalk.gray('Step 5/7: History grounding...'));
  const historyConfig = await getHistoryConfig();
  const historyRetriever = new HistoryRetriever({ log, enabled: historyConfig.historyEnabled, limit: historyConfig.historyLimit });
  let historyContext = '';
  if (!localOnly && await historyRetriever.isAvailable()) {
    const filesToQuery = hasPreviousScan ? changeInfo.changed.concat(changeInfo.added) : files.code.map(f => f.path);
    const checksumEngine = createChecksumEngine();
    await checksumEngine.load();
    const invalidation = createInvalidationStrategy(checksumEngine);
    const toInvalidate = invalidation.checkInvalidation(graph, graph.registry || {}, graph.fileHashes);
    const historyByFile = await historyRetriever.retrieveForChangedFiles(filesToQuery, {
      staleFiles: toInvalidate.historyStaleFiles,
      currentHashes: graph.fileHashes
    });
    const withHistory = Object.keys(historyByFile).filter(f => historyByFile[f]?.length > 0);
    log(chalk.green(`   ✅ ${withHistory.length} files with prior session context`));
    historyContext = historyRetriever.formatForPrompt(historyByFile);
  } else {
    log(chalk.gray('   – skipped (history indexer not installed, disabled, or local mode)'));
  }

  // Developer-recorded task state (from `memo update`) is high-priority evidence
  let manualTaskState = null;
  try {
    if (await fileExists(getRecallPath('task_state.yaml'))) {
      const ts = await readYaml(getRecallPath('task_state.yaml'));
      if (ts && ts.updated_by === 'user') manualTaskState = ts;
    }
  } catch { /* ignore */ }

  // Step 6: Semantic layer
  let semantic = null;
  let previousSemantic = null;
  let scanType;
  let tokensUsed = 0;
  let tokensSaved = 0;
  let ai = null;
  if (!localOnly) {
    try {
      ai = await resolveAiConfig({ provider: options.provider, model: options.model, baseUrl: options.baseUrl });
    } catch (error) {
      log(chalk.red(`❌ ${error.message}`));
      process.exitCode = 1;
      return null;
    }
  }
  const used = { model: ai?.model, provider: ai?.provider };

  if (localOnly) {
    log(chalk.gray('Step 6/7: Local-only mode (no API call)'));
    scanType = 'local';
  } else {
    const needsAi = options.force || !hasPreviousScan || changeInfo.hasChanges || headChanged ||
      previousMemory._meta.model === 'local-only';
    if (!needsAi) {
      log(chalk.gray('Step 6/7: Reusing previous AI analysis (nothing changed)'));
      semantic = semanticFromMemory(previousMemory);
      scanType = 'cached';
    } else {
      if (!ai.apiKey && !ai.keyOptional) {
        log(chalk.red(`❌ No API key configured for ${ai.label}.`));
        log(chalk.white('Run: ') + chalk.cyan(`memo config --provider ${ai.provider} --key YOUR_KEY`) +
          (ai.envKeys.length ? chalk.white(`  (or set ${ai.envKeys[0]})`) : ''));
        if (ai.keyUrl) log(chalk.gray(`Get a key: ${ai.keyUrl}`));
        log(chalk.yellow('Or use: ') + chalk.cyan('memo scan --local') + chalk.white(' for local-only mode'));
        process.exitCode = 1;
        return null;
      }
      if (!ai.model) {
        log(chalk.red(`❌ No model set for ${ai.label}.`));
        log(chalk.white('Run: ') + chalk.cyan(`memo config --provider ${ai.provider} --model <model>`) + chalk.white('  (or pass --model)'));
        process.exitCode = 1;
        return null;
      }

      const incremental = hasPreviousScan && !options.force && previousMemory._meta.model !== 'local-only';
      const ctx = { files, graph, facts, gitInfo, historyContext, quick, manualTaskState };
      let prompt;
      if (incremental) {
        previousSemantic = semanticFromMemory(previousMemory);
        prompt = buildIncrementalSemanticPrompt({ ...ctx, previousMemory, changeInfo });
        tokensUsed = estimateTokens(prompt);
        tokensSaved = Math.max(0, estimateTokens(buildSemanticPrompt(ctx)) - tokensUsed);
        scanType = 'incremental';
      } else {
        prompt = buildSemanticPrompt(ctx);
        tokensUsed = estimateTokens(prompt);
        scanType = 'full';
      }
      log(chalk.gray(`Step 6/7: Calling ${ai.label} ${ai.model} (${scanType}, ~${tokensUsed.toLocaleString()} tokens)...`));
      if (tokensSaved > 0) log(chalk.green(`   💰 ~${tokensSaved.toLocaleString()} tokens saved vs a full scan`));

      try {
        semantic = await requestSemantic(prompt, ai, log, used);
      } catch (error) {
        if (error.code === 'TRUNCATED' && !quick) {
          log(chalk.yellow('   ⚠️  Response truncated; retrying with a smaller prompt...'));
          const smaller = incremental
            ? buildIncrementalSemanticPrompt({ ...ctx, quick: true, previousMemory, changeInfo })
            : buildSemanticPrompt({ ...ctx, quick: true });
          try {
            semantic = await requestSemantic(smaller, ai, log, used);
          } catch (e2) {
            error = e2;
          }
        }
        if (!semantic) {
          const msg = ai.apiKey ? String(error.message).split(ai.apiKey).join('<key>') : String(error.message);
          log(chalk.red(`   ❌ ${ai.label} error: ${msg}`));
          if (error.code === 'AUTH' || /API_KEY_INVALID|API key not valid|invalid x-api-key|Incorrect API key/i.test(msg)) {
            log(chalk.white('   Run: ') + chalk.cyan(`memo config --provider ${ai.provider} --key YOUR_KEY`));
          }
          if (error.partial) await writeFile(getRecallPath('scan_debug.txt'), error.partial);
          process.exitCode = 1;
          return null;
        }
      }
      log(chalk.green('   ✅ AI analysis received'));
    }
  }

  // Step 7: Assemble + verify
  log(chalk.gray('Step 7/7: Assembling and verifying memory...'));
  const memory = buildMemory({ facts, graph, semantic, previousSemantic, allFiles: files.all, gitInfo, manualTaskState, files });

  // AI fact-check: statements that only use real names but say something false
  if (semantic && scanType !== 'cached' && options.factCheck !== false) {
    log(chalk.gray('   Fact-checking AI statements against the code...'));
    try {
      const fc = await factCheckMemory(memory, { files, graph, facts, gitInfo, quick }, { ...ai, model: used.model, log });
      memory._verification.fact_check = {
        statements_checked: fc.checked, supported: fc.supported, not_a_claim: fc.not_a_claim,
        removed: fc.removed.length, no_verdict: fc.no_verdict, model: fc.model, removed_claims: fc.removed.slice(0, 50)
      };
      memory._verification.claims_removed += fc.removed.length;
      log(fc.removed.length
        ? chalk.yellow(`   ✅ Fact-check: ${fc.supported} supported, removed ${fc.removed.length} unsupported/contradicted statement(s)`)
        : chalk.green(`   ✅ Fact-check: all ${fc.checked - fc.no_verdict} checked statements supported`));
    } catch (error) {
      memory._verification.fact_check = { skipped: true, reason: String(error.message).slice(0, 200) };
      log(chalk.yellow(`   ⚠️  Fact-check skipped (${String(error.message).split('\n')[0].slice(0, 120)}); deterministic verification still applied`));
    }
  } else if (semantic && scanType === 'cached') {
    const prevFc = previousMemory?._verification?.fact_check;
    if (prevFc) memory._verification.fact_check = prevFc;
  }

  if (semantic && scanType !== 'cached') {
    try {
      const validationReport = await validateHistoryClaims(JSON.stringify(semantic, null, 1), historyRetriever);
      if (validationReport.checkedClaims > 0) memory._historyValidation = validationReport;
    } catch { /* advisory only */ }
  }

  const v = memory._verification;
  log(v.references_checked
    ? chalk.green(`   ✅ Verified ${v.references_verified}/${v.references_checked} AI references` +
      (v.references_auto_fixed ? `, auto-fixed ${v.references_auto_fixed}` : '') +
      (v.claims_removed ? chalk.yellow(`, removed ${v.claims_removed} unverifiable claim(s)`) : ''))
    : chalk.gray('   – no AI references to verify'));

  const scanCount = (previousMemory?._meta?.scan_count || 0) + 1;
  memory._meta = {
    generated_at: new Date().toISOString(),
    files_scanned: totalFiles,
    model: localOnly ? 'local-only' : (scanType === 'cached' ? previousMemory._meta.model : used.model),
    provider: localOnly ? null : (scanType === 'cached' ? (previousMemory._meta.provider || 'gemini') : used.provider),
    scan_count: scanCount,
    scan_type: scanType,
    git_head: gitInfo.head || null,
    tokens_used: scanType === 'cached' || localOnly ? 0 : tokensUsed,
    tokens_saved: tokensSaved
  };

  if (!options.silent) printSummary(memory, scanType);

  if (options.dryRun) {
    log(chalk.yellow('\nDry run: nothing written.'));
    return memory;
  }

  const autoConfirm = options.yes || !process.stdin.isTTY || !process.stdout.isTTY;
  if (!autoConfirm) {
    const { confirm } = await inquirer.prompt([{ type: 'confirm', name: 'confirm', message: 'Save this memory to .recall/?', default: true }]);
    if (!confirm) {
      log(chalk.yellow('Scan cancelled. Memory not saved.'));
      return null;
    }
  }

  await saveMemory(memory, graph, changeInfo, manualTaskState);
  log(chalk.green('\n✅ Memory saved to .recall/'));
  log(chalk.blue('Next: ') + chalk.cyan('memo load') + chalk.white(' to generate agent briefing'));
  return memory;
}

async function requestSemantic(prompt, ai, log, used) {
  const { data, model, provider } = await callLLMJson(prompt, {
    provider: ai.provider, model: ai.model, apiKey: ai.apiKey, baseUrl: ai.baseUrl, schema: SEMANTIC_SCHEMA, log
  });
  used.model = model;
  used.provider = provider;
  return data;
}

async function saveMemory(memory, graph, changeInfo, manualTaskState) {
  await writeYaml(getRecallPath('memory.yaml'), memory);

  // A developer-recorded task state survives until the developer updates it again
  if (!manualTaskState) {
    await writeYaml(getRecallPath('task_state.yaml'), memory.task_state);
  }

  // decisions.log is append-only: keep manual entries, add new AI decisions once
  const logPath = getRecallPath('decisions.log');
  let existing = '';
  try { existing = await fs.readFile(logPath, 'utf8'); } catch { existing = '# Decision Log\n# Format: [DATE] Decision: <what> | Why: <reason> | Impact: <effect>\n\n'; }
  const today = new Date().toISOString().split('T')[0];
  const newLines = (memory.decisions || [])
    .filter(d => !existing.includes(`Decision: ${d.decision} |`))
    .map(d => `[${today}] Decision: ${d.decision} | Why: ${d.why} | Impact: ${d.impact}`);
  if (newLines.length) await writeFile(logPath, existing.replace(/\n*$/, '\n') + newLines.join('\n') + '\n');

  // graph.json without the registry instance (saved separately as symbol_registry.json)
  const { registry, ...graphData } = graph;
  await writeFile(getRecallPath('graph.json'), JSON.stringify(graphData, null, 2));
  await saveCurrentHashes(changeInfo.currentHashes);
}

function printSummary(memory, scanType) {
  const proj = memory.project || {};
  const progress = memory.progress || {};
  const task = memory.task_state || {};
  const kg = memory.knowledge_graph || {};

  console.log('');
  console.log(chalk.bold.blue(`📦 ${proj.name || 'Project'}`) + chalk.gray(` (${proj.type || 'unknown'})`));
  if (proj.purpose) console.log(chalk.white(proj.purpose));
  console.log(chalk.gray(`Stack: ${(proj.stack || []).join(', ') || 'Unknown'}`));
  if (proj.entry_points?.length) console.log(chalk.gray(`Entry: ${proj.entry_points.join(', ')}`));
  console.log('');
  if (progress.percent_done != null) {
    console.log(chalk.bold(`Progress: ${progress.percent_done}% — ${progress.phase || 'unknown'}`));
    console.log('');
  }
  if (kg.god_nodes?.length) {
    console.log(chalk.bold('★ Most connected files:'));
    kg.god_nodes.forEach(n => console.log(chalk.yellow(`  ${n.file}`) + chalk.gray(` — ${n.why_critical}`)));
    console.log('');
  }
  if (progress.what_is_broken?.length) {
    console.log(chalk.red('❌ What\'s broken:'));
    progress.what_is_broken.slice(0, 3).forEach(item => console.log(`  - ${item}`));
    console.log('');
  }
  if (task.continue_here?.file) {
    console.log(chalk.bold.cyan('▶ Continue at:'));
    console.log(chalk.white(`  ${task.continue_here.file}${task.continue_here.location ? ` → ${task.continue_here.location}` : ''}`));
    if (task.continue_here.instruction) console.log(chalk.white(`  ${task.continue_here.instruction}`));
    console.log('');
  }
  console.log(chalk.gray('─'.repeat(60)));
  console.log(chalk.white(`Scan type: ${scanType.toUpperCase()}  |  Model: ${memory._meta?.model}`));
}

