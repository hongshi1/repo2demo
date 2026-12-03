import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadPlan } from './plan.mjs';

const config = fileURLToPath(new URL('../demo.config.json', import.meta.url));

test('routes bilingual goals to the right replay contract', async () => {
  const timeout = await loadPlan(config, '演示请求超时');
  assert.equal(timeout.id, 'timeout');
  assert.equal(timeout.steps.at(-1).action, 'reload');
  assert.match(timeout.steps.at(-1).check.text, /30 seconds/);
  const retries = await loadPlan(config, 'Change the retry count');
  assert.equal(retries.id, 'retries');
});

test('rejects unsupported and ambiguous goals', async () => {
  await assert.rejects(loadPlan(config, 'Build a report'), /supported scenario/);
  await assert.rejects(loadPlan(config, 'Set the timeout and retry count'), /supported scenario/);
});
