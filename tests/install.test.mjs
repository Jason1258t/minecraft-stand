import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseArchive } from '../archive.mjs';
import { installStand } from '../provision.mjs';
import { serveQueue } from '../queue.mjs';
import { workerRequest } from '../queue-client.mjs';
import { ArtifactStore } from '../store.mjs';
import { freezeJob, transferJob } from '../bundle.mjs';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Фикстура выпуска: маленький каталог с package.json и кодом — архив собирается тем же кодом, что и настоящий. */
async function makeArchive(root) {
  const dir = path.join(root, 'fixture-9.9.9');
  await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: '@tfc/minecraft-stand', version: '9.9.9' }),
  );
  await fs.writeFile(path.join(dir, 'cli.mjs'), '// фикстура\n');
  await fs.writeFile(path.join(dir, 'sub', 'part.mjs'), '// фикстура\n');
  const archive = await releaseArchive(dir);
  const file = path.join(root, 'minecraft-stand-9.9.9.tar.gz');
  await fs.writeFile(file, archive.bytes);
  return { file, sha256: archive.sha256 };
}

async function makeManifest(root, archive) {
  const jdk = path.join(root, 'jdk');
  await fs.mkdir(path.join(jdk, 'bin'), { recursive: true });
  await fs.writeFile(path.join(jdk, 'bin', 'java'), 'java\n');
  const legacy = path.join(root, 'legacy-queue');
  await fs.mkdir(path.join(legacy, 'jobs'), { recursive: true });
  await fs.mkdir(path.join(root, 'queue'), { recursive: true });
  return {
    schemaVersion: 1,
    release: { archive: archive.file, sha256: archive.sha256 },
    installRoot: path.join(root, 'install'),
    worker: { path: path.join(root, 'worker.json'), memoryMiB: 1024, capabilities: ['java21'] },
    service: {
      name: 'minecraft-stand-test.service',
      root: path.join(root, 'queue'),
      unitPath: path.join(root, 'units', 'minecraft-stand-test.service'),
      description: 'Стенд: проверка',
      env: { JAVA_HOME: '/opt/java' },
    },
    distributions: [{ id: 'java21', path: jdk }],
    store: path.join(root, 'store'),
    queues: [{ id: 'legacy', kind: 'files', root: legacy }],
    profile: {
      path: path.join(root, 'profile.json'),
      values: { storeRoot: path.join(root, 'store') },
      runnerRoot: true,
      identity: true,
    },
    target: {
      path: path.join(root, 'target.json'),
      values: { kind: 'local', socket: path.join(root, 'queue', 'worker.sock') },
    },
  };
}

/** Каталог выпуска непригоден для записи — перед удалением права возвращаются. */
async function removeTree(root) {
  const walk = async (directory) => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await fs.chmod(full, 0o755).catch(() => {});
        await walk(full);
      } else await fs.chmod(full, 0o644).catch(() => {});
    }
  };
  await walk(root);
  await fs.rm(root, { recursive: true, force: true });
}

test('установка выпуска, регистрация дистрибутива и атомарный профиль', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const report = await installStand(manifest);
  assert.equal(report.выпуск.identity.version, '9.9.9');
  assert.equal(report.выпуск.совпал, true);
  const runner = path.join(manifest.installRoot, `9.9.9-${report.выпуск.identity.sha256.slice(0, 8)}`);
  assert.equal(report.выпуск.каталог, runner);
  assert.ok((await fs.stat(runner)).isDirectory());
  // Каталог выпуска неизменяемый: прав на запись нет ни у файлов, ни у каталогов.
  assert.equal((await fs.stat(runner)).mode & 0o222, 0);
  assert.equal((await fs.stat(path.join(runner, 'cli.mjs'))).mode & 0o222, 0);
  const worker = JSON.parse(await fs.readFile(manifest.worker.path, 'utf8'));
  assert.equal(worker.memoryMiB, 1024);
  assert.deepEqual(worker.capabilities, ['java21']);
  const profile = JSON.parse(await fs.readFile(manifest.profile.path, 'utf8'));
  assert.equal(profile.runnerRoot, runner);
  assert.equal(profile.identity.sha256, report.выпуск.identity.sha256);
  const target = JSON.parse(await fs.readFile(manifest.target.path, 'utf8'));
  assert.equal(target.kind, 'local');
  assert.equal(report.дистрибутивы[0].sha256.length, 64);
  const unit = await fs.readFile(manifest.service.unitPath, 'utf8');
  assert.match(unit, /ExecStartPre=-.*recover --root/);
  assert.match(unit, /ExecStart=.*serve --root/);
  assert.match(unit, /Restart=on-failure/); // Повтор ничего не меняет: тот же выпуск, тот же зарегистрированный дистрибутив.
  const again = await installStand(manifest);
  assert.equal(again.выпуск.ужеУстановлен, true);
  assert.equal(again.дистрибутивы[0].ужеЗарегистрирован, true);
  assert.equal(again.дистрибутивы[0].sha256, report.дистрибутивы[0].sha256);
});

test('на пустой очереди шаблон службы без восстановления', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-unit-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  await fs.rm(manifest.service.root, { recursive: true, force: true });
  await installStand(manifest);
  const unit = await fs.readFile(manifest.service.unitPath, 'utf8');
  assert.equal(/ExecStartPre=/.test(unit), false);
  assert.match(unit, /ExecStart=.*serve --root/);
});

test('несовпадение SHA256 архива останавливает установку', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-sha-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  manifest.release.sha256 = 'f'.repeat(64);
  await assert.rejects(() => installStand(manifest), /SHA256 архива не совпал/);
  assert.equal(
    await fs
      .readdir(manifest.installRoot)
      .then((list) => list.length)
      .catch(() => 0),
    0,
  );
});

test('занятая очередь запрещает переключение службы', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-busy-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const jobs = path.join(manifest.queues[0].root, 'jobs', '20261203-101010-abcd');
  await fs.mkdir(jobs, { recursive: true });
  await fs.writeFile(path.join(jobs, 'job.json'), JSON.stringify({ id: '20261203-101010-abcd', state: 'running' }));
  await assert.rejects(() => installStand(manifest), /занята очередь legacy/);
});

test('проверка состояния ничего не пишет и находит незаписанный профиль', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-check-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const report = await installStand(manifest, { check: true });
  assert.equal(report.режим, 'check');
  assert.equal(report.выпуск.неУстановлен, true);
  assert.ok(report.проблемы.some((problem) => problem.includes('Профиль не записан')));
  assert.equal(
    await fs.readFile(manifest.profile.path, 'utf8').then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(
    await fs.readFile(manifest.service.unitPath, 'utf8').then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('пути исторических результатов проверяются', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-history-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const jobs = path.join(manifest.queues[0].root, 'jobs', '20261203-101010-abcd');
  await fs.mkdir(jobs, { recursive: true });
  const missing = path.join(root, 'results', 'stand-1');
  await fs.writeFile(
    path.join(jobs, 'job.json'),
    JSON.stringify({ id: '20261203-101010-abcd', state: 'done', output: missing }),
  );
  const report = await installStand(manifest, { check: true });
  assert.equal(report.история[0].проверено, 1);
  assert.equal(report.история[0].всегоОтсутствует, 1);
  assert.ok(report.предупреждения.some((warning) => warning.includes(missing)));
});

/** Drop-in сетевой обвязки: как на хосте — команда запуска перекрывает unit и указывает на каталог выпуска. */
async function makeDropIn(manifest, root) {
  const file = path.join(
    path.dirname(manifest.service.unitPath),
    `${path.basename(manifest.service.unitPath)}.d`,
    'network.conf',
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  const text = [
    '[Service]',
    'ExecStart=',
    `ExecStart=/usr/bin/node ${path.join(root, 'wrapper/stand-netns.mjs')} worker --proof ${path.join(root, 'proof/netns-proof.txt')} -- /usr/bin/node ${path.join(manifest.installRoot, '0.9.0-1da4e0eb/cli.mjs')} serve --root ${manifest.service.root} --worker ${manifest.worker.path}`,
    'Environment=TFC_STAND_NETNS=inside',
    '',
  ].join('\n');
  await fs.writeFile(file, text);
  return { file, text };
}

test('drop-in сохраняет сетевую обвязку, а путь выпуска обновляется', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-dropin-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const dropIn = await makeDropIn(manifest, root);
  manifest.service.dropIns = [{ path: dropIn.file }];
  const report = await installStand(manifest);
  const releaseDirectory = report.выпуск.каталог;
  const updated = await fs.readFile(dropIn.file, 'utf8');
  // Обвязка на месте: обёртка, файл доказательств и переменная окружения.
  assert.match(updated, /wrapper\/stand-netns\.mjs worker --proof .*netns-proof\.txt/);
  assert.match(updated, /Environment=TFC_STAND_NETNS=inside/);
  // Код запускается из нового каталога выпуска.
  assert.match(updated, new RegExp(`${releaseDirectory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/cli\\.mjs`));
  assert.equal(updated.includes('0.9.0-1da4e0eb'), false);
  // Эффективная команда — из drop-in, и она указывает на новый выпуск.
  assert.equal(report.служба.указываетНаВыпуск, true);
  assert.ok(report.служба.команда.includes(path.join(releaseDirectory, 'cli.mjs')));
  assert.equal(report.dropIns[0].совпадает, false);
});

test('команда drop-in задаётся манифестом, остальные строки сохраняются', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-dropin-command-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const dropIn = await makeDropIn(manifest, root);
  manifest.service.dropIns = [
    {
      path: dropIn.file,
      command: [
        '/usr/bin/node',
        path.join(root, 'wrapper/stand-netns.mjs'),
        'worker',
        '--proof',
        path.join(root, 'proof/netns-proof.txt'),
        '--',
        '/usr/bin/node',
        '{cli}',
        'serve',
        '--root',
        manifest.service.root,
      ],
    },
  ];
  const report = await installStand(manifest);
  const updated = await fs.readFile(dropIn.file, 'utf8');
  assert.match(updated, /Environment=TFC_STAND_NETNS=inside/);
  assert.match(updated, /ExecStart=\nExecStart=\/usr\/bin\/node .*wrapper\/stand-netns\.mjs worker --proof/);
  assert.match(updated, new RegExp(`${report.выпуск.каталог.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/cli\\.mjs`));
  assert.equal(report.служба.указываетНаВыпуск, true);
});

test('чужой drop-in перекрывает запуск — установка отказывается и ничего не оставляет', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-shadow-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const dropIn = await makeDropIn(manifest, root);
  // Drop-in не объявлен в манифесте: его команда остаётся прежней.
  await assert.rejects(() => installStand(manifest), /не указывает на новый выпуск/);
  assert.equal(
    await fs.readFile(manifest.service.unitPath, 'utf8').then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(await fs.readFile(dropIn.file, 'utf8'), dropIn.text);
});

test('несовпадение identity возвращает unit, drop-in, профиль и target', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-rollback-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const dropIn = await makeDropIn(manifest, root);
  manifest.service.dropIns = [{ path: dropIn.file }];
  manifest.service.activate = 'restart';
  const oldUnit = '[Service]\nExecStart=/bin/true\n';
  const oldProfile = JSON.stringify({ storeRoot: '/old/store' }, null, 2) + '\n';
  const oldTarget = JSON.stringify({ kind: 'local', socket: '/old/worker.sock' }, null, 2) + '\n';
  await fs.writeFile(manifest.service.unitPath, oldUnit);
  await fs.writeFile(manifest.profile.path, oldProfile);
  await fs.writeFile(manifest.target.path, oldTarget);
  const restarts = [];
  await assert.rejects(
    () =>
      installStand(manifest, {
        system: {
          systemctl: async (args) => {
            restarts.push(args.join(' '));
            return '';
          },
          serviceActive: async () => true,
          waitHealth: async () => {
            throw new Error('Запущен другой выпуск worker: deadbeef');
          },
        },
      }),
    /Запущен другой выпуск worker/,
  );
  // Прежняя настройка возвращена целиком.
  assert.equal(await fs.readFile(manifest.service.unitPath, 'utf8'), oldUnit);
  assert.equal(await fs.readFile(dropIn.file, 'utf8'), dropIn.text);
  assert.equal(await fs.readFile(manifest.profile.path, 'utf8'), oldProfile);
  assert.equal(await fs.readFile(manifest.target.path, 'utf8'), oldTarget);
  // Прежняя служба поднята снова.
  assert.ok(restarts.some((line) => line.includes('restart')));
});

test('проверка показывает эффективную команду и ничего не пишет', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-dropin-check-'));
  context.after(async () => {
    await removeTree(root);
  });
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  const dropIn = await makeDropIn(manifest, root);
  manifest.service.dropIns = [{ path: dropIn.file }];
  const report = await installStand(manifest, { check: true });
  assert.equal(report.режим, 'check');
  assert.equal(report.служба.указываетНаВыпуск, false);
  assert.ok(report.служба.команда.some((part) => part.includes('0.9.0-1da4e0eb')));
  assert.ok(report.проблемы.some((problem) => problem.includes('не указывает на выпуск')));
  assert.equal(await fs.readFile(dropIn.file, 'utf8'), dropIn.text);
  assert.equal(
    await fs.readFile(manifest.service.unitPath, 'utf8').then(
      () => true,
      () => false,
    ),
    false,
  );
});

test('работающее задание worker запрещает переключение', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minecraft-stand-install-live-'));
  const workerRoot = path.join(root, 'worker');
  const socket = path.join(root, 'worker.sock');
  const controller = new AbortController();
  await fs.mkdir(workerRoot, { recursive: true });
  const serving = serveQueue({
    root: workerRoot,
    socket,
    worker: { memoryMiB: 128, capabilities: [] },
    signal: controller.signal,
  });
  context.after(async () => {
    controller.abort(new Error('test done'));
    await serving;
    await removeTree(root);
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if ((await workerRequest(socket, { path: '/health' })).ready) break;
    } catch {
      /* Worker ещё слушает socket. */
    }
    await sleep(20);
  }
  // Задание живёт 30 секунд: всё это время очередь занята.
  const base = path.join(root, 'fixture');
  const java = path.join(base, 'java');
  await fs.mkdir(path.join(java, 'bin'), { recursive: true });
  await fs.mkdir(path.join(base, 'pack'), { recursive: true });
  await fs.mkdir(path.join(base, 'candidate'), { recursive: true });
  await fs.writeFile(path.join(java, 'bin', 'java'), '#!/bin/sh\n/bin/sleep 30\n');
  await fs.chmod(path.join(java, 'bin', 'java'), 0o755);
  const tree = { directory: path.join(base, 'pack') };
  const sender = new ArtifactStore(path.join(root, 'sender'));
  const workerStore = new ArtifactStore(path.join(workerRoot, 'store'));
  const spec = {
    schemaVersion: 1,
    id: 'live-fixture',
    basePack: tree,
    candidate: { directory: path.join(base, 'candidate') },
    environment: {
      minecraft: { version: 'fixture', distribution: tree },
      loader: { version: 'fixture', distribution: tree },
      java: { version: 'fixture', distribution: { directory: java } },
    },
    resources: { memoryMiB: 64, capabilities: [] },
    limits: { prepareSeconds: 30, totalSeconds: 120 },
    steps: [
      {
        id: 'server',
        kind: 'server',
        backend: 'jvm',
        after: [],
        timeoutSeconds: 60,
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
    body: { ref: frozen.ref, key: 'live-fixture' },
  });
  for (let attempt = 0; attempt < 200; attempt++) {
    const view = await workerRequest(socket, { path: `/jobs/${submitted.job.id}` });
    if (view.job.state === 'running') break;
    await sleep(20);
  }
  const archive = await makeArchive(root);
  const manifest = await makeManifest(root, archive);
  manifest.queues = [{ id: 'sdk', kind: 'socket', socket }];
  await assert.rejects(() => installStand(manifest), /занята очередь sdk/);
  // Служба не тронута: unit не записан, пока очередь занята.
  assert.equal(
    await fs.readFile(manifest.service.unitPath, 'utf8').then(
      () => true,
      () => false,
    ),
    false,
  );
});
