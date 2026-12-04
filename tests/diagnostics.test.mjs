import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freezeJob, transferJob } from '../bundle.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest, workerRequestBytes } from '../queue-client.mjs';
import { ArtifactStore } from '../store.mjs';
import { applyKubejsWebServer } from '../adapters/kubejs-web.mjs';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function makeInputs(root, name, { java, jcmd }) {
  const base = path.join(root, name);
  const javaDir = path.join(base, 'java', 'bin');
  await fs.mkdir(javaDir, { recursive: true });
  await fs.mkdir(path.join(base, 'pack'), { recursive: true });
  await fs.mkdir(path.join(base, 'candidate'), { recursive: true });
  for (const [file, script] of [
    ['java', java],
    ['jcmd', jcmd],
  ]) {
    const executable = path.join(javaDir, file);
    await fs.writeFile(executable, script);
    await fs.chmod(executable, 0o755);
  }
  return base;
}

async function submitFixture({ root, sender, workerStore, socket, name, java, jcmd, timeoutSeconds = 2 }) {
  const base = await makeInputs(root, name, { java, jcmd });
  const tree = { directory: path.join(base, 'pack') };
  const candidate = { directory: path.join(base, 'candidate') };
  const javaDir = { directory: path.join(base, 'java') };
  const spec = {
    schemaVersion: 1,
    id: name,
    basePack: tree,
    candidate,
    environment: {
      minecraft: { version: 'fixture', distribution: tree },
      loader: { version: 'fixture', distribution: tree },
      java: { version: 'fixture', distribution: javaDir },
    },
    resources: { memoryMiB: 64, capabilities: [] },
    limits: { prepareSeconds: 30, totalSeconds: 60 },
    steps: [
      {
        id: 'server',
        kind: 'server',
        backend: 'jvm',
        after: [],
        timeoutSeconds,
        launch: { args: [] },
        checks: [{ id: 'exit', type: 'process-exit' }],
        artifacts: ['logs'],
      },
    ],
  };
  const frozen = await freezeJob(spec, sender, { base });
  await transferJob(frozen.ref, sender, workerStore);
  const submitted = await workerRequest(socket, {
    method: 'POST',
    path: '/jobs',
    body: { ref: frozen.ref, key: name },
  });
  return submitted.job.id;
}

async function waitFinal(socket, job) {
  return workerRequest(socket, { path: `/jobs/${job}/wait?timeout=30&since=0`, timeoutSeconds: 40 });
}

test('отмена шага сохраняет консоль и дамп потоков, отчёт включает их', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-diagnostics-'));
  const workerRoot = path.join(root, 'worker');
  const socket = path.join(root, 'worker.sock');
  const sender = new ArtifactStore(path.join(root, 'sender'));
  const workerStore = new ArtifactStore(path.join(workerRoot, 'store'));
  const controller = new AbortController();
  await fs.mkdir(workerRoot, { recursive: true });
  await fs.writeFile(path.join(workerRoot, 'worker.json'), JSON.stringify({ memoryMiB: 128, capabilities: [] }));
  const serving = serveQueue({
    root: workerRoot,
    socket,
    worker: { memoryMiB: 128, capabilities: [] },
    signal: controller.signal,
  });
  context.after(async () => {
    controller.abort(new Error('test done'));
    await serving;
    await fs.rm(root, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await workerRequest(socket, { path: '/health' })).ready) break;
    } catch {
      /* Worker ещё слушает socket. */
    }
    await sleep(20);
  }

  const job = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-timeout',
    java: `#!/bin/sh
/bin/mkdir -p logs
printf 'CONSOLE LINE\\n'
/bin/sleep 30
`,
    jcmd: `#!/bin/sh
printf 'FAKE THREAD DUMP pid=%s\\n' "$1"
`,
  });
  const final = await waitFinal(socket, job);
  assert.equal(final.job.state, 'done');

  let list = { reports: [] };
  for (let attempt = 0; attempt < 100 && !list.reports.length; attempt++) {
    list = await workerRequest(socket, { path: '/reports' });
    if (!list.reports.length) await sleep(50);
  }
  assert.equal(list.reports.length, 1);
  const report = list.reports[0];
  // Консоль процесса и дамп потоков попадают в отчёт: без них зависшая фаза не видна.
  assert.ok(
    report.files.some((f) => f.name === 'server/stdout.log'),
    'stdout.log должен быть в отчёте',
  );
  assert.ok(
    report.files.some((f) => f.name === 'server/thread-dump.txt'),
    'дамп потоков должен быть в отчёте',
  );

  const dump = await workerRequestBytes(socket, {
    path: `/reports/${job}/content?file=${encodeURIComponent('server/thread-dump.txt')}`,
  });
  assert.match(dump.toString('utf8'), /FAKE THREAD DUMP pid=/);
  const console_ = await workerRequestBytes(socket, {
    path: `/reports/${job}/content?file=${encodeURIComponent('server/stdout.log')}`,
  });
  assert.match(console_.toString('utf8'), /CONSOLE LINE/);

  const result = JSON.parse(
    (
      await workerRequestBytes(socket, {
        path: `/reports/${job}/content?file=${encodeURIComponent('result.json')}`,
      })
    ).toString('utf8'),
  );
  const step = result.steps[0].result;
  assert.equal(step.process.status, 'timeout');
  assert.equal(step.diagnostics.threadDump, 'thread-dump.txt');
});

test('веб-сервер KubeJS выключается в копии шага, остальные ключи сохраняются', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-kubejs-web-'));
  context.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = path.join(root, 'kubejs', 'config', 'web_server.json');
  await fs.mkdir(path.dirname(file), { recursive: true });

  await fs.writeFile(file, JSON.stringify({ enabled: true, port: 61423, public_address: '', auth: 'токен' }));
  const state = await applyKubejsWebServer(root);
  assert.equal(state.present, true);
  assert.equal(state.enabled, false);
  assert.equal(state.changed, true);
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(config.enabled, false);
  assert.equal(config.port, 61423);
  assert.equal(config.auth, 'токен');

  // Уже выключенный сервер не трогаем.
  const second = await applyKubejsWebServer(root);
  assert.equal(second.changed, false);
  assert.equal(second.enabled, false);

  // Явное включение оставляет конфигурацию сборки как есть.
  await fs.writeFile(file, JSON.stringify({ enabled: true, port: 61423 }));
  const kept = await applyKubejsWebServer(root, { enabled: true });
  assert.equal(kept.enabled, true);
  assert.equal(kept.changed, false);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).enabled, true);

  // Нечитаемый конфиг: сервер всё равно не поднимается.
  await fs.writeFile(file, 'не json');
  const broken = await applyKubejsWebServer(root);
  assert.equal(broken.enabled, false);
  assert.ok(broken.error);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).enabled, false);

  // Конфига нет — включать нечего.
  await fs.rm(file);
  const absent = await applyKubejsWebServer(root);
  assert.equal(absent.present, false);
  assert.equal(absent.enabled, false);
  assert.equal(absent.changed, false);
});
