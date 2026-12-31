#!/usr/bin/env node
/** Самостоятельный вход: фиксация, доставка и исполнение без checkout. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { checkJob } from './job.mjs';
import { digest } from './passport.mjs';
import { ArtifactStore } from './store.mjs';
import { freezeJob, transferJob } from './bundle.mjs';
import { installedIdentity } from './identity.mjs';
import { runJob } from './runner.mjs';
import { serveQueue, recoverSocket } from './queue.mjs';
import { workerRequest } from './queue-client.mjs';
import { unknownHistory } from './history.mjs';
import { requestTarget, submitTarget, waitTarget, pullTarget } from './transport.mjs';
import { serveBridge } from './bridge.mjs';
import { bridgeCheck } from './bridge-client.mjs';
import { releaseArchive } from './archive.mjs';
import { openReports } from './reports.mjs';
import { installStand } from './provision.mjs';
import { extractReleaseArchive } from './untar.mjs';
const help =
  'Команды: history --target <target.json> < query.json | pool status|pause|resume --target <target.json> [--node <id> --revision <n>] | identity | archive --out <dir> | unpack <архив.tar.gz> --out <dir> | validate <job.json> | capture <каталог> --store <dir> | freeze <spec.json> --store <dir> | transfer <sha256> --from <dir> --into <dir> | run <sha256> --store <dir> --work <dir> --out <dir> --worker <file> | serve --root <dir> --worker <file> [--socket <path>] | request --socket <path> < request.json | recover --root <dir> [--socket <path>] | submit <sha256> --store <dir> --target <target.json> --key <key> | wait <id> --target <target.json> [--timeout <sec>] [--out <dir>] | reports --root <dir> | report <id> --root <dir> [--out <dir>] | install <манифест.json> [--check] | bridge serve --root <dir> --socket <path> --worker-socket <path> --peers <file> [--mode <octal>] | bridge token | bridge check --target <target.json>';
/** Подкоманды моста: собственные обязательные и дополнительные ключи. */
const BRIDGE = {
  serve: { required: ['--root', '--socket', '--worker-socket', '--peers'], allowed: ['--mode'] },
  token: { required: [], allowed: [] },
  check: { required: ['--target'], allowed: [] },
};
const abort = new AbortController();
for (const event of ['SIGINT', 'SIGTERM'])
  process.on(event, () => abort.abort(new DOMException('Прогон отменён', 'AbortError')));
try {
  const [command, ...args] = process.argv.slice(2);
  let required = {
    history: ['--target'],
    pool: ['--target'],
    identity: [],
    archive: ['--out'],
    unpack: ['--out'],
    validate: [],
    capture: ['--store'],
    freeze: ['--store'],
    transfer: ['--from', '--into'],
    run: ['--store', '--work', '--out', '--worker'],
    serve: ['--root', '--worker'],
    request: ['--socket'],
    recover: ['--root'],
    submit: ['--store', '--target', '--key'],
    wait: ['--target'],
    reports: ['--root'],
    report: ['--root'],
    install: [],
    bridge: [],
  }[command];
  if (!required) throw new Error(help);
  const noSubject = ['identity', 'history', 'archive', 'serve', 'request', 'recover', 'reports'].includes(command);
  const subject = noSubject ? null : args.shift();
  if (!noSubject && !subject) throw new Error(help);
  if (command === 'bridge') {
    const sub = BRIDGE[subject];
    if (!sub) throw new Error(help);
    required = sub.required;
  }
  const allowed = [
    ...required,
    ...(command === 'bridge' ? BRIDGE[subject].allowed : []),
    ...(['serve', 'recover'].includes(command) ? ['--socket'] : []),
    ...(command === 'pool' ? ['--node', '--revision'] : []),
    ...(command === 'run' ? ['--watch-stdin'] : []),
    ...(command === 'wait' ? ['--timeout', '--since', '--until', '--out'] : []),
    ...(command === 'report' ? ['--out'] : []),
    ...(command === 'install' ? ['--check'] : []),
  ];
  const flags = {};
  while (args.length) {
    const flag = args.shift();
    if (!allowed.includes(flag) || flags[flag] !== undefined) throw new Error(help);
    if (flag === '--watch-stdin' || flag === '--check') {
      flags[flag] = true;
      continue;
    }
    const value = args.shift();
    if (!value) throw new Error(help);
    flags[flag] = value;
  }
  if (required.some((flag) => !flags[flag])) throw new Error(help);
  if (flags['--watch-stdin']) {
    await new Promise((resolve, reject) => {
      let received = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        received += chunk;
        if (received.length > 4096) reject(new Error('Неверное разрешение старта'));
        if (received.includes('\n')) {
          if (received.split('\n')[0] === 'START') resolve();
          else reject(new Error('Неверное разрешение старта'));
        }
      });
      process.stdin.once('end', () => {
        abort.abort(new DOMException('Управляющий процесс отключился', 'AbortError'));
        reject(abort.signal.reason);
      });
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
      process.stdin.resume();
    });
    abort.signal.throwIfAborted();
  }
  const load = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
  let result;
  if (command === 'pool') {
    const target = await load(flags['--target']);
    if (subject === 'status') result = await requestTarget(target, { path: '/pool' });
    else {
      if (!['pause', 'resume'].includes(subject) || !flags['--node'] || !flags['--revision']) throw new Error(help);
      const body = {
        action: subject + 'Node',
        nodeId: flags['--node'],
        revision: Number(flags['--revision']),
        actor: 'cli',
      };
      const response = await requestTarget(target, {
        path: target.kind === 'bridge' ? '/pool' : '/control',
        method: 'POST',
        body,
      });
      result = { revision: response.revision };
    }
  } else if (command === 'identity') result = await installedIdentity();
  else if (command === 'archive') {
    const result0 = await releaseArchive(path.dirname(path.resolve(process.argv[1])));
    const file = path.resolve(flags['--out'], result0.name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, result0.bytes);
    result = { сообщение: 'Архив выпуска записан', файл: file, sha256: result0.sha256, файлов: result0.entries };
  } else if (command === 'unpack') {
    // Распаковка архива выпуска средствами самого инструмента: системный tar на части хостов не работает.
    const entries = await extractReleaseArchive(path.resolve(subject), path.resolve(flags['--out']));
    result = { сообщение: 'Архив распакован', каталог: path.resolve(flags['--out']), элементов: entries.length };
  } else if (command === 'validate') {
    const job = checkJob(await load(subject));
    result = { сообщение: 'Задание корректно', id: job.id, sha256: digest(job), шагов: job.steps.length };
  } else if (command === 'capture')
    // Однократная регистрация дистрибутива (JDK, загрузчик, ассеты) прямо в хранилище worker.
    result = await new ArtifactStore(flags['--store']).captureTree(path.resolve(subject), { signal: abort.signal });
  else if (command === 'freeze')
    result = await freezeJob(await load(subject), new ArtifactStore(flags['--store']), {
      base: path.dirname(path.resolve(subject)),
      signal: abort.signal,
    });
  else if (command === 'transfer')
    result = await transferJob(
      { sha256: subject },
      new ArtifactStore(flags['--from']),
      new ArtifactStore(flags['--into']),
      { signal: abort.signal },
    );
  else if (command === 'serve') {
    await serveQueue({
      root: flags['--root'],
      socket: flags['--socket'],
      worker: await load(flags['--worker']),
      signal: abort.signal,
    });
    result = { сообщение: 'Worker остановлен' };
  } else if (command === 'recover') result = await recoverSocket(flags['--root'], flags['--socket']);
  else if (command === 'submit') {
    result = await submitTarget(
      { sha256: subject },
      new ArtifactStore(flags['--store']),
      await load(flags['--target']),
      { key: flags['--key'], signal: abort.signal },
    );
  } else if (command === 'wait') {
    const target = await load(flags['--target']);
    result = await waitTarget(target, subject, {
      timeout: Number(flags['--timeout'] ?? 600),
      since: Number(flags['--since'] ?? 0),
      until: flags['--until'] ?? null,
      signal: abort.signal,
    });
    if (result.reason === 'final' && flags['--out'])
      result.local = await pullTarget(target, result.job, flags['--out'], { signal: abort.signal });
  } else if (command === 'request' || command === 'history') {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 1024 * 1024) throw new Error('Запрос слишком большой');
    }
    if (command === 'history') {
      try {
        result = await requestTarget(
          await load(flags['--target']),
          { method: 'POST', path: '/history', body: JSON.parse(input) },
          { signal: abort.signal },
        );
        if (result?.historyVersion !== 1) result = unknownHistory();
      } catch {
        result = unknownHistory('Запрос отклонён или источник недоступен');
      }
    } else result = await workerRequest(flags['--socket'], { ...JSON.parse(input), signal: abort.signal });
  } else if (command === 'reports') {
    const catalog = await openReports(flags['--root']);
    result = { сообщение: 'Отчёты стенда', каталог: catalog.root, отчёты: catalog.list({ limit: 500 }) };
  } else if (command === 'report') {
    const catalog = await openReports(flags['--root']);
    const report = catalog.get(subject);
    if (!report) throw new Error(`Нет отчёта ${subject}`);
    if (flags['--out']) {
      const destination = path.resolve(flags['--out']);
      await fs.mkdir(destination, { recursive: true });
      await fs.cp(catalog.dir(report.id), destination, { recursive: true });
      result = { сообщение: 'Отчёт стенда', отчёт: report, каталог: destination };
    } else result = { сообщение: 'Отчёт стенда', отчёт: report };
  } else if (command === 'install') {
    // Установка и диагностика самостоятельного worker по манифесту: выпуск, дистрибутивы, служба, профиль.
    result = await installStand(await load(subject), { check: flags['--check'] === true });
    if (result.проблемы.length) process.exitCode = 1;
  } else if (command === 'bridge') {
    if (subject === 'serve') {
      // Мост отправителя: служба владельца очереди, свой socket и токены отправителей.
      result = {
        сообщение: 'Мост остановлен',
        socket: path.resolve(flags['--socket']),
        владелец: path.resolve(flags['--root']),
      };
      await serveBridge({
        root: flags['--root'],
        socket: flags['--socket'],
        workerSocket: flags['--worker-socket'],
        peers: await load(flags['--peers']),
        mode: flags['--mode'] ? parseInt(flags['--mode'], 8) : 0o660,
        signal: abort.signal,
      });
    } else if (subject === 'token') result = { токен: randomBytes(32).toString('hex') };
    else if (subject === 'check') result = await bridgeCheck(await load(flags['--target']));
  } else {
    result = await runJob(
      { sha256: subject },
      {
        store: new ArtifactStore(flags['--store']),
        workRoot: flags['--work'],
        outputRoot: flags['--out'],
        worker: await load(flags['--worker']),
        signal: abort.signal,
        onEvent: (event) => process.stderr.write(`${JSON.stringify(event)}\n`),
      },
    );
    if (result.result.verdict !== 'passed') process.exitCode = 1;
  }
  console.log(JSON.stringify(result));
  if (flags['--watch-stdin']) process.stdin.pause();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
  process.stdin.pause();
}
