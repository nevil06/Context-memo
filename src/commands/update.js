import chalk from 'chalk';
import inquirer from 'inquirer';
import fs from 'fs';
import path from 'path';
import { ensureRecallDir, readYaml, writeYaml, getRecallPath, fileExists, appendToFile } from '../utils/fileUtils.js';

function phaseFor(progress) {
  if (progress === 0) return 'just_started';
  if (progress < 30) return 'early';
  if (progress < 70) return 'mid';
  if (progress < 100) return 'nearly_complete';
  return 'complete';
}

const splitSteps = (s) => String(s || '').split('|').map(x => x.trim()).filter(Boolean);

/**
 * memo update [message]
 *
 * Interactive in a terminal. Non-interactive (for AI agents and scripts) when
 * any flag is given, with --yes, or when stdin/stdout is not a TTY:
 *   memo update "Implemented refunds" --task "Wiring Stripe" --file src/payments.js \
 *     --location chargeCard --instruction "Call the Stripe API" --next "a | b" --blocked nothing --progress 70
 */
export default async function updateCommand(message, options = {}) {
  const { exists } = await ensureRecallDir();
  if (!exists) {
    console.log(chalk.red('❌ .recall/ folder not found. Run: memo init'));
    process.exitCode = 1;
    return;
  }

  const memoryPath = getRecallPath('memory.yaml');
  const taskStatePath = getRecallPath('task_state.yaml');

  if (!await fileExists(memoryPath)) {
    console.log(chalk.red('❌ memory.yaml not found. Run: memo scan'));
    process.exitCode = 1;
    return;
  }

  let memory;
  try {
    memory = await readYaml(memoryPath) || {};
  } catch (error) {
    console.log(chalk.red(`❌ memory.yaml is not valid YAML (${error.message.split('\n')[0]}). Run: memo scan`));
    process.exitCode = 1;
    return;
  }
  let taskState = { ...(memory.task_state || {}) };
  if (await fileExists(taskStatePath)) {
    try {
      taskState = { ...taskState, ...(await readYaml(taskStatePath) || {}) };
    } catch { /* keep memory's copy */ }
  }

  const flagged = ['task', 'file', 'location', 'instruction', 'next', 'blocked', 'progress', 'problem', 'decision'].some(k => options[k] !== undefined);
  const interactive = !options.yes && !flagged && process.stdin.isTTY && process.stdout.isTTY;

  let answers;
  if (interactive) {
    console.log(chalk.blue('📝 Updating task state...\n'));
    answers = await inquirer.prompt([
      { type: 'input', name: 'accomplished', message: 'What did you accomplish?', default: message || '' },
      {
        type: 'number', name: 'progress', message: 'Progress % (0-100):', default: memory.progress?.percent_done ?? 0,
        validate: (val) => (val >= 0 && val <= 100) || 'Must be 0-100'
      },
      { type: 'input', name: 'currentTask', message: 'Current task now?', default: taskState.last_task || '' },
      { type: 'input', name: 'currentProblem', message: 'Current problem (if any)?', default: taskState.current_problem || '' },
      { type: 'input', name: 'continueFile', message: 'Which file should next agent open?', default: taskState.continue_here?.file || '' },
      { type: 'input', name: 'continueLocation', message: 'Location (function name or line)?', default: taskState.continue_here?.location || '' },
      { type: 'input', name: 'continueInstruction', message: 'What should next agent do there?', default: taskState.continue_here?.instruction || '' },
      { type: 'input', name: 'nextSteps', message: 'Next steps (separate with |):', default: (taskState.next_steps || []).join(' | ') },
      { type: 'input', name: 'blockedOn', message: 'Blocked on anything?', default: taskState.blocked_on || 'nothing' },
      { type: 'confirm', name: 'logDecision', message: 'Log a key decision?', default: false }
    ]);
    if (answers.logDecision) {
      Object.assign(answers, await inquirer.prompt([
        { type: 'input', name: 'decision', message: 'Decision made:' },
        { type: 'input', name: 'why', message: 'Why?' },
        { type: 'input', name: 'impact', message: 'Impact:' }
      ]));
    }
  } else {
    const progress = options.progress !== undefined ? Number(options.progress) : undefined;
    if (progress !== undefined && !(progress >= 0 && progress <= 100)) {
      console.log(chalk.red('❌ --progress must be a number from 0 to 100'));
      process.exitCode = 1;
      return;
    }
    answers = {
      accomplished: message || '',
      progress,
      currentTask: options.task ?? (message || taskState.last_task || ''),
      currentProblem: options.problem ?? taskState.current_problem ?? '',
      continueFile: options.file ?? taskState.continue_here?.file ?? '',
      continueLocation: options.location ?? (options.file ? '' : taskState.continue_here?.location ?? ''),
      continueInstruction: options.instruction ?? (options.file ? '' : taskState.continue_here?.instruction ?? ''),
      nextSteps: options.next !== undefined ? options.next : (taskState.next_steps || []).join(' | '),
      blockedOn: options.blocked ?? taskState.blocked_on ?? 'nothing',
      decision: options.decision, why: options.why || '', impact: options.impact || ''
    };
  }

  // continue_here must point at a real file: an agent will open it
  let continueFile = String(answers.continueFile || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (continueFile && !fs.existsSync(path.join(process.cwd(), continueFile))) {
    console.log(chalk.yellow(`⚠️  ${continueFile} does not exist in this project; continue_here.file not set.`));
    continueFile = '';
  }

  taskState.last_task = answers.currentTask;
  taskState.current_problem = answers.currentProblem || '';
  taskState.continue_here = { file: continueFile, location: continueFile ? answers.continueLocation || '' : '', instruction: answers.continueInstruction || '' };
  taskState.next_steps = splitSteps(answers.nextSteps);
  taskState.blocked_on = answers.blockedOn || 'nothing';
  if (answers.accomplished) {
    taskState.completed_recently = [answers.accomplished, ...(taskState.completed_recently || []).filter(x => x !== answers.accomplished)].slice(0, 5);
  }
  // Marks the task state as developer-written: `memo scan` keeps it instead of overwriting it
  taskState.updated_by = 'user';
  taskState.updated_at = new Date().toISOString();

  memory.progress = memory.progress || {};
  if (answers.progress !== undefined && answers.progress !== null && !Number.isNaN(answers.progress)) {
    memory.progress.percent_done = answers.progress;
    memory.progress.phase = phaseFor(answers.progress);
  }

  if (answers.decision) {
    const entry = `[${new Date().toISOString().split('T')[0]}] Decision: ${answers.decision} | Why: ${answers.why} | Impact: ${answers.impact}\n`;
    await appendToFile(getRecallPath('decisions.log'), entry);
    memory.decisions = [...(memory.decisions || []), { decision: answers.decision, why: answers.why, impact: answers.impact }];
  }

  const { updated_by, updated_at, ...forMemory } = taskState;
  memory.task_state = { ...forMemory };
  await writeYaml(taskStatePath, taskState);
  await writeYaml(memoryPath, memory);

  console.log(chalk.green('✅ Memory updated'));
  if (continueFile) console.log(chalk.white(`   Continue at: ${continueFile}${taskState.continue_here.location ? ` → ${taskState.continue_here.location}` : ''}`));
  console.log(chalk.blue('Next: ') + chalk.cyan('memo load') + chalk.white(' to see updated briefing'));
}
