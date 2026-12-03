import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serveBridge } from '../bridge.mjs';
import { bridgeRequest, bridgeUpload } from '../bridge-client.mjs';
import { freezeJob } from '../bundle.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { ArtifactStore } from '../store.mjs';
import { pullTarget, requestTarget, submitTarget, waitTarget } from '../transport.mjs';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const TOKEN = 'ocworker-token-0123456789abcdef0123456789abcdef';
const OTHER_TOKEN = 'other-token-fedcba9876543210fedcba9876543210';

/** Фикстура задания: настоящий runner и очередь, вместо игры — shell-скрипт. */
async function makeInputs(root, name, script) {
  const base = path.join(root, name);
  const java = path.join(base, 'java');
  await fs.mkdir(path.join(java, 'bin'), { recursive: true });
  await fs.mkdir(path.join(base, 'pack'), { recursive: true });
  await fs.mkdir(path.join(base, 'candidate'), { recursive: true });
  const executable = path.join(java, 'bin', 'java');
  await fs.writeFile(executable, script);
  await fs.chmod(executable, 0o755);
  return base;
}

async function freezeFixture(root, sender, name, script) {
  const base = await makeInputs(root, name, script);
  const tree = { directory: path.join(base, 'pack') };
  const spec = {
    schemaVersion: 1,
    id: name,
    basePack: tree,
    candidate: { directory: path.join(base, 'candidate') },
    environment: {
      minecraft: { version: 'fixture', distribution: tree },
      loader: { version: 'fixture', distribution: tree },
      java: { version: 'fixture', distribution: { directory: path.join(base, 'java') } },
    },
    resources: { memoryMiB: 64, capabilities: [] },
    limits: { prepareSeconds: 30, totalSeconds: 60 },
    steps: [
      {
        id: 'server',
        kind: 'server',
        backend: 'jvm',
        after: [],
        timeoutSeconds: 20,
        launch: { args: [] },
        checks: [{ id: 'exit', type: 'process-exit' }],
        artifacts: ['logs'],
      },
    ],
  };
  return freezeJob(spec, sender, { base });
}

/** Worker и мост: отдельные каталоги, socket и токены; перезапуск — та же функция. */
async function startStack(root, { peers = { ocworker: { token: TOKEN } } } = {}) {
  const workerRoot = path.join(root, 'worker');
  const workerSocket = path.join(root, 'worker.sock');
  const bridgeRoot = path.join(root, 'bridge');
  const bridgeSocket = path.join(root, 'bridge.sock');
  await fs.mkdir(workerRoot, { recursive: true });
  const services = [];
  const stack = {
    workerRoot,
    workerSocket,
    bridgeRoot,
    bridgeSocket,
    peers,
    async startWorker() {
      const controller = new AbortController();
      const promise = serveQueue({
        root: workerRoot,
        socket: workerSocket,
        worker: { memoryMiB: 128, capabilities: [] },
        signal: controller.signal,
      });
      const service = { controller, promise, kind: 'worker' };
      services.push(service);
      stack.worker = service;
      for (let attempt = 0; attempt < 300; attempt++) {
        try {
          if ((await workerRequest(workerSocket, { path: '/health' })).ready) break;
        } catch {
          /* Worker ещё слушает socket. */
        }
        await sleep(20);
      }
      return service;
    },
    async startBridge() {
      const controller = new AbortController();
      const promise = serveBridge({
        root: bridgeRoot,
        socket: bridgeSocket,
        workerSocket,
        peers,
        signal: controller.signal,
      });
      const service = { controller, promise, kind: 'bridge' };
      services.push(service);
      stack.bridge = service;
      for (let attempt = 0; attempt < 300; attempt++) {
        try {
          const health = await bridgeRequest(bridgeSocket, { path: '/bridge/health', token: TOKEN });
          if (health.protocolVersion) break;
        } catch {
          /* Мост ещё слушает socket. */
        }
        await sleep(20);
      }
      return service;
    },
    async stop(service) {
      service.controller.abort(new Error('стоп службы'));
      await service.promise.catch(() => {});
      const index = services.indexOf(service);
      if (index >= 0) services.splice(index, 1);
      await fs.rm(service.kind === 'worker' ? workerSocket : bridgeSocket, { force: true });
    },
    async stopAll() {
      while (services.length) await stack.stop(services[services.length - 1]);
    },
  };
  await stack.startWorker();
  await stack.startBridge();
  return stack;
}

test('мост принимает задание, ждёт итог и отдаёт результаты', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-bridge-'));
  const stack = await startStack(root);
  context.after(async () => {
    await stack.stopAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const sender = new ArtifactStore(path.join(root, 'sender'));
  const target = { kind: 'bridge', socket: stack.bridgeSocket, token: TOKEN };
  const script = `#!/bin/sh
/bin/mkdir -p logs
printf 'BRIDGE LINE\\n' > logs/latest.log
`;
  const frozen = await freezeFixture(root, sender, 'fixture-bridge', script);
  const submitted = await submitTarget(frozen.ref, sender, target, { key: 'bridge-1', by: 'OpenCode' });
  const id = submitted.job.id;
  assert.match(id, /^stand-/);
  const final = await waitTarget(target, id, { timeout: 30 });
  assert.equal(final.reason, 'final');
  assert.equal(final.job.state, 'done');
  assert.equal(final.job.verdict, 'passed');
  // Пути worker отправителю не раскрываются.
  assert.equal(final.job.output, undefined);
  const log = await requestTarget(target, { path: `/jobs/${id}/log?stream=latest&step=server&tail=10` });
  assert.ok(log.lines.length);
  assert.match(log.lines.join('\n'), /BRIDGE LINE/);
  const destination = path.join(root, 'results');
  await pullTarget(target, final.job, destination);
  const result = JSON.parse(await fs.readFile(path.join(destination, 'result.json'), 'utf8'));
  assert.equal(result.verdict, 'passed');
  assert.match(await fs.readFile(path.join(destination, 'server', 'logs', 'latest.log'), 'utf8'), /BRIDGE LINE/);
  const jobs = await requestTarget(target, { path: '/jobs' });
  assert.equal(jobs.jobs.length, 1);
  assert.equal(jobs.jobs[0].id, id);
  assert.equal(jobs.identity.version, (await workerRequest(stack.workerSocket, { path: '/health' })).identity.version);
});

test('чужие задания и чужие пути мост не отдаёт', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-bridge-owner-'));
  const stack = await startStack(root, { peers: { ocworker: { token: TOKEN }, other: { token: OTHER_TOKEN } } });
  context.after(async () => {
    await stack.stopAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const sender = new ArtifactStore(path.join(root, 'sender'));
  const target = { kind: 'bridge', socket: stack.bridgeSocket, token: TOKEN };
  const other = { kind: 'bridge', socket: stack.bridgeSocket, token: OTHER_TOKEN };
  const frozen = await freezeFixture(root, sender, 'fixture-owner', '#!/bin/sh\n/bin/mkdir -p logs\n');
  const submitted = await submitTarget(frozen.ref, sender, target, { key: 'owner-1' });
  const id = submitted.job.id;
  await waitTarget(target, id, { timeout: 30 });
  // Второй отправитель не видит и не отменяет чужое задание.
  await assert.rejects(() => requestTarget(other, { path: `/jobs/${id}` }), /не найдено или принадлежит/);
  await assert.rejects(
    () => requestTarget(other, { path: `/jobs/${id}/cancel`, method: 'POST' }),
    /не найдено или принадлежит/,
  );
  const own = await requestTarget(other, { path: '/jobs' });
  assert.equal(own.jobs.length, 0);
  // Выход за каталог результатов невозможен.
  await assert.rejects(
    () => bridgeRequest(stack.bridgeSocket, { path: `/bridge/jobs/${id}/files/..%2F..%2Fetc%2Fpasswd`, token: TOKEN }),
    /Недопустимый путь/,
  );
  // Байты с чужим SHA256 мост не принимает и в CAS worker их не кладёт.
  const wrong = 'a'.repeat(64);
  const file = path.join(root, 'wrong.bin');
  await fs.writeFile(file, 'не то содержимое');
  const size = (await fs.stat(file)).size;
  await assert.rejects(
    () => bridgeUpload(stack.bridgeSocket, file, { sha256: wrong, size, token: TOKEN }),
    /SHA256 не совпал/,
  );
  const store = new ArtifactStore(path.join(stack.workerRoot, 'store'));
  assert.equal(await fs.lstat(store.file({ sha256: wrong })).catch(() => null), null);
  // Без верного токена мост не отвечает.
  await assert.rejects(
    () => bridgeRequest(stack.bridgeSocket, { path: '/bridge/health', token: 'wrong-token' }),
    /нужен токен/i,
  );
});

test('пересозданный socket worker и перезапуск моста не теряют доступ', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-bridge-restart-'));
  const stack = await startStack(root);
  context.after(async () => {
    await stack.stopAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const sender = new ArtifactStore(path.join(root, 'sender'));
  const target = { kind: 'bridge', socket: stack.bridgeSocket, token: TOKEN };
  const frozen = await freezeFixture(root, sender, 'fixture-restart', '#!/bin/sh\n/bin/mkdir -p logs\n');
  const submitted = await submitTarget(frozen.ref, sender, target, { key: 'restart-1' });
  await waitTarget(target, submitted.job.id, { timeout: 30 });
  // Служба worker перезапускается: socket пересоздаётся, мост продолжает работать.
  await stack.stop(stack.worker);
  await stack.startWorker();
  const again = await freezeFixture(root, sender, 'fixture-restart-2', '#!/bin/sh\n/bin/mkdir -p logs\n');
  const second = await submitTarget(again.ref, sender, target, { key: 'restart-2' });
  const final = await waitTarget(target, second.job.id, { timeout: 30 });
  assert.equal(final.job.state, 'done');
  // Мост перезапускается: владение заданием сохранено на диске.
  await stack.stop(stack.bridge);
  await stack.startBridge();
  const view = await requestTarget(target, { path: `/jobs/${submitted.job.id}` });
  assert.equal(view.job.id, submitted.job.id);
  const destination = path.join(root, 'results-after-restart');
  await pullTarget(target, view.job, destination);
  assert.ok(await fs.readFile(path.join(destination, 'result.json'), 'utf8'));
});
