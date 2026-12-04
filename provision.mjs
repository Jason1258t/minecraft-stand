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

/** Каталог drop-in'ов systemd: рядом с unit-файлом, с тем же именем и суффиксом .d. */
export function dropInDirectory(unitPath) {
  return path.join(path.dirname(unitPath), `${path.basename(unitPath)}.d`);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Разбор строки команды systemd: двойные кавычки и обратные слэши, как в unit-файле. */
export function splitCommand(line) {
  const argv = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '\\' && index + 1 < line.length) {
      const next = line[++index];
      current += next === '"' || next === '\\' ? next : `\\${next}`;
      started = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (started) argv.push(current);
      current = '';
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) argv.push(current);
  return argv;
}

/** Кавычки аргумента команды systemd: пробелы и спецсимволы — внутри двойных кавычек. */
export function quoteArgument(value) {
  if (value !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Группы строк unit-файла: продолжение с обратным слэшем — одна логическая строка.
 * Пустые строки и комментарии пропускаются, секция запоминается для следующих строк.
 */
function unitGroups(text) {
  const raw = String(text ?? '').split('\n');
  const groups = [];
  let index = 0;
  let section = '';
  while (index < raw.length) {
    const start = index;
    let logical = raw[index].trim();
    while (logical.endsWith('\\') && index + 1 < raw.length) {
      index += 1;
      logical = `${logical.slice(0, -1).trim()} ${raw[index].trim()}`;
    }
    index += 1;
    if (!logical || logical.startsWith('#') || logical.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(logical);
    if (header) section = header[1].trim();
    groups.push({ start, end: index, text: logical, section });
  }
  return groups;
}

/** Назначения ExecStart= в секции [Service]: в порядке объявления. */
export function execStartAssignments(text) {
  return unitGroups(text)
    .filter((group) => group.section === 'Service' && group.text.startsWith('ExecStart='))
    .map((group) => group.text.slice('ExecStart='.length).trim());
}

/**
 * Эффективная команда запуска службы: unit и drop-in'ы по правилам systemd.
 * Пустое `ExecStart=` сбрасывает прежний список команд, следующее задаёт новую.
 */
export async function effectiveExecStart(unitPath) {
  const files = [unitPath];
  const directory = dropInDirectory(unitPath);
  const names = (await fs.readdir(directory).catch(() => []))
    .filter((name) => name.endsWith('.conf'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const name of names) files.push(path.join(directory, name));
  let commands = [];
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text === null) continue;
    for (const assignment of execStartAssignments(text)) {
      if (!assignment) commands = [];
      else commands.push(splitCommand(assignment));
    }
  }
  return { commands, argv: commands[0] ?? [], files };
}

/** Каталог выпуска: <installRoot>/<версия>-<8 hex> — в нём лежит код, который запускает служба. */
function isReleaseDirectory(name) {
  return /-[0-9a-f]{8}$/.test(name);
}

/**
 * Замена пути старого выпуска на новый: сетевая обвязка в drop-in остаётся,
 * меняется только каталог кода, который запускает служба.
 */
export function substituteRelease(text, installRoot, releaseDirectory) {
  const pattern = new RegExp(`${escapeRegExp(installRoot)}/([^/\\s"']+)`, 'g');
  return String(text ?? '').replace(pattern, (match, name) => (isReleaseDirectory(name) ? releaseDirectory : match));
}

/**
 * ExecStart в drop-in: пустая строка сбрасывает прежний список, следующая задаёт новую команду.
 * Остальные строки файла (окружение, ограничения, отметки) сохраняются как есть.
 */
export function dropInWithCommand(text, argv) {
  const command = argv.map(quoteArgument).join(' ');
  const raw = String(text ?? '').split('\n');
  const groups = unitGroups(text);
  const execGroups = groups.filter((group) => group.section === 'Service' && group.text.startsWith('ExecStart='));
  const skip = new Set();
  for (const group of execGroups.slice(1)) for (let index = group.start; index < group.end; index++) skip.add(index);
  const first = execGroups[0] ?? null;
  const header = groups.find((group) => /^\[service\]$/i.test(group.text));
  const out = [];
  let written = false;
  for (let index = 0; index < raw.length; index++) {
    if (skip.has(index)) continue;
    if (first && index === first.start) {
      out.push('ExecStart=', `ExecStart=${command}`);
      written = true;
      continue;
    }
    if (first && index > first.start && index < first.end) continue;
    out.push(raw[index]);
    if (!first && header && index === header.end - 1) {
      out.push('ExecStart=', `ExecStart=${command}`);
      written = true;
    }
  }
  if (!written) {
    while (out.length && out.at(-1).trim() === '') out.pop();
    out.push('', '[Service]', 'ExecStart=', `ExecStart=${command}`);
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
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
      cli: s.cli ? String(s.cli) : 'cli.mjs',
      dropIns: [],
    };
    if (!/^[A-Za-z0-9_.@-]+\.service$/.test(service.name))
      throw new Error('Манифест установки: service.name — имя systemd-службы');
    if (!/^[\w.-]+$/.test(service.cli)) throw new Error('Манифест установки: service.cli — имя файла');
    if (s.dropIns !== undefined) {
      if (!Array.isArray(s.dropIns)) throw new Error('Манифест установки: service.dropIns — список');
      const directory = dropInDirectory(service.unitPath);
      for (const item of s.dropIns) {
        if (!item || typeof item !== 'object') throw new Error('Манифест установки: service.dropIns — объекты');
        const file = absPath(item.path, 'service.dropIns[].path');
        if (path.dirname(file) !== directory)
          throw new Error(`Манифест установки: drop-in должен лежать в каталоге ${directory}`);
        const command = item.command === undefined ? null : item.command;
        if (command !== null && (!Array.isArray(command) || command.some((part) => typeof part !== 'string' || !part)))
          throw new Error('Манифест установки: service.dropIns[].command — список строк');
        service.dropIns.push({ path: file, command });
      }
    }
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
  const cli = path.join(runnerDirectory, service.cli ?? 'cli.mjs');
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
    let health;
    try {
      health = await workerRequest(socket, { path: '/health', timeoutSeconds: 5 });
    } catch (error) {
      last = error.message;
      await sleep(500);
      continue;
    }
    if (health.ready && !health.stopping) {
      // Несовпадение identity — сразу отказ: ждать тут нечего, служба запустила другой код.
      if (identity && (health.identity?.sha256 !== identity.sha256 || health.identity?.version !== identity.version))
        throw new Error(`Запущен другой выпуск worker: ${health.identity?.sha256}`);
      return health;
    }
    last = health.stopping ? 'worker останавливается' : 'worker ещё инициализируется';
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

/** Резервная копия файла: содержимое и права — для отката при неудачном переключении. */
async function backupFile(file) {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  const mode = (await fs.stat(file).catch(() => null))?.mode ?? 0o644;
  return { text, mode: mode & 0o777 };
}

/** Откат: прежнее содержимое возвращается, лишние файлы удаляются. */
async function restoreFiles(backup) {
  for (const [file, saved] of backup) {
    if (!saved) await fs.rm(file, { force: true });
    else await writeAtomic(file, saved.text, saved.mode);
  }
}

/**
 * План записи drop-in'ов: прежнее содержимое, новый текст и признак изменения.
 * Без команды в манифесте меняется только путь каталога выпуска — обвязка остаётся как есть.
 */
async function planDropIns(manifest, releaseDirectory, cliPath) {
  const plan = [];
  for (const item of manifest.service.dropIns) {
    const previous = await fs.readFile(item.path, 'utf8').catch(() => null);
    let text = null;
    if (item.command) {
      const command = item.command.map((part) => (part === '{cli}' ? cliPath : part));
      text = dropInWithCommand(previous ?? '', command);
    } else if (previous !== null) {
      text = substituteRelease(previous, manifest.installRoot, releaseDirectory);
    }
    plan.push({
      path: item.path,
      previous,
      text,
      есть: previous !== null,
      совпадает: text !== null && text === previous,
      изменится: text !== null && text !== previous,
    });
  }
  return plan;
}

/**
 * Установка и проверка: без `check` — по шагам (выпуск, дистрибутивы, конфигурация, служба, профиль, target),
 * с `check` — только чтение и отчёт о состоянии.
 *
 * Unit, drop-in'ы, профиль и target — одна настройка: она пишется целиком, а при неудачном переключении
 * (занятая очередь, чужой код в команде запуска, несовпадение identity) возвращается прежняя.
 */
export async function installStand(manifest, { check = false, system = {} } = {}) {
  const m = checkManifest(manifest);
  const run = {
    systemctl: system.systemctl ?? systemctl,
    serviceActive: system.serviceActive ?? serviceActive,
    waitHealth: system.waitHealth ?? waitHealth,
  };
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

  const releaseDirectory = release.directory;
  const cliPath = m.service ? path.join(releaseDirectory, m.service.cli) : null;
  const profileValues = m.profile ? { ...m.profile.values } : null;
  if (profileValues) {
    if (m.profile.runnerRoot) profileValues.runnerRoot = releaseDirectory;
    if (m.profile.identity) profileValues.identity = release.identity;
  }
  const targetValues = m.target ? { ...m.target.values } : null;
  const unit = m.service
    ? {
        path: m.service.unitPath,
        previous: await fs.readFile(m.service.unitPath, 'utf8').catch(() => null),
        text: unitText(m, releaseDirectory, release.identity, { recover: await exists(m.service.root) }).text,
      }
    : null;
  const dropIns = m.service ? await planDropIns(m, releaseDirectory, cliPath) : [];

  if (check) {
    if (m.service) {
      const effective = await effectiveExecStart(m.service.unitPath);
      const points = effective.argv.includes(cliPath);
      report.служба = {
        unit: m.service.unitPath,
        имя: m.service.name,
        socket: m.service.socket ?? path.join(m.service.root, 'worker.sock'),
        совпадает: unit.previous === unit.text,
        активна: await run.serviceActive(m.service.name),
        команда: effective.argv,
        указываетНаВыпуск: points,
      };
      if (effective.argv.length && !points)
        report.проблемы.push(
          `Эффективная команда запуска не указывает на выпуск ${releaseDirectory}: ${effective.argv.join(' ')}`,
        );
    }
    if (dropIns.length)
      report.dropIns = dropIns.map((item) => ({
        путь: item.path,
        есть: item.есть,
        совпадает: item.совпадает,
        изменится: item.изменится,
      }));
    if (m.profile) {
      const current = await readJSON(m.profile.path);
      report.профиль = {
        путь: m.profile.path,
        есть: Boolean(current),
        совпадает: JSON.stringify(current) === JSON.stringify(profileValues),
        runnerRoot: current?.runnerRoot ?? null,
        identity: current?.identity ?? null,
      };
      if (!current) report.проблемы.push(`Профиль не записан: ${m.profile.path}`);
      else if (current.runnerRoot && !(await exists(current.runnerRoot)))
        report.проблемы.push(`Профиль ссылается на отсутствующий каталог выпуска: ${current.runnerRoot}`);
    }
    if (m.target) {
      const current = await readJSON(m.target.path);
      report.target = {
        путь: m.target.path,
        есть: Boolean(current),
        совпадает: JSON.stringify(current) === JSON.stringify(targetValues),
      };
      if (!current) report.проблемы.push(`Sender target не записан: ${m.target.path}`);
    }
    const busy = queues.filter((queue) => queue.занята === true);
    if (busy.length) report.проблемы.push(`Очередь занята: ${busy.map((queue) => queue.id).join(', ')}`);
    for (const queue of queues)
      if (queue.занята === null) report.предупреждения.push(`Очередь ${queue.id} не отвечает: ${queue.ошибка}`);
    return report;
  }

  // Переключение запрещено, пока очередь занята: проверка до любой записи.
  const busy = queues.filter((queue) => queue.занята === true);
  if (m.service && busy.length)
    throw new Error(`Переключение запрещено: занята очередь ${busy.map((queue) => queue.id).join(', ')}`);

  const backup = new Map();
  const remember = async (file) => {
    if (!backup.has(file)) backup.set(file, await backupFile(file));
  };
  if (m.service) {
    await remember(m.service.unitPath);
    for (const item of dropIns) await remember(item.path);
  }
  if (m.profile) await remember(m.profile.path);
  if (m.target) await remember(m.target.path);
  let switched = false;
  const rollback = async (reason) => {
    await restoreFiles(backup);
    if (m.service && switched) {
      await run.systemctl(['daemon-reload']).catch(() => {});
      const active = await run.serviceActive(m.service.name);
      await run.systemctl([active ? 'restart' : 'start', m.service.name]).catch(() => {});
    }
    throw new Error(reason);
  };

  if (m.profile) {
    await writeAtomic(m.profile.path, JSON.stringify(profileValues, null, 2) + '\n');
    report.профиль = {
      путь: m.profile.path,
      есть: true,
      совпадает: true,
      записан: true,
      runnerRoot: profileValues.runnerRoot ?? null,
      identity: profileValues.identity ?? null,
    };
  }
  if (m.target) {
    await writeAtomic(m.target.path, JSON.stringify(targetValues, null, 2) + '\n');
    report.target = { путь: m.target.path, есть: true, совпадает: true, записан: true };
  }
  if (m.service) {
    await writeAtomic(m.service.unitPath, unit.text);
    for (const item of dropIns) if (item.text !== null) await writeAtomic(item.path, item.text);
    report.dropIns = dropIns.map((item) => ({
      путь: item.path,
      есть: item.есть,
      совпадает: item.совпадает,
      записан: item.text !== null,
    }));
    const effective = await effectiveExecStart(m.service.unitPath);
    const points = effective.argv.includes(cliPath);
    const serviceReport = {
      unit: m.service.unitPath,
      имя: m.service.name,
      socket: m.service.socket ?? path.join(m.service.root, 'worker.sock'),
      совпадает: unit.previous === unit.text,
      активна: await run.serviceActive(m.service.name),
      команда: effective.argv,
      указываетНаВыпуск: points,
      записана: true,
    };
    // Команда запуска — итог unit и всех drop-in'ов: чужой drop-in иначе оставил бы старый код.
    if (!points)
      await rollback(
        `Эффективная команда запуска не указывает на новый выпуск: ${effective.argv.join(' ') || '—'}; прежняя настройка возвращена`,
      );
    report.служба = serviceReport;
    if (!m.service.activate) {
      report.служба = { ...serviceReport, переключена: false };
    } else {
      await run.systemctl(['daemon-reload']);
      try {
        switched = true;
        if (m.service.activate === 'enable') await run.systemctl(['enable', '--now', m.service.name]);
        else await run.systemctl([(await run.serviceActive(m.service.name)) ? 'restart' : 'start', m.service.name]);
        const health = await run.waitHealth(m.service.socket ?? path.join(m.service.root, 'worker.sock'), {
          identity: release.identity,
          timeoutSeconds: m.service.healthTimeoutSeconds,
        });
        report.служба = {
          ...serviceReport,
          переключена: true,
          здоровье: { ready: health.ready, identity: health.identity },
        };
      } catch (error) {
        await rollback(`Служба не поднялась: ${error.message}; прежняя настройка возвращена`);
      }
    }
    // После переключения состояние очередей перечитывается: worker уже отвечает по своему socket.
    const refreshed = [];
    for (const queue of m.queues) refreshed.push(await queueStatus(queue));
    if (refreshed.length) report.очереди = refreshed;
  }
  return report;
}
