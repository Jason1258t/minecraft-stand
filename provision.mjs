/**
 * Установка и диагностика самостоятельного worker: проверенный архив, идемпотентная регистрация
 * дистрибутивов, шаблон systemd-службы, атомарный профиль и переключение только свободной очереди.
 *
 * Манифест — обычный JSON: пути и ожидаемые хеши. Настройки конкретной сборки (профиль TFC, sender target)
 * остаются входными данными, ядро не знает ни про одну из них.
 */
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installedIdentity } from './identity.mjs';
import { ArtifactStore } from './store.mjs';
import { workerRequest } from './queue-client.mjs';
import { extractReleaseArchive } from './untar.mjs';

const exec = promisify(execFile);
const HEX = /^[0-9a-f]{64}$/;
const BUSY = new Set(['running', 'queued', 'pending']);
/** Ключи задания, где лежат абсолютные пути результатов и входов: их наличие и проверяем при переключении. */
const PATH_KEYS = ['output', 'resultFile', 'work', 'results', 'passport', 'cache', 'store', 'world'];

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function exists(file) {
  return Boolean(await fs.lstat(file).catch(() => null));
}

async function readJSON(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Запись файла целиком: временный файл рядом и переименование — читатель видит либо старый, либо новый состав. */
async function writeAtomic(file, data, mode = 0o644) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await fs.writeFile(tmp, data, { mode });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

function absPath(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Манифест установки: ${label} — нужен путь`);
  if (!path.isAbsolute(value)) throw new Error(`Манифест установки: ${label} — абсолютный путь`);
  return path.resolve(value);
}

/** Проверка манифеста: только то, что нужно для установки; неизвестные поля не запрещаем. */
export function checkManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Манифест установки: нужен объект JSON');
  if (manifest.schemaVersion !== 1) throw new Error('Манифест установки: schemaVersion должен быть 1');
  const release = manifest.release;
  if (!release || typeof release !== 'object') throw new Error('Манифест установки: нужен раздел release');
  const archive = absPath(release.archive, 'release.archive');
  if (!HEX.test(String(release.sha256 ?? ''))) throw new Error('Манифест установки: release.sha256 — SHA256 архива');
  if (release.identity && typeof release.identity !== 'object')
    throw new Error('Манифест установки: release.identity — объект');
  const installRoot = absPath(manifest.installRoot, 'installRoot');
  const worker = manifest.worker;
  if (!worker || typeof worker !== 'object') throw new Error('Манифест установки: нужен раздел worker');
  const workerPath = absPath(worker.path, 'worker.path');
  if (!Number.isSafeInteger(worker.memoryMiB) || worker.memoryMiB < 1)
    throw new Error('Манифест установки: worker.memoryMiB — положительное целое');
  if (!Array.isArray(worker.capabilities) || worker.capabilities.some((c) => typeof c !== 'string'))
    throw new Error('Манифест установки: worker.capabilities — список строк');
  if (worker.display !== undefined && (typeof worker.display !== 'object' || worker.display === null))
    throw new Error('Манифест установки: worker.display — объект');
  let service = null;
  if (manifest.service !== undefined) {
    const s = manifest.service;
    if (!s || typeof s !== 'object') throw new Error('Манифест установки: service — объект');
    service = {
      name: String(s.name ?? 'minecraft-stand.service'),
      root: absPath(s.root, 'service.root'),
      socket: s.socket ? absPath(s.socket, 'service.socket') : null,
      unitPath: absPath(s.unitPath, 'service.unitPath'),
      description: String(s.description ?? 'Minecraft Stand'),
      env: s.env && typeof s.env === 'object' ? s.env : {},
      restartSeconds: Number.isSafeInteger(s.restartSeconds) && s.restartSeconds >= 0 ? s.restartSeconds : 5,
      timeoutStopSeconds:
        Number.isSafeInteger(s.timeoutStopSeconds) && s.timeoutStopSeconds >= 0 ? s.timeoutStopSeconds : 600,
      activate:
        s.activate === true
          ? 'restart'
          : s.activate === 'enable'
            ? 'enable'
            : s.activate === 'restart'
              ? 'restart'
              : false,
      healthTimeoutSeconds:
        Number.isSafeInteger(s.healthTimeoutSeconds) && s.healthTimeoutSeconds > 0 ? s.healthTimeoutSeconds : 60,
      node: s.node ? absPath(s.node, 'service.node') : null,
    };
    if (!/^[A-Za-z0-9_.@-]+\.service$/.test(service.name))
      throw new Error('Манифест установки: service.name — имя systemd-службы');
  }
  const distributions = [];
  if (manifest.distributions !== undefined) {
    if (!Array.isArray(manifest.distributions)) throw new Error('Манифест установки: distributions — список');
    for (const item of manifest.distributions) {
      if (!item || typeof item !== 'object') throw new Error('Манифест установки: distributions — объекты');
      const id = String(item.id ?? '').trim();
      if (!id) throw new Error('Манифест установки: distributions[].id — имя регистрации');
      distributions.push({ id, path: absPath(item.path, `distributions[${id}].path`) });
    }
    if (new Set(distributions.map((d) => d.id)).size !== distributions.length)
      throw new Error('Манифест установки: distributions[].id — разные имена');
  }
  const store = manifest.store ? absPath(manifest.store, 'store') : null;
  if (distributions.length && !store) throw new Error('Манифест установки: для distributions нужен store');
  const queues = [];
  if (manifest.queues !== undefined) {
    if (!Array.isArray(manifest.queues)) throw new Error('Манифест установки: queues — список');
    for (const item of manifest.queues) {
      if (!item || typeof item !== 'object') throw new Error('Манифест установки: queues — объекты');
      const id = String(item.id ?? '').trim();
      if (!id) throw new Error('Манифест установки: queues[].id — имя очереди');
      if (item.kind === 'socket')
        queues.push({ id, kind: 'socket', socket: absPath(item.socket, `queues[${id}].socket`) });
      else if (item.kind === 'files')
        queues.push({ id, kind: 'files', root: absPath(item.root, `queues[${id}].root`) });
      else throw new Error('Манифест установки: queues[].kind — socket | files');
    }
  }
  const profile = manifest.profile
    ? {
        path: absPath(manifest.profile.path, 'profile.path'),
        values: manifest.profile.values && typeof manifest.profile.values === 'object' ? manifest.profile.values : {},
        runnerRoot: manifest.profile.runnerRoot === true,
        identity: manifest.profile.identity === true,
      }
    : null;
  const target = manifest.target
    ? {
        path: absPath(manifest.target.path, 'target.path'),
        values: manifest.target.values && typeof manifest.target.values === 'object' ? manifest.target.values : {},
      }
    : null;
  const statePath = manifest.statePath
    ? absPath(manifest.statePath, 'statePath')
    : path.join(installRoot, 'install-state.json');
  return {
    schemaVersion: 1,
    release: { archive, sha256: String(release.sha256), identity: release.identity ?? null },
    installRoot,
    worker: {
      path: workerPath,
      memoryMiB: worker.memoryMiB,
      capabilities: [...worker.capabilities],
      display: worker.display,
    },
    service,
    distributions,
    store,
    queues,
    profile,
    target,
    statePath,
  };
}

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Подпись дерева без чтения содержимого: чтобы узнать, что дистрибутив изменился, и не перерегистрировать зря. */
async function treeSignature(directory) {
  let files = 0,
    size = 0,
    newest = 0;
  const walk = async (current) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const st = entry.isSymbolicLink() ? await fs.stat(full) : await fs.lstat(full);
      if (st.isDirectory()) await walk(full);
      else if (st.isFile()) {
        files += 1;
        size += st.size;
        newest = Math.max(newest, st.mtimeMs);
      }
    }
  };
  await walk(directory);
  const stamp = `${files}:${size}:${Math.round(newest)}`;
  return { files, size, sha256: createHash('sha256').update(stamp).digest('hex') };
}

async function makeReadOnly(directory) {
  const walk = async (current) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        await fs.chmod(full, 0o555);
      } else await fs.chmod(full, 0o444);
    }
  };
  await walk(directory);
  await fs.chmod(directory, 0o555);
}

/**
 * Выпуск: архив сверяется по SHA256, распаковывается в отдельный каталог и сверяется по identity кода.
 * Каталог выпуска неизменяемый: каждый выпуск — своя папка, старые остаются для их паспортов.
 */
async function installRelease(manifest, { check }) {
  const report = { архив: manifest.release.archive, ожидаемыйSha256: manifest.release.sha256 };
  const actual = await sha256File(manifest.release.archive).catch((error) => {
    throw new Error(`Архив выпуска недоступен: ${error.message}`);
  });
  report.sha256 = actual;
  report.совпал = actual === manifest.release.sha256;
  if (!report.совпал) throw new Error(`SHA256 архива не совпал: ${actual} вместо ${manifest.release.sha256}`);
  if (!check) await fs.mkdir(manifest.installRoot, { recursive: true });
  const staging = path.join(check ? os.tmpdir() : manifest.installRoot, `.install-${randomBytes(6).toString('hex')}`);
  await fs.mkdir(staging);
  try {
    await extractReleaseArchive(manifest.release.archive, staging);
    const entries = await fs.readdir(staging, { withFileTypes: true });
    const inner = entries.filter((entry) => entry.isDirectory());
    if (entries.length !== 1 || inner.length !== 1) throw new Error('В архиве выпуска ожидался один каталог');
    const source = path.join(staging, inner[0].name);
    const identity = await installedIdentity(source);
    if (manifest.release.identity) {
      const wanted = manifest.release.identity;
      if (wanted.sha256 && wanted.sha256 !== identity.sha256)
        throw new Error(`Identity выпуска не совпал: ${identity.sha256} вместо ${wanted.sha256}`);
      if (wanted.version && wanted.version !== identity.version)
        throw new Error(`Версия выпуска не совпала: ${identity.version} вместо ${wanted.version}`);
    }
    const target = path.join(manifest.installRoot, `${identity.version}-${identity.sha256.slice(0, 8)}`);
    report.identity = identity;
    report.каталог = target;
    if (await exists(target)) {
      const installed = await installedIdentity(target);
      if (installed.sha256 !== identity.sha256)
        throw new Error(`Каталог ${target} занят другим выпуском (${installed.sha256})`);
      report.ужеУстановлен = true;
    } else if (check) {
      report.ужеУстановлен = false;
      report.неУстановлен = true;
    } else {
      await fs.rename(source, target);
      await makeReadOnly(target);
      report.ужеУстановлен = false;
    }
    return { directory: target, identity, report };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

/** Регистрация дистрибутивов в хранилище: тот же байт — тот же SHA256, повтор ничего не меняет. */
async function registerDistributions(manifest, { check }) {
  if (!manifest.distributions.length) return [];
  const store = new ArtifactStore(manifest.store);
  const state = (await readJSON(manifest.statePath)) ?? { schemaVersion: 1, distributions: {} };
  if (state.schemaVersion !== 1 || typeof state.distributions !== 'object') state.distributions = {};
  const results = [];
  for (const item of manifest.distributions) {
    const known = state.distributions[item.id];
    const signature = await treeSignature(item.path).catch((error) => {
      throw new Error(`Дистрибутив ${item.id} недоступен: ${error.message}`);
    });
    const entry = {
      id: item.id,
      путь: item.path,
      сигнатура: signature.sha256,
      файлов: signature.files,
      размер: signature.size,
    };
    if (check) {
      entry.sha256 = known?.sha256 ?? null;
      entry.зарегистрирован = Boolean(known?.sha256);
      entry.устарел = Boolean(known && known.signature !== signature.sha256);
      results.push(entry);
      continue;
    }
    const blob = known?.sha256 && known.signature === signature.sha256 ? { sha256: known.sha256 } : null;
    if (blob && !(await exists(store.file(blob)))) blob.sha256 = null;
    if (blob) {
      entry.sha256 = blob.sha256;
      entry.ужеЗарегистрирован = true;
    } else {
      const ref = await store.captureTree(item.path);
      entry.sha256 = ref.sha256;
      entry.ужеЗарегистрирован = false;
    }
    state.distributions[item.id] = {
      path: item.path,
      sha256: entry.sha256,
      signature: signature.sha256,
      files: signature.files,
      size: signature.size,
      capturedAt: new Date().toISOString(),
    };
    results.push(entry);
  }
  if (!check) await writeAtomic(manifest.statePath, JSON.stringify(state, null, 2) + '\n');
  return results;
}

function unitText(manifest, runnerDirectory, identity, { recover = true } = {}) {
  const service = manifest.service;
  const cli = path.join(runnerDirectory, 'cli.mjs');
  const node = service.node ?? process.execPath;
  const socket = service.socket ? ` --socket ${service.socket}` : '';
  const lines = [
    '[Unit]',
    `Description=${service.description}`,
    '',
    '[Service]',
    ...Object.entries(service.env).map(([key, value]) => `Environment="${key}=${String(value)}"`),
    // Восстановление нужно только там, где уже был worker: на пустом каталоге нечего чинить.
    ...(recover ? [`ExecStartPre=-${node} ${cli} recover --root ${service.root}${socket}`] : []),
    `ExecStart=${node} ${cli} serve --root ${service.root} --worker ${manifest.worker.path}${socket}`,
    'Restart=on-failure',
    `RestartSec=${service.restartSeconds}`,
    `TimeoutStopSec=${service.timeoutStopSeconds}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return { text: lines.join('\n'), identity };
}

/** Команды systemctl ограничены по времени: остановка службы не должна держать установку бесконечно. */
async function systemctl(args, { timeout = 120_000 } = {}) {
  const { stdout, stderr } = await exec('systemctl', ['--user', ...args], { timeout });
  return `${stdout}${stderr}`;
}

async function serviceActive(name) {
  try {
    const { stdout } = await exec('systemctl', ['--user', 'is-active', name]);
    return stdout.trim() === 'active';
  } catch {
    return false;
  }
}

async function waitHealth(socket, { identity, timeoutSeconds }) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = 'worker не отвечает';
  while (Date.now() < deadline) {
    try {
      const health = await workerRequest(socket, { path: '/health', timeoutSeconds: 5 });
      if (health.ready && !health.stopping) {
        if (identity && (health.identity?.sha256 !== identity.sha256 || health.identity?.version !== identity.version))
          throw new Error(`Запущен другой выпуск worker: ${health.identity?.sha256}`);
        return health;
      }
      last = health.stopping ? 'worker останавливается' : 'worker ещё инициализируется';
    } catch (error) {
      last = error.message;
    }
    await sleep(500);
  }
  throw new Error(`Worker не готов: ${last}`);
}

/** Состояние очереди: worker отвечает по socket — состояние из его API; файловая очередь — по её записям. */
export async function queueStatus(queue) {
  if (queue.kind === 'socket') {
    try {
      const answer = await workerRequest(queue.socket, { path: '/jobs', timeoutSeconds: 10 });
      const jobs = answer.jobs ?? [];
      const active = jobs.filter((job) => BUSY.has(job.state));
      return {
        id: queue.id,
        вид: 'socket',
        занята: Boolean(answer.current) || active.length > 0,
        активных: active.length,
        заданий: jobs.length,
        текущее: answer.current ?? null,
      };
    } catch (error) {
      return {
        id: queue.id,
        вид: 'socket',
        занята: null,
        ошибка: error.message,
        активных: 0,
        заданий: 0,
        текущее: null,
      };
    }
  }
  const jobsRoot = path.join(queue.root, 'jobs');
  const ids = (await fs.readdir(jobsRoot).catch(() => [])).filter((name) => !name.startsWith('.'));
  const active = [];
  for (const id of ids) {
    const job = await readJSON(path.join(jobsRoot, id, 'job.json'));
    if (job && BUSY.has(job.state)) active.push({ id, state: job.state });
  }
  const current = await readJSON(path.join(queue.root, 'current.json'));
  const currentBusy = Boolean(current && typeof current === 'object' && Object.keys(current).length);
  return {
    id: queue.id,
    вид: 'files',
    занята: currentBusy || active.length > 0,
    активных: active.length,
    заданий: ids.length,
    текущее: currentBusy ? current : null,
  };
}

/** Пути исторических результатов: сохранённые задания хранят абсолютные пути — они должны оставаться читаемыми. */
export async function historyStatus(root) {
  const jobsRoot = path.join(root, 'jobs');
  const ids = (await fs.readdir(jobsRoot).catch(() => [])).filter((name) => !name.startsWith('.'));
  const missing = [];
  let checked = 0;
  for (const id of ids.slice(-200)) {
    const job = await readJSON(path.join(jobsRoot, id, 'job.json'));
    if (!job) continue;
    checked += 1;
    const paths = [];
    for (const key of PATH_KEYS) if (typeof job[key] === 'string' && job[key].startsWith('/')) paths.push(job[key]);
    for (const item of Array.isArray(job.inputs) ? job.inputs : [])
      if (typeof item === 'string' && item.startsWith('/')) paths.push(item);
    for (const file of paths) if (!(await exists(file))) missing.push({ задание: id, путь: file });
  }
  return {
    корень: root,
    проверено: checked,
    отсутствуют: missing.slice(0, 20),
    всегоОтсутствует: missing.length,
  };
}

/**
 * Установка и проверка: без `check` — по шагам (выпуск, дистрибутивы, конфигурация, служба, профиль, target),
 * с `check` — только чтение и отчёт о состоянии.
 */
export async function installStand(manifest, { check = false } = {}) {
  const m = checkManifest(manifest);
  const report = {
    сообщение: check ? 'Проверка установки стенда' : 'Установка стенда',
    режим: check ? 'check' : 'install',
    проблемы: [],
    предупреждения: [],
  };
  const release = await installRelease(m, { check });
  report.выпуск = release.report;
  const distributions = await registerDistributions(m, { check });
  if (distributions.length) report.дистрибутивы = distributions;
  const workerConfig = {
    memoryMiB: m.worker.memoryMiB,
    capabilities: m.worker.capabilities,
    ...(m.worker.display ? { display: m.worker.display } : {}),
  };
  if (check) {
    const current = await readJSON(m.worker.path);
    report.конфигурация = {
      путь: m.worker.path,
      совпадает: JSON.stringify(current) === JSON.stringify(workerConfig),
      есть: Boolean(current),
    };
  } else {
    await writeAtomic(m.worker.path, JSON.stringify(workerConfig, null, 2) + '\n');
    report.конфигурация = { путь: m.worker.path, совпадает: true, есть: true, записана: true };
  }
  const queues = [];
  for (const queue of m.queues) queues.push(await queueStatus(queue));
  if (queues.length) report.очереди = queues;
  const roots = new Set();
  for (const queue of m.queues) if (queue.kind === 'files') roots.add(queue.root);
  for (const service of [m.service]) if (service?.socket) roots.add(path.dirname(service.socket));
  const history = [];
  for (const root of roots) history.push(await historyStatus(root));
  if (history.length) report.история = history;
  for (const item of history)
    for (const missing of item.отсутствуют)
      report.предупреждения.push(`Исторический результат недоступен: ${missing.путь} (задание ${missing.задание})`);
  if (m.service) {
    const service = m.service;
    const socket = service.socket ?? path.join(service.root, 'worker.sock');
    const unit = unitText(m, release.directory, release.identity, { recover: await exists(service.root) });
    const previous = await fs.readFile(service.unitPath, 'utf8').catch(() => null);
    const unitState = {
      unit: service.unitPath,
      совпадает: previous === unit.text,
      активна: await serviceActive(service.name),
    };
    if (check) {
      report.служба = { ...unitState, имя: service.name, socket };
    } else {
      const busy = queues.filter((queue) => queue.занята === true);
      if (busy.length)
        throw new Error(`Переключение запрещено: занята очередь ${busy.map((queue) => queue.id).join(', ')}`);
      await writeAtomic(service.unitPath, unit.text);
      if (!service.activate) {
        report.служба = { ...unitState, имя: service.name, socket, записана: true, переключена: false };
      } else {
        await systemctl(['daemon-reload']);
        try {
          if (service.activate === 'enable') await systemctl(['enable', '--now', service.name]);
          else await systemctl([(await serviceActive(service.name)) ? 'restart' : 'start', service.name]);
          const health = await waitHealth(socket, {
            identity: release.identity,
            timeoutSeconds: service.healthTimeoutSeconds,
          });
          report.служба = {
            ...unitState,
            имя: service.name,
            socket,
            записана: true,
            переключена: true,
            здоровье: { ready: health.ready, identity: health.identity },
          };
        } catch (error) {
          if (previous === null) await fs.rm(service.unitPath, { force: true });
          else await writeAtomic(service.unitPath, previous);
          await systemctl(['daemon-reload']).catch(() => {});
          await systemctl([(await serviceActive(service.name)) ? 'restart' : 'start', service.name]).catch(() => {});
          throw new Error(`Служба не поднялась: ${error.message}; прежний unit возвращён`);
        }
      }
    }
    // После переключения состояние очередей перечитывается: worker уже отвечает по своему socket.
    if (!check) {
      const refreshed = [];
      for (const queue of m.queues) refreshed.push(await queueStatus(queue));
      if (refreshed.length) report.очереди = refreshed;
    }
  }
  if (m.profile) {
    const values = { ...m.profile.values };
    if (m.profile.runnerRoot) values.runnerRoot = release.directory;
    if (m.profile.identity) values.identity = release.identity;
    if (check) {
      const current = await readJSON(m.profile.path);
      report.профиль = {
        путь: m.profile.path,
        есть: Boolean(current),
        совпадает: JSON.stringify(current) === JSON.stringify(values),
        runnerRoot: current?.runnerRoot ?? null,
        identity: current?.identity ?? null,
      };
      if (!current) report.проблемы.push(`Профиль не записан: ${m.profile.path}`);
      else if (current.runnerRoot && !(await exists(current.runnerRoot)))
        report.проблемы.push(`Профиль ссылается на отсутствующий каталог выпуска: ${current.runnerRoot}`);
    } else {
      await writeAtomic(m.profile.path, JSON.stringify(values, null, 2) + '\n');
      report.профиль = {
        путь: m.profile.path,
        есть: true,
        совпадает: true,
        записан: true,
        runnerRoot: values.runnerRoot ?? null,
        identity: values.identity ?? null,
      };
    }
  }
  if (m.target) {
    const values = { ...m.target.values };
    if (check) {
      const current = await readJSON(m.target.path);
      report.target = {
        путь: m.target.path,
        есть: Boolean(current),
        совпадает: JSON.stringify(current) === JSON.stringify(values),
      };
      if (!current) report.проблемы.push(`Sender target не записан: ${m.target.path}`);
    } else {
      await writeAtomic(m.target.path, JSON.stringify(values, null, 2) + '\n');
      report.target = { путь: m.target.path, есть: true, совпадает: true, записан: true };
    }
  }
  if (check) {
    const busy = queues.filter((queue) => queue.занята === true);
    if (busy.length) report.проблемы.push(`Очередь занята: ${busy.map((queue) => queue.id).join(', ')}`);
    for (const queue of queues)
      if (queue.занята === null) report.предупреждения.push(`Очередь ${queue.id} не отвечает: ${queue.ошибка}`);
  }
  return report;
}
