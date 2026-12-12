import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkJob } from '../job.mjs';
import { stepEnvironment } from '../minecraft-backends.mjs';
import { candidateEnv } from '../adapters/tfc-client.mjs';

/** Минимальное задание с одним шагом: проверке контракта хватает обязательных полей. */
function job(step = {}) {
  return {
    schemaVersion: 1,
    id: 'env-check',
    runner: { version: '0.0.0', sha256: 'a'.repeat(64) },
    basePack: { directory: '/pack', sha256: 'b'.repeat(64) },
    candidate: { directory: '/candidate', sha256: 'c'.repeat(64) },
    environment: {
      minecraft: { version: '1.21.1', distribution: { directory: '/minecraft', sha256: 'd'.repeat(64) } },
      loader: { version: 'neoforge-21.1.1', distribution: { directory: '/loader', sha256: 'e'.repeat(64) } },
      java: { version: '21', distribution: { directory: '/java', sha256: 'f'.repeat(64) } },
    },
    resources: { memoryMiB: 1024, capabilities: [] },
    limits: { prepareSeconds: 60, totalSeconds: 60 },
    steps: [
      {
        id: 'client',
        kind: 'client',
        backend: 'minecraft-client',
        after: [],
        timeoutSeconds: 60,
        checks: [{ id: 'exit', type: 'process-exit' }],
        artifacts: [],
        ...step,
      },
    ],
  };
}

test('env шага: имена A-Z и строковые значения принимаются', () => {
  const declared = { STAND_BOARD_NOMINAL: '15.5', TFC_SCENE: 'l3-ram' };
  assert.equal(checkJob(job({ env: declared })).steps[0].env, declared);
});

test('env шага: недопустимое имя, не строка и перевод строки отклоняются', () => {
  for (const env of [
    { 'stand.lower': '1' },
    { '1BOARD': '1' },
    { BOARD: 15.5 },
    { BOARD: 'a\nb' },
    { BOARD: 'a\0b' },
    [],
    'BOARD=1',
  ])
    assert.throws(() => checkJob(job({ env })), /env/, `принято: ${JSON.stringify(env)}`);
});

test('окружение процесса: адаптер, затем шаг; пустые объявления ничего не добавляют', () => {
  const context = {
    state: { env: { TFC_SCENE: 'adapter', ONLY_ADAPTER: '1' } },
    step: { env: { TFC_SCENE: 'step', ONLY_STEP: '2' } },
  };
  assert.deepEqual(stepEnvironment(context), {
    TFC_SCENE: 'step',
    ONLY_ADAPTER: '1',
    ONLY_STEP: '2',
  });
  assert.deepEqual(stepEnvironment({ state: {}, step: {} }), {});
  assert.throws(() => stepEnvironment({ state: { env: { tfc: '1' } }, step: {} }), /недопустимое имя/);
});

test('env.json кандидата читается один раз и убирается из копии шага', async (context) => {
  const game = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-env-'));
  context.after(() => fs.rm(game, { recursive: true, force: true }));
  const file = path.join(game, 'env.json');
  await fs.writeFile(file, JSON.stringify({ STAND_BOARD_NOMINAL: '15.5' }));
  assert.deepEqual(await candidateEnv(game), { STAND_BOARD_NOMINAL: '15.5' });
  assert.equal(await fs.stat(file).catch(() => null), null);
  assert.equal(await candidateEnv(game), null);
});

test('env.json кандидата: не JSON и недопустимое имя отклоняются', async (context) => {
  const game = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-env-'));
  context.after(() => fs.rm(game, { recursive: true, force: true }));
  const file = path.join(game, 'env.json');
  await fs.writeFile(file, 'BOARD=1');
  await assert.rejects(() => candidateEnv(game), /не JSON/);
  await fs.writeFile(file, JSON.stringify({ board: '1' }));
  await assert.rejects(() => candidateEnv(game), /недопустимое имя/);
});
