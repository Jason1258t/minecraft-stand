import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { reason, requirements, windowsRefs, worldOwner } from '../slot.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { freezeJob } from '../bundle.mjs';
import { ArtifactStore } from '../store.mjs';
import { operations } from '../console/operations.mjs';
import { installedIdentity } from '../identity.mjs';

const defaults = {
  platform: 'linux',
  arch: 'x64',
  cpu: 12,
  maxCPU: 75,
  cpuQuota: 100,
  freeMiB: 13000,
  freeDiskMiB: 40000,
  diskReserveMiB: 1024,
  limitMiB: 4500,
  reserveMiB: 8192,
  limits: 'cgroup-v2',
  java: ['21'],
  profiles: ['light'],
  capabilities: ['jvm'],
  memoryMiB: 4096,
};
const spec = {
  schemaVersion: 1,
  id: 'pool-test',
  resources: { capabilities: ['jvm'], memoryMiB: 64 },
  limits: { prepareSeconds: 5, totalSeconds: 20 },
  steps: [
    {
      id: 'one',
      kind: 'server',
      backend: 'jvm',
      after: [],
      timeoutSeconds: 10,
      launch: { args: [] },
      checks: [{ type: 'process-exit', id: 'exit' }],
      artifacts: [],
    },
  ],
};
test('Давность, нагрузка, резерв хоста и закреплённый профиль закрывают выдачу', () => {
  const slot = { ...defaults, refs: ['ref'], observedAt: Date.now() };
  const need = requirements({ ...spec, environment: { java: { version: '21' } } }, { sha256: 'ref' });
  assert.equal(reason(slot, need), null);
  for (const patch of [
    { observedAt: Date.now() - 12000 },
    { observedAt: Date.now() + 15000 },
    { cpu: 75 },
    { cpu: null },
    { busy: true },
    { limits: null },
    { paused: true },
    { freeMiB: 12691 },
    { freeDiskMiB: 512 },
    { profiles: [] },
    { refs: [] },
    { capabilities: [] },
    { java: ['17'] },
  ])
    assert.ok(reason({ ...slot, ...patch }, need));
  for (const patch of [{ arch: 'arm64' }, { platform: 'darwin' }, { memoryMiB: 4097 }, { headless: false }])
    assert.ok(reason(slot, { ...need, ...patch }));
});
async function until(call) {
  for (let i = 0; i < 180; i++) {
    const value = await call();
    if (value) return value;
    await delay(60);
  }
  throw new Error('Не дождались состояния');
}

test('Общая очередь, параллельные слоты, пауза, разрыв после записи, сверка после рестарта без вторичной выдачи', async (t) => {
  const root = await fs.mkdtemp('/tmp/pool-test-'),
    socket = root + '/worker.sock',
    store = new ArtifactStore(root + '/store');
  const identity = await installedIdentity();
  let queue, controller;
  const servers = [],
    nodes = [],
    posted = [],
    results = new Map();
  t.after(async () => {
    controller?.abort();
    await queue;
    for (const server of servers) server.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  const tree = { directory: 'empty' };
  await fs.mkdir(root + '/empty');
  const env = { version: '21', distribution: tree };
  const { ref } = await freezeJob(
    { ...spec, environment: { java: env, minecraft: env, loader: env }, candidate: tree, basePack: tree },
    store,
    { base: root },
  );
  const tokenFile = root + '/token';
  await fs.writeFile(tokenFile, randomUUID());
  let duringUpload = false,
    observedUpload = false;
  let connected = false;
  for (const nodeId of ['mac', 'windows', 'home-server']) {
    const slotId = randomUUID(),
      target = { kind: 'bridge', socket: root + '/' + nodeId, tokenFile };
    nodes.push({ nodeId, slotId, target });
    const server = createServer(async (req, res) => {
      const send = (v) => res.end(JSON.stringify(v));
      if (nodeId === 'home-server' && req.url === '/bridge/slot' && duringUpload) observedUpload = true;
      if (nodeId === 'home-server' && req.url.startsWith('/bridge/blobs/') && !observedUpload && !duringUpload) {
        duringUpload = true;
        await delay(2400);
        duringUpload = false;
      }
      if (req.url === '/bridge/slot')
        return send({
          ...defaults,
          freeMiB: 16000,
          vmPeakMiB: 6000,
          nodeId,
          slotId,
          identity,
          refs: [ref.sha256],
          observedAt: Date.now(),
        });
      if (req.url.startsWith('/bridge/blobs/'))
        return send({ present: true, size: (await fs.stat(store.file({ sha256: req.url.split('/').pop() }))).size });
      if (req.url === '/bridge/jobs') {
        const job = JSON.parse(Buffer.concat(await req.toArray()));
        posted.push(nodeId);
        results.set(job.id, { ...job, worker: identity, state: 'running', seq: 1 });
        if (nodeId === 'home-server') return res.destroy();
        return send({ job: results.get(job.id) });
      }
      if (nodeId === 'home-server' && !connected) return res.destroy();
      const id = req.url.split('/')[3];
      if (req.url.endsWith('/cancel'))
        Object.assign(results.get(id), { state: 'cancelled', verdict: 'failed', finishedAt: new Date().toISOString() });
      send({ job: results.get(id) });
    });
    server.listen(target.socket);
    await once(server, 'listening');
    servers.push(server);
  }
  const call = (path, body) => workerRequest(socket, { path, method: body ? 'POST' : 'GET', body });
  const start = async () => {
    controller = new AbortController();
    queue = serveQueue({
      root,
      socket,
      worker: { capabilities: [], memoryMiB: 1, pool: { nodes } },
      signal: controller.signal,
    });
    await until(async () => (await call('/health').catch(() => null))?.ready);
  };
  await start();
  await assert.rejects(
    serveQueue({ root, socket: root + '/other.sock', worker: { capabilities: [], memoryMiB: 1, pool: { nodes } } }),
    /живой worker/,
  );
  const ui = operations({ socket, profiles: [] });
  const command = { action: 'pauseNode', nodeId: 'windows', revision: 0 };
  await assert.rejects(ui.mutate(command, { role: 'operator', name: 'test' }), /администратора/);
  await ui.mutate(command, { role: 'admin', name: 'test' });
  await assert.rejects(call('/control', { ...command, actor: 'admin' }), /изменилось/);
  await call('/control', { action: 'pause', actor: 'admin', revision: 1 });
  const post = (key) => call('/jobs', { key, ref });
  const [{ job: a }, { job: same }] = await Promise.all([post('one'), post('one')]);
  assert.equal(a.id, same.id);
  await assert.rejects(call('/jobs', { key: 'one', ref, note: 'другие входы' }), /другими/);
  const { job: b } = await post('two');
  await until(async () => (await call('/jobs/' + b.id)).job.waiting?.includes('Пауза'));
  assert.equal(posted.length, 0);
  await call('/control', { action: 'resume', actor: 'admin', revision: 2 });
  await until(() => posted.length === 2);
  assert.ok(observedUpload);
  assert.equal(results.get(a.id).binding.nodeId, 'home-server');
  assert.equal(results.get(b.id).binding.nodeId, 'mac');
  const { job: c } = await post('three');
  await until(async () => (await call('/jobs/' + c.id)).job.waiting?.includes('Пауза'));
  await call('/control', { ...command, actor: 'admin', revision: 3, action: 'resumeNode' });
  await until(() => posted.length === 3);
  assert.equal(results.get(c.id).binding.nodeId, 'windows');
  await call('/control', { ...command, nodeId: 'home-server', revision: 4, actor: 'admin' });
  assert.equal(results.get(a.id).state, 'running');
  controller.abort();
  await queue;
  await start();
  const page = await ui.overview();
  assert.equal(page.pool.nodes[0].paused, true);
  assert.equal(page.jobs.find((j) => j.id === a.id).nodeId, 'home-server');
  assert.equal((await post('one')).job.id, a.id);
  await assert.rejects(call('/jobs/' + a.id + '/retry', { key: 'no' }), /Повтор/);
  assert.equal((await call('/jobs/' + a.id)).job.uncertain, true);
  connected = true;
  Object.assign(results.get(a.id), { state: 'done', verdict: 'passed', finishedAt: new Date().toISOString() });
  await until(async () => (await call('/jobs/' + a.id)).job.state === 'done');
  await call('/jobs/' + b.id + '/cancel', {});
  await until(async () => (await call('/jobs/' + b.id)).job.state === 'cancelled');
  assert.equal(posted.length, 3);
});

test(
  'Выделенный слот Mac, два моста, доступ к отчёту и выборочная выгрузка',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { serveBridge } = await import('../bridge.mjs');
    const { requestTarget, waitTarget, pullTarget } = await import('../transport.mjs');
    const root = await fs.mkdtemp('/tmp/stand-slot-');
    const store = new ArtifactStore(root + '/pool/store');
    await fs.mkdir(root + '/mock/bin', { recursive: true });
    await fs.mkdir(root + '/pack');
    await fs.writeFile(root + '/mock/bin/java', '#!/bin/sh\necho "$@"\n/bin/sleep 1\n', { mode: 0o700 });
    const tree = { directory: 'pack' },
      env = { version: '21', distribution: tree };
    const { ref } = await freezeJob(
      {
        ...spec,
        environment: { java: { ...env, distribution: { directory: 'mock' } }, minecraft: env, loader: env },
        candidate: tree,
        basePack: tree,
      },
      store,
      { base: root },
    );
    const stops = [];
    t.after(async () => {
      for (const stop of stops.reverse()) await stop();
      await fs.rm(root, { force: true, recursive: true });
    });
    async function start(name, role, permissions) {
      const controller = new AbortController(),
        signal = controller.signal;
      const socket = root + '/' + name + '.sock',
        workerSocket = root + '/' + name + '/worker.sock',
        token = randomUUID(),
        tokenFile = root + '/' + name + '.key';
      await fs.writeFile(tokenFile, token, { mode: 0o600 });
      const queue = serveQueue({
        root: root + '/' + name,
        worker: { memoryMiB: 64, capabilities: ['jvm'], ...role },
        signal,
      });
      const bridge = serveBridge({
        socket,
        workerSocket,
        root: root + '/' + name + '-bridge',
        peers: { test: { token, ...permissions } },
        signal,
      });
      stops.push(async () => {
        controller.abort();
        await Promise.all([queue, bridge]);
      });
      const target = { kind: 'bridge', socket, tokenFile };
      await until(async () => (await requestTarget(target, { path: '/health' }).catch(() => null))?.ready);
      return target;
    }
    const target = await start(
      'mac',
      {
        slot: {
          nodeId: 'mac',
          refs: [ref.sha256],
          profiles: ['light'],
          java: ['21'],
          reserveMiB: 128,
          limitMiB: 256,
          cpuQuota: 100,
          maxCPU: 100,
        },
      },
      { slot: true },
    );
    const { slotId } = await requestTarget(target, { path: '/slot' });
    const sender = await start('pool', { pool: { nodes: [{ nodeId: 'mac', slotId, target }] } }, {});
    const snapshot = await requestTarget(sender, { path: '/pool' });
    assert.deepEqual(
      snapshot.nodes.map((n) => n.configured),
      [false, false, true],
    );
    const socket = root + '/pool/worker.sock';
    await assert.rejects(workerRequest(socket, { method: 'POST', path: '/retention', body: { days: 30 } }), /узле/);
    await assert.rejects(
      workerRequest(socket, {
        method: 'POST',
        path: '/control',
        body: { action: 'pauseNode', actor: 'admin', nodeId: 'windows', revision: 0 },
      }),
      /Неизвестный/,
    );
    await assert.rejects(requestTarget(sender, { path: '/slot' }));
    await assert.rejects(
      requestTarget(sender, {
        path: '/pool',
        method: 'POST',
        body: { action: 'pauseNode', nodeId: 'mac', revision: 0 },
      }),
    );
    const { job } = await requestTarget(sender, { path: '/jobs', method: 'POST', body: { key: 'test', ref } });
    const history = await requestTarget(sender, { path: '/history', method: 'POST', body: { key: 'test' } });
    assert.equal(history.jobs[0].id, job.id);
    assert.equal(history.scopes[0].peer, true);
    await assert.rejects(requestTarget(sender, { path: '/history', method: 'POST', body: { peer: 'other' } }));
    const { job: result } = await waitTarget(sender, job.id, { timeout: 12 });
    assert.equal(result.verdict, 'passed', JSON.stringify(result));
    assert.equal(result.binding.slotId, slotId);
    assert.equal(result.output, undefined);
    const log = await requestTarget(sender, { path: '/jobs/' + job.id + '/log?step=one&stream=stdout&tail=1' });
    assert.match(log.lines[0], /headless=true/);
    const ui = operations({ socket: root + '/pool/worker.sock', profiles: [] });
    await until(async () => (await ui.detail(job.id)).receipt);
    await pullTarget(sender, result, root + '/out');
    const passport = JSON.parse(await fs.readFile(root + '/out/passport.json'));
    assert.equal(passport.slotId, slotId);
    assert.equal(passport.job.sha256, ref.sha256);
    assert.deepEqual(await fs.readdir(root + '/mac/jobs/' + job.id + '/work'), []);
  },
);

test('Команда SSH принимает только протокол слота, проверяет ключ и поток входа', async (t) => {
  const { slotCommand } = await import('../slot-ssh.mjs');
  const { Readable } = await import('node:stream');
  const { serveBridge } = await import('../bridge.mjs');
  const { createHash } = await import('node:crypto');
  const root = await fs.mkdtemp('/tmp/stand-ssh-'),
    socket = root + '/bridge.sock',
    workerSocket = root + '/worker.sock',
    token = randomUUID();
  const controller = new AbortController(),
    signal = controller.signal;
  const queue = serveQueue({ root, worker: { memoryMiB: 64, capabilities: [] }, signal });
  const bridge = serveBridge({
    socket,
    workerSocket,
    root: root + '/bridge',
    peers: { test: { token, slot: true } },
    signal,
  });
  t.after(async () => {
    controller.abort();
    await Promise.all([bridge, queue]);
    await fs.rm(root, { force: true, recursive: true });
  });
  await until(async () => (await workerRequest(workerSocket).catch(() => null))?.ready);
  const bytes = Buffer.alloc(80000, 74);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = '/blobs/' + sha256;
  const call = (options, data = Buffer.alloc(0)) =>
    slotCommand(
      socket,
      Readable.from([
        Buffer.from(JSON.stringify({ token, method: 'GET', path, ...options })),
        Buffer.concat([Buffer.from('\n'), data.subarray(0, 20)]),
        data.subarray(20),
      ]),
    );
  await assert.rejects(call({ path: '/control', method: 'POST' }), /Недопустимый/);
  await assert.rejects(call({ token: 'wrong' }), /токен/);
  assert.equal((await call({})).present, false);
  assert.equal((await call({ method: 'PUT', size: bytes.length }, bytes)).sha256, sha256);
  assert.equal((await call({})).size, bytes.length);
});

test('Продолжение доступно только владельцу мира на исходном физическом слоте', () => {
  const binding = { nodeId: 'home-server', slotId: randomUUID() };
  const world = { fromJob: 'parent', sourceStep: 'one', input: { sha256: 'world' } };
  const spec = { steps: [{ world }] };
  const jobs = new Map([
    [
      'parent',
      { peer: 'owner', state: 'done', verdict: 'passed', binding, worlds: [{ step: 'one', sha256: 'world' }] },
    ],
  ]);
  const owner = worldOwner(spec, jobs, 'owner');
  assert.deepEqual(owner, binding);
  const slot = { ...defaults, ...binding, observedAt: Date.now(), refs: ['allowed'] };
  const need = { owner, headless: true, memoryMiB: 64, capabilities: [], java: '21', profile: 'light', ref: 'allowed' };
  assert.equal(reason(slot, need), null);
  assert.match(reason({ ...slot, slotId: randomUUID() }, need), /Мир/);
  assert.match(reason({ ...slot, nodeId: 'mac' }, need), /Мир/);
  assert.throws(() => worldOwner(spec, jobs, 'other'), /мира/);
  world.input.sha256 = 'foreign';
  assert.throws(() => worldOwner(spec, jobs, 'owner'), /мира/);
  delete world.fromJob;
  assert.throws(() => worldOwner(spec, jobs, 'owner'), /мира/);
});
test('Windows оставляет 8 ГиБ после пика VM и до подтверждения выдаёт только пробу', () => {
  const slot = {
    ...defaults,
    nodeId: 'windows',
    refs: ['smoke', 'full'],
    limitMiB: 5120,
    vmPeakMiB: 6656,
    observedAt: Date.now(),
    freeMiB: 14848,
  };
  assert.equal(reason(slot), null);
  for (const patch of [{ freeMiB: 14847 }, { reserveMiB: 8191 }, { vmPeakMiB: 5120 }, { vmPeakMiB: null }])
    assert.ok(reason({ ...slot, ...patch }));
  const identity = { sha256: 'runner' };
  const jobs = new Map([
    [
      'id',
      {
        state: 'done',
        verdict: 'passed',
        binding: { nodeId: 'windows', slotId: 'slot', identity },
        ref: { sha256: 'smoke' },
      },
    ],
  ]);
  const cfg = { canaryRef: 'smoke', refs: slot.refs };
  assert.deepEqual(windowsRefs(cfg, jobs, 'slot', identity), ['smoke']);
  cfg.confirmedJob = 'id';
  assert.deepEqual(windowsRefs(cfg, jobs, 'slot', identity), slot.refs);
  assert.throws(() => windowsRefs(cfg, jobs, 'new', identity));
  assert.throws(() => windowsRefs(cfg, jobs, 'slot', { sha256: 'other' }));
  jobs.get('id').verdict = 'failed';
  assert.throws(() => windowsRefs(cfg, jobs, 'slot', identity));
});
