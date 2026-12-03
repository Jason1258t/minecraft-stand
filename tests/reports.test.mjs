import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { freezeJob, transferJob } from '../bundle.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest, workerRequestBytes } from '../queue-client.mjs';
import { ArtifactStore } from '../store.mjs';
import { openReports } from '../reports.mjs';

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

async function submitFixture({ root, sender, workerStore, socket, name, script, report = null }) {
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
    ...(report ? { report } : {}),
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
  return workerRequest(socket, { path: `/jobs/${job}/wait?timeout=15&since=0`, timeoutSeconds: 20 });
}

test('каталог отчётов хранит метаданные, файлы и не пускает за каталог', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-reports-'));
  context.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const catalog = await openReports(root);
  const source = path.join(root, 'shot.png');
  await fs.writeFile(source, Buffer.from('PNG-BYTES'));
  const id = 'stand-11111111-2222-4333-8444-555555555555';
  const report = await catalog.add({
    id,
    createdAt: 1_700_000_000_000,
    name: 'Печать схемы',
    decision: 'Проверяю печать creative и повтор',
    verdict: 'passed',
    jobId: id,
    author: 'OpenCode',
    files: [
      { name: 'server/frames/menu.png', source },
      { name: 'result.json', bytes: Buffer.from('{"verdict":"passed"}') },
    ],
  });
  assert.equal(report.name, 'Печать схемы');
  assert.equal(report.decision, 'Проверяю печать creative и повтор');
  assert.equal(report.verdict, 'passed');
  assert.equal(report.files.length, 2);
  assert.equal(catalog.list().length, 1);
  assert.equal(catalog.get(id)?.id, id);
  assert.equal(catalog.byJob(id)?.id, id);
  // Файл читается по имени, выход за каталог отчёта невозможен.
  const file = catalog.file(id, 'server/frames/menu.png');
  assert.equal(file?.size, 9);
  assert.equal(catalog.file(id, '../reports.db'), null);
  assert.equal(catalog.file(id, '/etc/passwd'), null);
  assert.equal(catalog.file(id, 'нет-такого.png'), null);
  // Повторное добавление заменяет отчёт, а не дублирует его.
  await catalog.add({
    ...report,
    name: 'Печать схемы (повтор)',
    files: [{ name: 'result.json', bytes: Buffer.from('{}') }],
  });
  assert.equal(catalog.list().length, 1);
  assert.equal(catalog.get(id)?.name, 'Печать схемы (повтор)');
  assert.equal(catalog.get(id)?.files.length, 1);
  assert.equal(catalog.remove(id)?.id, id);
  assert.equal(catalog.get(id), null);
});

test('worker формирует отчёт о задании и отдаёт его через публичный API', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-report-job-'));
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

  const script = `#!/bin/sh
/bin/mkdir -p logs
printf 'REPORT LINE\\n' > logs/latest.log
/bin/sleep 1
`;
  const job = await submitFixture({
    root,
    sender,
    workerStore,
    socket,
    name: 'fixture-report',
    script,
    report: { name: 'Проверка меню', decision: 'Смотрю меню и жду кадр' },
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
  assert.equal(report.id, job);
  assert.equal(report.name, 'Проверка меню');
  assert.equal(report.decision, 'Смотрю меню и жду кадр');
  assert.equal(report.verdict, 'passed');
  assert.equal(report.jobId, job);
  assert.ok(report.files.some((f) => f.name === 'result.json'));
  assert.ok(report.files.some((f) => f.name.endsWith('logs/latest.log')));
  assert.ok(report.files.some((f) => f.name === 'declaration.json'));

  const one = await workerRequest(socket, { path: `/reports/${job}` });
  assert.equal(one.report.id, job);
  const bytes = await workerRequestBytes(socket, {
    path: `/reports/${job}/content?file=${encodeURIComponent('server/logs/latest.log')}`,
  });
  assert.match(bytes.toString('utf8'), /REPORT LINE/);
  const result = await workerRequestBytes(socket, {
    path: `/reports/${job}/content?file=${encodeURIComponent('result.json')}`,
  });
  assert.equal(JSON.parse(result.toString('utf8')).verdict, 'passed');
  // Файл вне отчёта не отдаётся.
  await assert.rejects(
    workerRequestBytes(socket, { path: `/reports/${job}/content?file=${encodeURIComponent('../reports.db')}` }),
    /Worker: HTTP 400/,
  );
});
