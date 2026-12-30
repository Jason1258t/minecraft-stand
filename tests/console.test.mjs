import net from 'node:net';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { planRetention } from '../retention.mjs';
import { gameWindow } from '../console/window.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { request } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { freezeJob } from '../bundle.mjs';
import { ArtifactStore } from '../store.mjs';
import { startConsole } from '../console/server.mjs';
import { sha } from '../console/operations.mjs';

test('Консоль и CLI используют одну очередь, сохраняют квитанции и разделяют права', async (t) => {
  const root = await fs.mkdtemp('/tmp/stand-web-');
  const socket = root + '/worker.sock',
    listen = root + '/console.sock';
  const store = new ArtifactStore(root + '/store');
  const worker = { memoryMiB: 128, capabilities: [] };
  const origin = 'http://localhost:20488';
  let queue, controller, stop;
  async function start() {
    controller = new AbortController();
    queue = serveQueue({ root, socket, worker, signal: controller.signal });
    for (let i = 0; i < 200; i++) {
      if ((await workerRequest(socket).catch(() => null))?.ready) return;
      await delay(20);
    }
    throw new Error('Исполнитель не запустился');
  }
  t.after(async () => {
    await stop?.();
    controller.abort();
    await queue;
    await fs.rm(root, { recursive: true, force: true });
  });
  await start();
  await fs.mkdir(root + '/pack');
  await fs.mkdir(root + '/java/bin', { recursive: true });
  await fs.writeFile(
    root + '/java/bin/java',
    '#!/bin/sh\n/bin/mkdir logs world\necho fixture > world/level.dat\necho "token=example" > logs/latest.log\necho test >> logs/latest.log\n/bin/sleep 1\n',
    { mode: 0o755 },
  );
  const tree = { directory: 'pack' };
  const { ref } = await freezeJob(
    {
      id: 'console-test',
      schemaVersion: 1,
      basePack: tree,
      candidate: tree,
      environment: {
        minecraft: { version: 'test', distribution: tree },
        loader: { version: 'test', distribution: tree },
        java: { version: 'test', distribution: { directory: 'java' } },
      },
      resources: { memoryMiB: 64, capabilities: [] },
      limits: { totalSeconds: 30, prepareSeconds: 10 },
      steps: [
        {
          id: 'one',
          kind: 'server',
          backend: 'jvm',
          after: [],
          timeoutSeconds: 10,
          launch: { args: [] },
          checks: [{ type: 'process-exit', id: 'exit' }],
          artifacts: ['logs', 'world'],
        },
      ],
    },
    store,
    { base: root },
  );
  const keys = ['viewer', 'operator', 'admin', 'other'].map(() => randomBytes(32).toString('hex'));
  const users = keys.map((key, i) => ({
    name: 'demo' + i,
    sha256: sha(key),
    role: ['viewer', 'operator', 'admin', 'operator'][i],
    download: i === 2,
  }));
  const config = {
    socket,
    listen,
    origin,
    state: root + '/state',
    users: root + '/users.json',
    name: 'local',
    profiles: [{ name: 'test', ref: ref.sha256, stand: true, window: true }],
  };
  await fs.writeFile(config.users, JSON.stringify(users));
  stop = await startConsole(config);
  const api = (route, body, i = 2, key = randomUUID(), url = origin) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          agent: false,
          socketPath: listen,
          path: '/api/v1/' + route,
          method: body ? 'POST' : 'GET',
          headers: {
            host: new URL(origin).host,
            origin: url,
            authorization: 'Bearer ' + keys[i],
            'content-type': 'application/json',
            'idempotency-key': key,
          },
        },
        async (res) => {
          const bytes = Buffer.concat(await res.toArray());
          const data = bytes.toString();
          resolve({
            status: res.statusCode,
            ...(res.headers['content-type'].startsWith('application/json') ? JSON.parse(data) : { text: data, bytes }),
          });
        },
      );
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const action = (body, i, key) => api('actions', body, i, key);
  const submit = { action: 'submit', ref: ref.sha256 };
  assert.equal((await action(submit, 0)).status, 403);
  assert.equal((await action({ ...submit, command: 'test' })).status, 422);
  assert.equal((await api('overview', null, 2, randomUUID(), 'https://invalid.example')).status, 403);
  assert.equal((await api('validate?ref=' + ref.sha256)).status, 200);
  assert.equal((await action({ action: 'pause', revision: 0 })).status, 200);
  const key = randomUUID();
  // Порядок прихода двух запросов не определён. Оба ответа об успехе обязаны назвать один ID.
  const [first, duplicate] = (await Promise.all([action(submit, 1, key), action(submit, 1, key)])).sort(
    (a, b) => a.status - b.status,
  );
  if (duplicate.status === 200) assert.equal(duplicate.data.id, first.data.id);
  assert.ok([200, 503].includes(duplicate.status));
  assert.equal(first.status, 200);
  const { id } = first.data;
  assert.equal((await api('history', { key, consoleKey: true }, 1)).data.jobs[0].id, id);
  assert.equal((await api('history', { key, consoleKey: true }, 3)).data.jobs.length, 0);
  const history = await api('history', { id }, 0);
  assert.equal(history.data.jobs[0].id, id);
  assert.equal(history.data.jobs[0].state, 'queued');
  assert.ok(!JSON.stringify(history).includes(key));
  assert.equal((await api('history', { id }, 0, key, 'https://invalid.example')).status, 403);
  assert.equal((await api('history', { action: 'cancel', id }, 0)).data.outcome, 'unknown');
  assert.equal((await action({ ...submit, ref: 'a'.repeat(64) }, 1, key)).status, 409);
  assert.equal((await action({ action: 'cancel', id }, 3)).status, 403);
  await stop();
  controller.abort();
  await queue;
  await start();
  stop = await startConsole(config);
  assert.equal((await api('reconcile', submit, 1, key)).data.id, id);
  assert.equal((await api('reconcile', submit, 1)).status, 404);
  assert.equal((await action(submit, 1, key)).data.id, id);
  const snapshot = await workerRequest(socket, { path: '/jobs' });
  assert.equal(snapshot.jobs.length, 1);
  assert.equal(snapshot.jobs[0].state, 'queued');
  assert.equal((await action({ action: 'priority', id, revision: 1, priority: 1 })).status, 200);
  const reserve = { action: 'reserve', id, client: 'client1', revision: 2, minutes: 1 };
  assert.equal((await action({ ...reserve, port: 1234 })).status, 422);
  const lease = (await action(reserve, 1)).data.lease;
  assert.equal((await action({ ...reserve, revision: 3 })).status, 409);
  assert.equal((await action({ action: 'resume', revision: 3 })).status, 200);
  assert.equal((await action({ action: 'open', revision: 4, lease: lease.id }, 3)).status, 409);
  assert.equal((await action({ action: 'open', revision: 4, lease: lease.id }, 1)).status, 200);
  const result = await workerRequest(socket, { path: '/jobs/' + id + '/wait?timeout=12' });
  assert.equal(result.job.verdict, 'passed');
  const log = (await api('jobs/' + id + '/log?step=one&stream=latest')).data;
  assert.ok(log.lines.includes('test'));
  assert.ok(!JSON.stringify(log).includes('example'));
  let job;
  for (let i = 0; i < 100; i++) {
    job = (await api('jobs/' + id)).data;
    if (job?.receipt) break;
    await delay(30);
  }
  assert.equal(job.receipt.verdict, result.job.verdict);
  assert.equal(job.ref, ref.sha256);
  const archive = 'jobs/' + id + '/archive/';
  assert.equal((await api(archive + job.worlds[0].sha256, null, 0)).status, 403);
  assert.equal((await api(archive + 'b'.repeat(64))).status, 404);
  const bytes = gunzipSync((await api(archive + job.worlds[0].sha256)).bytes);
  const unpacked = new Map();
  for (let offset = 0; bytes[offset];) {
    const name = bytes
      .subarray(offset, offset + 100)
      .toString()
      .split('\x00')[0];
    const size = parseInt(bytes.subarray(offset + 124, offset + 135).toString(), 8);
    offset += 512;
    unpacked.set(name, bytes.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  assert.equal(sha(unpacked.get('manifest.json')), job.worlds[0].sha256);
  const manifest = JSON.parse(unpacked.get('manifest.json'));
  assert.equal(sha(unpacked.get('world/level.dat')), manifest.files[0].sha256);
  assert.equal(unpacked.get('world/level.dat').toString(), 'fixture\n');
  const file = 'jobs/' + id + '/files/' + job.files[0].id;
  assert.equal((await api(file, null, 0)).status, 403);
  assert.match((await api(file)).text, /скрыто/);
  assert.equal((await api('overview')).data.control.lease, null);
  assert.equal((await action({ action: 'retry', id })).status, 409);
  assert.equal((await api('audit', null, 0)).status, 403);
  assert.ok((await api('audit')).data.some((event) => event.outcome.startsWith('выдано')));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(root + '/reports.db');
  db.prepare('DELETE FROM reports WHERE id=?').run(id);
  db.close();
  const fallback = (await api('jobs/' + id)).data;
  assert.equal(fallback.direct, true);
  assert.deepEqual(fallback.receipt, job.receipt);
  assert.equal(fallback.files[0].blob, true);
  assert.match((await api('jobs/' + id + '/files/' + fallback.files[0].id)).text, /скрыто/);
  const revision = (await api('overview')).data.control.revision;
  await action({ action: 'pause', revision });
  const waiting = (await action(submit, 1)).data;
  await action({ ...reserve, id: waiting.id, revision: revision + 1 }, 1);
  await stop();
  controller.abort();
  await queue;
  const dispatch = root + '/dispatch.json';
  const state = JSON.parse(await fs.readFile(dispatch));
  state.lease.until = Date.now() - 1;
  await fs.writeFile(dispatch, JSON.stringify(state));
  await start();
  stop = await startConsole(config);
  assert.equal((await api('jobs/' + waiting.id)).data.state, 'cancelled');
  assert.equal((await api('overview')).data.control.lease, null);
  const second = (await action({ action: 'retry', id: waiting.id }, 1)).data;
  assert.notEqual(second.id, waiting.id);
  assert.equal(second.ref, waiting.ref);
  assert.equal((await action({ action: 'cancel', id: second.id }, 1)).data.state, 'cancelled');
  users[1].until = Date.now() - 1;
  await fs.writeFile(config.users, JSON.stringify(users));
  assert.equal((await api('overview', null, 1)).status, 401);
});

test('План хранения защищает уникальные данные и отменяется при изменении копии', async (t) => {
  const root = await fs.mkdtemp('/tmp/stand-keep-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const name = 'step/stdout.log',
    file = { name, size: 3, sha256: sha('old') };
  const a = root + '/out',
    b = root + '/report';
  for (const dir of [a, b]) {
    await fs.mkdir(dir + '/step', { recursive: true });
    await fs.writeFile(dir + '/' + name, 'old');
  }
  const reports = { dir: () => b, list: () => [{ createdAt: 0, id: 'id', jobId: 'id', files: [file] }] };
  const jobs = new Map([['id', { id: 'id', output: a, finishedAt: 1 }]]);
  const input = { reports, jobs, before: Date.now(), days: 30 };
  const preview = await planRetention(input);
  assert.equal(preview.bytes, 3);
  await fs.writeFile(b + '/' + name, 'new');
  await assert.rejects(planRetention({ ...input, confirm: preview.plan }), /План/);
  await fs.writeFile(b + '/' + name, 'old');
  await planRetention({ ...input, confirm: preview.plan });
  assert.equal((await fs.stat(a + '/' + name)).ino, (await fs.stat(b + '/' + name)).ino);
  assert.equal((await planRetention(input)).bytes, 0);
});
test('Закрытый слот пропускает одного клиента и рвёт соединение при отзыве', async (t) => {
  const state = await fs.mkdtemp('/tmp/play-');
  const users = state + '/users';
  await fs.writeFile(users, JSON.stringify([{ name: 'owner', role: 'operator' }]));
  const echo = net.createServer((client) => {
    client.on('error', () => {});
    client.pipe(client);
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const lease = {
    id: 'one',
    client: 'game',
    actor: 'owner',
    ref: 'ref',
    job: 'job',
    openedAt: 1,
    until: Date.now() + 60000,
  };
  const config = {
    state,
    users,
    profiles: [{ stand: true, ref: 'ref', window: { client: 'game', port: echo.address().port } }],
  };
  const call = async (route, body) => {
    if (body) {
      lease.lastAttempt = Date.now();
      lease.rejoin = false;
    }
    return route === '/control'
      ? { lease, revision: 1 }
      : { job: { stage: 'execute', ref: { sha256: 'ref' }, state: 'running' } };
  };
  const access = gameWindow(config, call, () => {});
  t.after(async () => {
    access.stop();
    echo.close();
    await fs.rm(state, { recursive: true, force: true });
  });
  await access.sync();
  const client = () => net.connect(access.path('one'));
  const first = client();
  first.write('ping');
  assert.equal((await once(first, 'data'))[0].toString(), 'ping');
  await once(client(), 'close');
  first.end();
  await once(first, 'close');
  await delay(25);
  await once(client(), 'close');
  lease.rejoin = true;
  const second = client();
  second.write('ping');
  await once(second, 'data');
  const closed = once(second, 'close');
  lease.closing = true;
  await access.sync();
  await closed;
  assert.equal(access.path('one'), null);
});
