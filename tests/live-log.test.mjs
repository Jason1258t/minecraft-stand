import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freezeJob, transferJob } from '../bundle.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { ArtifactStore } from '../store.mjs';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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

async function submitFixture({ root, sender, workerStore, socket, name, kind, script }) {
  const base = await makeInputs(root, name, script);
  const tree = { directory: path.join(base, 'pack') };
  const candidate = { directory: path.join(base, 'candidate') };
  const java = { directory: path.join(base, 'java') };
  const spec = {
    schemaVersion: 1,
    id: name,
    basePack: tree,
    candidate,
    environment: {
      minecraft: { version: 'fixture', distribution: tree },
      loader: { version: 'fixture', distribution: tree },
      java: { version: 'fixture', distribution: java },
    },
    resources: { memoryMiB: 64, capabilities: [] },
    limits: { prepareSeconds: 30, totalSeconds: 60 },
    steps: [
      {
        id: kind,
        kind,
        backend: 'jvm',
        after: [],
        timeoutSeconds: 20,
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

async function readLatest(socket, job, step, tail = 80) {
  return workerRequest(socket, {
    path: `/jobs/${job}/log?stream=latest&step=${encodeURIComponent(step)}&tail=${tail}`,
  });
}

async function waitFinal(socket, job) {
  return workerRequest(socket, { path: `/jobs/${job}/wait?timeout=15&since=0`, timeoutSeconds: 20 });
}

async function waitForLog(socket, job, step, predicate = (answer) => answer.available) {
  let answer = { available: false, lines: [] };
  for (let attempt = 0; attempt < 200; attempt++) {
    answer = await readLatest(socket, job, step);
    if (predicate(answer)) return answer;
    await sleep(10);
  }
  return answer;
}

test('публичный API читает живой и архивный latest.log', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-live-log-'));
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

  for (const kind of ['server', 'client']) {
    const script = `#!/bin/sh
/bin/mkdir -p logs
printf 'LIVE ${kind.toUpperCase()} FIRST\\n' >> logs/latest.log
/bin/sleep 1
printf 'LIVE ${kind.toUpperCase()} SECOND\\n' >> logs/latest.log
`;
    const job = await submitFixture({
      root,
      sender,
      workerStore,
      socket,
      name: `fixture-${kind}`,
      kind,
      script,
    });
    const live = await waitForLog(socket, job, kind);
    assert.equal(live.available, true, `${kind}: живой latest.log должен быть доступен`);
    assert.match(live.lines.join('\n'), new RegExp(`LIVE ${kind.toUpperCase()} FIRST`));
    const final = await waitFinal(socket, job);
    assert.equal(final.job.state, 'done');
    const archived = await readLatest(socket, job, kind);
    assert.equal(archived.available, true, `${kind}: архивный latest.log должен быть доступен`);
    assert.match(archived.lines.join('\n'), new RegExp(`LIVE ${kind.toUpperCase()} SECOND`));
  }

  const missingJob = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-missing',
    kind: 'server',
    script: `#!/bin/sh
/bin/sleep 1
`,
  });
  await sleep(200);
  assert.equal((await readLatest(socket, missingJob, 'server')).available, false);
  await waitFinal(socket, missingJob);
  assert.equal((await readLatest(socket, missingJob, 'server')).available, false);

  const deletedJob = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-deleted',
    kind: 'server',
    script: `#!/bin/sh
/bin/mkdir -p logs
printf 'DELETED FIRST\\n' > logs/latest.log
/bin/sleep 1
/bin/rm logs/latest.log
/bin/sleep 1
`,
  });
  const deleted = await waitForLog(socket, deletedJob, 'server');
  assert.equal(deleted.available, true);
  await sleep(1200);
  assert.equal((await readLatest(socket, deletedJob, 'server')).available, false);
  await waitFinal(socket, deletedJob);
  assert.equal((await readLatest(socket, deletedJob, 'server')).available, false);

  const outside = path.join(root, 'outside.log');
  await fs.writeFile(outside, 'OUTSIDE SECRET\n');
  const escapeJob = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-escape',
    kind: 'server',
    script: `#!/bin/sh
/bin/mkdir -p logs
/bin/ln -s ${outside} logs/latest.log
/bin/sleep 2
`,
  });
  let escapeError = null;
  for (let attempt = 0; attempt < 200 && !escapeError; attempt++) {
    try {
      await readLatest(socket, escapeJob, 'server');
    } catch (error) {
      escapeError = error;
      break;
    }
    await sleep(10);
  }
  assert.match(String(escapeError?.message), /Журнал вне задания/);
  await waitFinal(socket, escapeJob);

  const largeJob = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-large',
    kind: 'server',
    script: `#!/bin/sh
/bin/mkdir -p logs
/bin/dd if=/dev/zero bs=1048576 count=3 2>/dev/null >> logs/latest.log
/bin/sleep 1
`,
  });
  const large = await waitForLog(socket, largeJob, 'server', (answer) => answer.available && answer.truncated);
  assert.equal(large.available, true);
  assert.equal(large.truncated, true);
  assert.ok(large.lines.length <= 400);
  assert.ok(large.lines.every((line) => line.length <= 1000));
  await waitFinal(socket, largeJob);
});
