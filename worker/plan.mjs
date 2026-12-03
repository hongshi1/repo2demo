import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export async function loadPlan(configFile, goal) {
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const repository = await realpath(resolve(dirname(configFile), config.repository));
  const entry = await realpath(resolve(repository, config.launch.entry));
  const relativeEntry = relative(repository, entry);
  if (isAbsolute(relativeEntry) || relativeEntry.startsWith('..') || !/\.(?:mjs|js)$/.test(entry)) {
    throw new Error('Launch entry must be a JavaScript file inside the configured repository.');
  }
  const localPath = (value) => typeof value === 'string' && /^\/[a-zA-Z0-9/_-]*$/.test(value);
  if (!localPath(config.launch.ready) || !localPath(config.launch.path)) {
    throw new Error('Launch paths must be local absolute paths.');
  }
  const scores = config.scenarios.map(scenario => ({
    scenario,
    score: scenario.keywords.filter(word => goal.toLowerCase().includes(word.toLowerCase())).length,
  })).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
  if (!scores.length || scores[1]?.score === scores[0].score) {
    throw new Error('Specify one supported scenario: request timeout or retry attempts.');
  }
  const { scenario } = scores[0];
  if (!Array.isArray(scenario.steps) || !scenario.steps.length || scenario.steps.length > 12) {
    throw new Error('A scenario must have between 1 and 12 steps.');
  }
  const setup = scenario.setup ?? [];
  if (!Array.isArray(setup) || setup.length > 120) throw new Error('Invalid chapter setup.');
  for (const step of [...setup, ...scenario.steps]) {
    if (!['fill', 'click', 'reload', 'observe'].includes(step.action) || !step.check) {
      throw new Error('Every action requires a postcondition.');
    }
  }
  for (const step of scenario.steps) {
    if (typeof step.narration !== 'string' || !step.narration.trim() || step.narration.length > 420) {
      throw new Error('Every supported action requires a postcondition and a narration line.');
    }
  }
  return { id: scenario.id, title: scenario.title, goal, repository, entry,
    launch: config.launch, steps: scenario.steps, setup, chapter: scenario.chapter === true };
}
